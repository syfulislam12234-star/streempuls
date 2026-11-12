/**
 * One-shot upload preparation worker.
 *
 * This is intentionally a separate process and queue from worker.js. It is
 * the only runtime that may encode video; worker.js is reserved for live
 * video-copy and AAC-audio delivery: `-c:v copy -c:a aac`.
 */
import { Worker } from 'bullmq';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { redisConfig, videoPreprocessQueue, VIDEO_PREPROCESS_QUEUE_NAME } from './queue.js';
import { getStorageProvider } from './storage.js';
import { downloadVideoToLocalFile } from './localVideoSource.js';
import { probeFfmpegVideoMetadata } from './ffmpegProgress.js';
import { getVideoPreprocessJobId, runUploadPreprocess, validatePreprocessedVideo } from './videoPreprocess.js';
import {
  claimVideoPreprocessEncoding,
  listRecoverableVideoPreprocessAssets,
  markVideoPreprocessReady,
  updateVideoPreprocessStatus,
} from './videoAssetCatalog.js';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.resolve(__dirname, '../data');
const WORK_DIR = process.env.VIDEO_PREPROCESS_DIR || path.join(os.tmpdir(), 'streempulse-video-preprocess');
const MAX_SOURCE_BYTES = Number(process.env.VIDEO_PREPROCESS_MAX_FILE_BYTES) || 5_000_000_000;
const CONCURRENCY = Math.max(1, Number.parseInt(process.env.VIDEO_PREPROCESS_CONCURRENCY || '5', 10) || 1);

export function processedObjectKeyFor(sourceKey) {
  const digest = createHash('sha256').update(String(sourceKey)).digest('hex');
  return `processed/${digest}.mp4`;
}

async function objectAlreadyExists(provider, objectKey) {
  try {
    const result = await provider.headObject(objectKey);
    return Number(result?.ContentLength) > 0;
  } catch {
    return false;
  }
}

async function processUploadedVideo(job) {
  if (job.name !== 'preprocess-upload') return;
  const sourceKey = typeof job.data?.sourceKey === 'string' ? job.data.sourceKey : '';
  if (!sourceKey || !sourceKey.startsWith('media/') || sourceKey.split('/').includes('..')) {
    throw new Error('Video preprocessing job has an invalid source key.');
  }

  const activeAsset = await updateVideoPreprocessStatus(DATA_DIR, sourceKey, {
    normalized: false,
    normalization_status: 'processing',
    normalization_error: null,
    preprocessingStartedAt: new Date().toISOString(),
  });
  if (!activeAsset) throw new Error('The uploaded video is no longer present in the media catalog.');
  if (activeAsset.status !== 'confirmed') return;
  if (activeAsset.normalized === true && activeAsset.normalization_status === 'ready'
    && activeAsset.normalized_object_key) return;
  if (activeAsset.normalization_status === 'failed') {
    throw new Error('This upload has already used its single preprocessing pass.');
  }

  const provider = getStorageProvider('r2');
  if (provider.name !== 'r2' || typeof provider.headObject !== 'function' || typeof provider.uploadFile !== 'function') {
    throw new Error('Upload preprocessing requires the Cloudflare R2 storage provider.');
  }

  const processedKey = processedObjectKeyFor(sourceKey);
  let runDirectory = null;
  const discardProcessedObject = async () => {
    if (typeof provider.deleteObject === 'function') {
      await provider.deleteObject(processedKey).catch(() => {});
    }
  };
  try {
    // A retry after output upload but before catalog publication must publish
    // the existing normalized object, never encode the same source again.
    if (!await objectAlreadyExists(provider, processedKey)) {
      // A container can die after reserving FFmpeg but before uploading its
      // deterministic output. We never silently encode that source a second
      // time; make the terminal state visible instead of leaving it stuck.
      if (activeAsset.preprocessingEncodingStartedAt) {
        throw new Error('The single preprocessing pass was interrupted. Upload a new video to try again.');
      }
      const head = await provider.headObject(sourceKey);
      const expectedBytes = Number(head?.ContentLength);
      if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0 || expectedBytes > MAX_SOURCE_BYTES) {
        throw new Error('The uploaded video is outside the preprocessing size limit.');
      }

      const signedSourceUrl = await provider.getSignedUrl(sourceKey, 60 * 60);
      if (!signedSourceUrl) throw new Error('The uploaded video could not be downloaded for preprocessing.');

      runDirectory = path.join(WORK_DIR, `${createHash('sha256').update(sourceKey).digest('hex')}-${randomUUID()}`);
      await fs.mkdir(runDirectory, { recursive: true, mode: 0o700 });
      const inputPath = path.join(runDirectory, 'source.media');
      const outputPath = path.join(runDirectory, 'youtube-ready.mp4');
      await downloadVideoToLocalFile(signedSourceUrl, inputPath, {
        expectedBytes,
        maxBytes: MAX_SOURCE_BYTES,
        timeoutMs: Number(process.env.VIDEO_PREPROCESS_DOWNLOAD_TIMEOUT_MS) || 60 * 60 * 1000,
      });

      const sourceMetadata = await probeFfmpegVideoMetadata(inputPath);
      if (!sourceMetadata.hasAudio) {
        throw new Error('The uploaded video does not contain an audio stream.');
      }
      const encodingClaim = await claimVideoPreprocessEncoding(DATA_DIR, sourceKey);
      if (!encodingClaim.claimed) {
        if (encodingClaim.reason === 'ready') return;
        if (encodingClaim.reason === 'missing') {
          throw new Error('The uploaded video is no longer present in the media catalog.');
        }
        if (encodingClaim.reason === 'unavailable') return;
        throw new Error('The single preprocessing pass was interrupted. Upload a new video to try again.');
      }
      await runUploadPreprocess(inputPath, outputPath);
      const output = await fs.stat(outputPath);
      if (!output.isFile() || output.size <= 0) throw new Error('FFmpeg did not create a prepared video file.');
      await provider.uploadFile(processedKey, outputPath, 'video/mp4');
    }

    // Probe the uploaded normalized object once. The result is persisted and
    // is not repeated by live worker processes.
    if (!runDirectory) {
      runDirectory = path.join(WORK_DIR, `verify-${createHash('sha256').update(processedKey).digest('hex')}-${randomUUID()}`);
      await fs.mkdir(runDirectory, { recursive: true, mode: 0o700 });
      const verificationPath = path.join(runDirectory, 'youtube-ready.mp4');
      const signedOutputUrl = await provider.getSignedUrl(processedKey, 60 * 60);
      await downloadVideoToLocalFile(signedOutputUrl, verificationPath, { maxBytes: MAX_SOURCE_BYTES });
      const metadata = await probeFfmpegVideoMetadata(verificationPath);
      const incompatibility = validatePreprocessedVideo(metadata);
      if (incompatibility) throw new Error(`Prepared video failed validation: ${incompatibility}.`);
      const published = await markVideoPreprocessReady(DATA_DIR, sourceKey, {
        processedKey,
        processedUrl: provider.getPublicUrl(processedKey),
        metadata,
      });
      if (!published) await discardProcessedObject();
      return;
    }

    const metadata = await probeFfmpegVideoMetadata(path.join(runDirectory, 'youtube-ready.mp4'));
    const incompatibility = validatePreprocessedVideo(metadata);
    if (incompatibility) throw new Error(`Prepared video failed validation: ${incompatibility}.`);
    const published = await markVideoPreprocessReady(DATA_DIR, sourceKey, {
      processedKey,
      processedUrl: provider.getPublicUrl(processedKey),
      metadata,
    });
    if (!published) await discardProcessedObject();
  } finally {
    if (runDirectory) await fs.rm(runDirectory, { recursive: true, force: true }).catch(() => {});
  }
}

