import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DIRECT_STREAM_COPY_PROFILE, UPLOAD_PREPROCESS_PROFILE } from './videoPreprocess.js';
import { DATA_STORE, claimAsset, deleteAsset, getAsset, listAssets, patchAsset, upsertAsset } from './dataStore.js';
import { supabase } from './supabase.js';

const ASSETS_FILE = 'uploaded_assets.json';
const STREAMS_FILE = 'streams.json';
const LOCK_FILE = '.video-preprocess-catalog.lock';
const LOCK_STALE_MS = 2 * 60 * 1000;

async function readJson(filePath, fallback) {
  try {
    const value = JSON.parse(await fs.readFile(filePath, 'utf8'));
    return Array.isArray(value) ? value : fallback;
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback;
    throw error;
  }
}

async function writeJsonAtomically(filePath, value) {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  await fs.writeFile(temporaryPath, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
  await fs.rename(temporaryPath, filePath);
}

async function withCatalogLock(dataDir, callback) {
  await fs.mkdir(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, LOCK_FILE);
  const deadline = Date.now() + 10_000;
  let handle;
  while (!handle && Date.now() < deadline) {
    try {
      handle = await fs.open(lockPath, 'wx', 0o600);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      // A hard-killed processor cannot run its finally block. Catalog updates
      // are tiny, so a two-minute-old lock is abandoned rather than blocking
      // every later upload indefinitely after a container restart.
      try {
        const details = await fs.stat(lockPath);
        if (Date.now() - details.mtimeMs > LOCK_STALE_MS) {
          await fs.rm(lockPath, { force: true });
          continue;
        }
      } catch (lockError) {
        if (lockError?.code !== 'ENOENT') throw lockError;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  if (!handle) throw new Error('Timed out waiting to update the upload processing catalog.');
  try {
    return await callback();
  } finally {
    await handle.close().catch(() => {});
    await fs.rm(lockPath, { force: true }).catch(() => {});
  }
}

function findAssetIndex(assets, sourceKey) {
  return assets.findIndex((asset) => asset.key === sourceKey || asset.source_object_key === sourceKey);
}

function isReadyAsset(asset) {
  return asset?.normalized === true
    && asset.normalization_status === 'ready'
    && [UPLOAD_PREPROCESS_PROFILE, DIRECT_STREAM_COPY_PROFILE].includes(asset.preprocess_profile);
}

function isConfirmedAsset(asset) {
  // Catalogs written before preprocessing did not persist a status. Treat
  // those legacy records as confirmed, while explicit pending/deleting rows
  // remain ineligible for worker changes.
  return asset?.status === undefined || asset?.status === 'confirmed';
}

/**
 * A stale BullMQ delivery must never turn a completed asset back into
 * "processing" or "failed". Failed assets are also terminal: a fresh source
 * upload is required for another FFmpeg pass.
 */
function canApplyStatusUpdate(asset, updates) {
  const requestedStatus = updates?.normalization_status;
  if (!requestedStatus) return true;
  if (!isConfirmedAsset(asset)) return false;
  if (isReadyAsset(asset) && requestedStatus !== 'ready') return false;
  if (asset?.normalization_status === 'failed' && requestedStatus !== 'failed') return false;
  return true;
}

/**
 * Move a fully assembled R2 upload into the durable catalog. During the
 * temporary preprocessing bypass, the original source is marked ready for
 * direct stream-copy playback under the same lock used by legacy processors.
 */
export async function confirmVideoUpload(dataDir, {
  sourceKey,
  ownerUserId,
  sizeBytes,
  contentType,
  sourceUrl,
  storageProvider,
} = {}, { database = supabase, mode = DATA_STORE } = {}) {
  if (mode === 'supabase') {
    const previous = await getAsset(database, '', sourceKey, ownerUserId, mode);
    if (!previous) {
      console.error(`[Video Asset Catalog] confirm missing key=${sourceKey} owner=${ownerUserId} store=${mode}`);
      return { kind: 'missing', asset: null };
    }
    if (isReadyAsset(previous)) return { kind: 'ready', asset: previous };
    if (previous.status === 'deleting') return { kind: 'deleting', asset: previous };
    const cleanTitle = String(previous.fileName || '').replace(/\.[^/.]+$/, '').replace(/[-_]/g, ' ');
    const asset = {
      ...previous, status: 'confirmed', sizeBytes, fileSizeMb: +(sizeBytes / (1024 * 1024)).toFixed(1),
      contentType, url: sourceUrl, source_url: sourceUrl, source_object_key: sourceKey, storageProvider,
      normalized: true, normalization_status: 'ready', normalized_object_key: sourceKey,
      normalization_error: null, preprocess_profile: DIRECT_STREAM_COPY_PROFILE,
      preprocessingReadyAt: previous.preprocessingReadyAt || new Date().toISOString(),
      resolution: 'Not analyzed', codec: 'Not analyzed', titleSuggestion: cleanTitle || previous.fileName,
    };
    const saved = await patchAsset(database, dataDir, '', sourceKey, ownerUserId, asset, mode);
    return saved ? { kind: 'ready', asset: saved } : { kind: 'missing', asset: null };
  }
  return withCatalogLock(dataDir, async () => {
    const assetsPath = path.join(dataDir, ASSETS_FILE);
    const assets = await readJson(assetsPath, []);
    const index = assets.findIndex((asset) => asset.key === sourceKey && asset.ownerUserId === ownerUserId);
    if (index < 0) return { kind: 'missing', asset: null };

    const previous = assets[index];
    if (isReadyAsset(previous)) return { kind: 'ready', asset: previous };
    // Retained for rollback when upload preprocessing is re-enabled:
    // if (previous.normalization_status === 'failed') return { kind: 'failed', asset: previous };
    if (previous.status === 'deleting') return { kind: 'deleting', asset: previous };

    const cleanTitle = String(previous.fileName || '').replace(/\.[^/.]+$/, '').replace(/[-_]/g, ' ');
    const asset = {
      ...previous,
      status: 'confirmed',
      sizeBytes,
      fileSizeMb: +(sizeBytes / (1024 * 1024)).toFixed(1),
      contentType,
      url: sourceUrl,
      source_url: sourceUrl,
      source_object_key: sourceKey,
      storageProvider,
      normalized: true,
      normalization_status: 'ready',
      normalized_object_key: sourceKey,
      normalization_error: null,
      preprocess_profile: DIRECT_STREAM_COPY_PROFILE,
      preprocessingReadyAt: previous.preprocessingReadyAt || new Date().toISOString(),
      resolution: 'Not analyzed',
      codec: 'Not analyzed',
      titleSuggestion: cleanTitle || previous.fileName,
      updatedAt: new Date().toISOString(),
    };
    // Temporarily bypass upload preprocessing. Restore these fields to resume
    // the queued workflow after re-enabling the video-preprocessor service.
    // const alreadyPreprocessing = ['queued', 'processing'].includes(previous.normalization_status);
    // normalized: false,
    // normalization_status: alreadyPreprocessing ? previous.normalization_status : 'queued',
    // normalized_object_key: null,
    assets[index] = asset;
    await writeJsonAtomically(assetsPath, assets);
    // return { kind: 'queued', asset };
    return { kind: 'ready', asset };
  });
}

/** Mark an asset as deleting before its objects are removed from R2. */
export async function markVideoUploadDeleting(dataDir, sourceKey, ownerUserId) {
  if (DATA_STORE === 'supabase') {
    return claimAsset(supabase, '', sourceKey, ownerUserId, {
      status: 'deleting', statusBeforeDeletion: 'confirmed', deletionStartedAt: new Date().toISOString(),
    }, {
      status: 'confirmed',
    });
  }
  return withCatalogLock(dataDir, async () => {
    const assetsPath = path.join(dataDir, ASSETS_FILE);
    const assets = await readJson(assetsPath, []);
    const index = assets.findIndex((asset) => (
      (asset.key === sourceKey || asset.source_object_key === sourceKey)
      && asset.ownerUserId === ownerUserId
    ));
    if (index < 0) return null;
    const asset = {
      ...assets[index],
      status: 'deleting',
      statusBeforeDeletion: assets[index].status,
      deletionStartedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    assets[index] = asset;
    await writeJsonAtomically(assetsPath, assets);
    return asset;
  });
}

/** Restore a visible catalog record when object deletion could not complete. */
export async function restoreVideoUploadDeleting(dataDir, sourceKey, ownerUserId) {
  if (DATA_STORE === 'supabase') {
    const asset = await getAsset(supabase, '', sourceKey, ownerUserId);
    if (!asset || asset.status !== 'deleting') return null;
    return claimAsset(supabase, '', sourceKey, ownerUserId, {
      status: asset.statusBeforeDeletion || 'confirmed', deletionErrorAt: new Date().toISOString(),
      statusBeforeDeletion: null,
    }, { status: 'deleting', deletionStartedAt: asset.deletionStartedAt });
  }
  return withCatalogLock(dataDir, async () => {
    const assetsPath = path.join(dataDir, ASSETS_FILE);
    const assets = await readJson(assetsPath, []);
    const index = assets.findIndex((asset) => (
      (asset.key === sourceKey || asset.source_object_key === sourceKey)
      && asset.ownerUserId === ownerUserId
      && asset.status === 'deleting'
    ));
    if (index < 0) return null;
    const previous = assets[index];
    const asset = {
      ...previous,
      status: previous.statusBeforeDeletion || 'confirmed',
      deletionErrorAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    delete asset.statusBeforeDeletion;
    assets[index] = asset;
    await writeJsonAtomically(assetsPath, assets);
    return asset;
  });
}

/** Remove only an asset that this caller previously placed into deleting. */
export async function removeDeletingVideoUpload(dataDir, sourceKey, ownerUserId) {
  if (DATA_STORE === 'supabase') {
    const asset = await getAsset(supabase, '', sourceKey, ownerUserId);
    if (asset?.status !== 'deleting') return false;
    return deleteAsset(supabase, dataDir, '', sourceKey, ownerUserId);
  }
  return withCatalogLock(dataDir, async () => {
    const assetsPath = path.join(dataDir, ASSETS_FILE);
    const assets = await readJson(assetsPath, []);
    const index = assets.findIndex((asset) => (
      (asset.key === sourceKey || asset.source_object_key === sourceKey)
      && asset.ownerUserId === ownerUserId
      && asset.status === 'deleting'
    ));
    if (index < 0) return false;
    assets.splice(index, 1);
    await writeJsonAtomically(assetsPath, assets);
    return true;
  });
}

export async function updateVideoPreprocessStatus(dataDir, sourceKey, updates) {
  if (DATA_STORE === 'supabase') {
    const asset = await getAsset(supabase, '', sourceKey);
    if (!asset || !canApplyStatusUpdate(asset, updates)) return asset;
    const expected = {
      status: asset.status ?? null,
      normalization_status: asset.normalization_status ?? null,
    };
    const saved = await claimAsset(supabase, '', sourceKey, asset.ownerUserId, updates, expected);
    if (!saved) throw new Error('Uploaded asset changed concurrently; retry the status update.');
    return saved;
  }
  return withCatalogLock(dataDir, async () => {
    const assetsPath = path.join(dataDir, ASSETS_FILE);
    const assets = await readJson(assetsPath, []);
    const index = findAssetIndex(assets, sourceKey);
    if (index < 0) return null;
    if (!canApplyStatusUpdate(assets[index], updates)) return assets[index];
    const asset = { ...assets[index], ...updates, updatedAt: new Date().toISOString() };
    assets[index] = asset;
    await writeJsonAtomically(assetsPath, assets);
    return asset;
  });
}

/**
 * Reserve the single allowed FFmpeg invocation immediately before spawning
 * it. The reservation is catalog-locked, so duplicate/recovered jobs cannot
 * encode the same source twice.
 */
export async function claimVideoPreprocessEncoding(dataDir, sourceKey) {
  if (DATA_STORE === 'supabase') {
    const asset = await getAsset(supabase, '', sourceKey);
    if (!asset) return { asset: null, claimed: false, reason: 'missing' };
    if (isReadyAsset(asset)) return { asset, claimed: false, reason: 'ready' };
    if (!isConfirmedAsset(asset)) return { asset, claimed: false, reason: 'unavailable' };
    if (asset.normalization_status === 'failed') return { asset, claimed: false, reason: 'failed' };
    if (asset.preprocessingEncodingStartedAt) return { asset, claimed: false, reason: 'already-started' };
    const claimed = await claimAsset(supabase, '', sourceKey, asset.ownerUserId, {
      normalized: false, normalization_status: 'processing', normalization_error: null,
      preprocessingEncodingStartedAt: new Date().toISOString(),
    }, { preprocessingEncodingStartedAt: asset.preprocessingEncodingStartedAt ?? null });
    return claimed ? { asset: claimed, claimed: true, reason: 'claimed' }
      : { asset, claimed: false, reason: 'already-started' };
  }
  return withCatalogLock(dataDir, async () => {
    const assetsPath = path.join(dataDir, ASSETS_FILE);
    const assets = await readJson(assetsPath, []);
    const index = findAssetIndex(assets, sourceKey);
    if (index < 0) return { asset: null, claimed: false, reason: 'missing' };

    const previous = assets[index];
    if (isReadyAsset(previous)) return { asset: previous, claimed: false, reason: 'ready' };
    if (!isConfirmedAsset(previous)) return { asset: previous, claimed: false, reason: 'unavailable' };
    if (previous.normalization_status === 'failed') return { asset: previous, claimed: false, reason: 'failed' };
    if (previous.preprocessingEncodingStartedAt) {
      return { asset: previous, claimed: false, reason: 'already-started' };
    }

    const asset = {
      ...previous,
      normalized: false,
      normalization_status: 'processing',
      normalization_error: null,
      preprocessingEncodingStartedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    assets[index] = asset;
    await writeJsonAtomically(assetsPath, assets);
    return { asset, claimed: true, reason: 'claimed' };
  });
}

/** Return confirmed sources that should be restored to the queue on startup. */
export async function listRecoverableVideoPreprocessAssets(dataDir) {
  if (DATA_STORE === 'supabase') {
    const assets = await listAssets(supabase, '', null);
    return assets.filter((asset) => asset.status === 'confirmed'
      && typeof (asset.source_object_key || asset.key) === 'string'
      && (asset.source_object_key || asset.key).startsWith('media/')
      && !isReadyAsset(asset) && asset.normalization_status !== 'failed');
  }
  const assetsPath = path.join(dataDir, ASSETS_FILE);
  const assets = await readJson(assetsPath, []);
  return assets.filter((asset) => (
    asset?.status === 'confirmed'
    && typeof (asset.source_object_key || asset.key) === 'string'
    && (asset.source_object_key || asset.key).startsWith('media/')
    && !isReadyAsset(asset)
    && asset.normalization_status !== 'failed'
  ));
}

/**
 * Atomically publish the normalized source and move any saved streams that
 * still reference the original object onto it. This is the point at which an
 * upload becomes eligible for a live stream-copy job.
 */
export async function markVideoPreprocessReady(dataDir, sourceKey, {
  processedKey,
  processedUrl,
  metadata,
} = {}) {
  if (DATA_STORE === 'supabase') {
    const previous = await getAsset(supabase, '', sourceKey);
    if (!previous || !isConfirmedAsset(previous)) return null;
    if (isReadyAsset(previous)) return previous;
    const sourceUrl = previous.source_url || previous.original_url || previous.url;
    const asset = await patchAsset(supabase, dataDir, '', sourceKey, previous.ownerUserId, {
      source_object_key: previous.source_object_key || sourceKey, source_url: sourceUrl, url: processedUrl,
      normalized: true, normalization_status: 'ready', normalized_object_key: processedKey,
      normalization_error: null, preprocess_profile: UPLOAD_PREPROCESS_PROFILE,
      processedAt: new Date().toISOString(), resolution: `${metadata.width}x${metadata.height}`, codec: 'H.264 / AAC',
    });
    return asset;
  }
  return withCatalogLock(dataDir, async () => {
    const assetsPath = path.join(dataDir, ASSETS_FILE);
    const streamsPath = path.join(dataDir, STREAMS_FILE);
    const assets = await readJson(assetsPath, []);
    const assetIndex = findAssetIndex(assets, sourceKey);
    if (assetIndex < 0) return null;

    const previous = assets[assetIndex];
    if (!isConfirmedAsset(previous)) return null;
    if (isReadyAsset(previous)) return previous;
    const sourceUrl = previous.source_url || previous.original_url || previous.url;
    const asset = {
      ...previous,
      source_object_key: previous.source_object_key || sourceKey,
      source_url: sourceUrl,
      url: processedUrl,
      normalized: true,
      normalization_status: 'ready',
      normalized_object_key: processedKey,
      normalization_error: null,
      preprocess_profile: UPLOAD_PREPROCESS_PROFILE,
      processedAt: new Date().toISOString(),
      resolution: `${metadata.width}x${metadata.height}`,
      codec: 'H.264 / AAC',
      updatedAt: new Date().toISOString(),
    };
    assets[assetIndex] = asset;

    const streams = await readJson(streamsPath, []);
    const updatedStreams = streams.map((stream) => {
      if (stream.video_url !== sourceUrl && stream.normalized_object_key !== sourceKey) return stream;
      return {
        ...stream,
        video_url: processedUrl,
        normalized: true,
        normalization_status: 'ready',
        normalized_object_key: processedKey,
        normalization_error: null,
        preprocess_profile: UPLOAD_PREPROCESS_PROFILE,
        updated_at: new Date().toISOString(),
      };
    });

    // Publishing the asset first is intentional: after an abrupt shutdown a
    // stream may remain queued, but no stream can ever be marked ready before
    // the durable asset record proves the normalized object exists.
    await writeJsonAtomically(assetsPath, assets);
    await writeJsonAtomically(streamsPath, updatedStreams);
    return asset;
  });
}