export const videoPreprocessWorker = new Worker(
  VIDEO_PREPROCESS_QUEUE_NAME,
  processUploadedVideo,
  { connection: redisConfig, concurrency: CONCURRENCY },
);

console.log(`[Video Preprocessor] Listening on "${VIDEO_PREPROCESS_QUEUE_NAME}" (concurrency ${CONCURRENCY}).`);

videoPreprocessWorker.on('completed', (job) => {
  console.log(`[Video Preprocessor] Prepared ${job.data?.sourceKey || job.id}.`);
});
videoPreprocessWorker.on('failed', async (job, error) => {
  const sourceKey = typeof job?.data?.sourceKey === 'string' ? job.data.sourceKey : null;
  if (sourceKey) {
    await updateVideoPreprocessStatus(DATA_DIR, sourceKey, {
      normalized: false,
      normalization_status: 'failed',
      normalization_error: 'Video preparation failed. Please upload a supported video file.',
      preprocessingFailedAt: new Date().toISOString(),
    }).catch(() => {});
  }
  console.error(`[Video Preprocessor] ${job?.id || 'unknown job'} failed: ${error?.message || 'unknown error'}`);
});
videoPreprocessWorker.on('error', (error) => {
  console.error('[Video Preprocessor] Queue connection error:', error?.message || error);
});

let recoveryInProgress = false;
async function recoverQueuedUploads() {
  if (recoveryInProgress) return;
  recoveryInProgress = true;
  try {
    const assets = await listRecoverableVideoPreprocessAssets(DATA_DIR);
    let restored = 0;
    for (const asset of assets) {
      const sourceKey = asset.source_object_key || asset.key;
      const jobId = getVideoPreprocessJobId(sourceKey);
      const existing = await videoPreprocessQueue.getJob(jobId);
      if (existing) {
        const state = await existing.getState();
        if (['active', 'wait', 'waiting', 'delayed', 'paused', 'waiting-children', 'prioritized'].includes(state)) continue;
        try {
          await existing.remove();
        } catch {
          // A job can transition to active between getState and remove. In
          // that case it owns the source and must be left alone.
          continue;
        }
      }
      try {
        await videoPreprocessQueue.add('preprocess-upload', {
          sourceKey,
          ownerUserId: asset.ownerUserId,
        }, { jobId });
        restored += 1;
      } catch (error) {
        // A concurrent API confirmation/recovery run may have won the same
        // deterministic ID. That is already a successful restoration.
        const concurrentJob = await videoPreprocessQueue.getJob(jobId).catch(() => null);
        if (!concurrentJob) throw error;
      }
    }
    if (restored) console.log(`[Video Preprocessor] Restored ${restored} queued upload(s).`);
  } finally {
    recoveryInProgress = false;
  }
}

videoPreprocessWorker.once('ready', () => {
  void recoverQueuedUploads().catch((error) => {
    console.error('[Video Preprocessor] Could not restore queued uploads:', error?.message || error);
  });
});

// If Redis recovered after the API timed out an enqueue, keep draining the
// durable catalog without requiring the uploader to retry in their browser.
const recoveryTimer = setInterval(() => {
  void recoverQueuedUploads().catch((error) => {
    console.error('[Video Preprocessor] Could not restore queued uploads:', error?.message || error);
  });
}, 60_000);
recoveryTimer.unref?.();

async function shutdown(signal) {
  console.log(`[Video Preprocessor] ${signal} received; waiting for the current preprocessing pass to finish.`);
  clearInterval(recoveryTimer);
  await videoPreprocessWorker.close();
  process.exit(0);
}
process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
process.once('SIGINT', () => { void shutdown('SIGINT'); });
