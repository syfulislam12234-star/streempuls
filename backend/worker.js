/**
 * ============================================================================
 * StreamPulse - Fault-Tolerant 24/7 YouTube Streaming Worker Engine
 * Stack: Node.js 22 + BullMQ + ioredis + Supabase + FFmpeg Direct Copy
 * Architecture: Isolated Worker Node (stream-worker-node)
 * ============================================================================
 * 
 * Key Architectural Highlights:
 * 1. Strict Per-Container Capacity: Enforces MAX_CONCURRENT_STREAMS = 10.
 *    Any extra jobs remain in BullMQ queue for sibling worker nodes.
 * 2. Process Isolation Registry: Per-stream child process tracking prevents
 *    cross-stream crashes when an individual stream fails or stops.
 * 3. Resource & Memory Watchdog: Monitors CPU & RSS memory against container
 *    cgroup boundaries (2GB limit) and prevents OOM crashes.
 * 4. Modular Storage Integration: Streams from Supabase Storage ('stream-assets')
 *    by default with switchable S3-compatible Cloudflare R2 fallback.
 * 5. High-Availability Auto-Recovery: Backoff watchdogs, process telemetry,
 *    and graceful teardown with Docker HEALTHCHECK integration.
 */

import { UnrecoverableError, Worker } from 'bullmq';
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { redisConfig, redisClient, QUEUE_NAME, streamQueue } from './queue.js';
import { supabase, SUPABASE_STORAGE_BUCKET, STORAGE_PROVIDER, getPublicStorageUrl, getSignedStorageUrl } from './supabase.js';
import { getStorageProvider } from './storage.js';
import { parseR2ObjectUrl, normalizeR2ObjectKey } from './r2ObjectUrl.js';
import { isR2ObjectNotFound, recordMissingR2Source, classifyR2SourceError, r2ObjectMissingMessage, logR2ObjectRequest } from './r2MissingSource.js';
import { buildStreamDestinationPlan, selectStreamDestinationsForAttempt } from './streamDestinations.js';
import { runWithStreamLease } from './streamLeaseRunner.js';
import { reconcileWorkerStartup as reconcileWorkerStartupState } from './workerStartupReconciliation.js';
import { sanitizeChildProcessError, sanitizeFfmpegDiagnostic } from './streamDiagnostics.js';
import { claimStreamOwnership, updateStreamWhenOwned } from './streamOwnership.js';
import { cleanupOrphanedVideoCacheFiles, acquireVideoCache, getVideoCacheStats } from './videoCache.js';
import { stopStreamsThenClose } from './workerShutdown.js';
import { terminateChildAndWait, terminateChildAndReleaseCache, scheduleRestartAfterExit } from './ffmpegLifecycle.js';
import { retryCachePreparation } from './cacheFallback.js';
import { downloadVideoToLocalFile, resolveLocalUpload } from './localVideoSource.js';
import { parseFfmpegProgressRecord, probeFfmpegVideoMetadata, readProcessMemoryMb, sampleProcessCpuPercent } from './ffmpegProgress.js';
import { buildStrictLiveVideoEncodingArgs, inspectVideoPlanLimits } from './planVideoLimits.js';
import { FREE_QUOTA_EXHAUSTED_MESSAGE, FREE_QUOTA_EXHAUSTED_REASON, FREE_TRIAL_EXPIRED_REASON, createFreeStreamQuota, getEffectiveQuotaTier, getRollingFreeUsageSeconds, inspectFreeQuotaAtWorkerEntry, loadFreeQuotaProfile, loadFreeQuotaUsageEvents, recordFreeQuotaUsageWithLimit } from './freeStreamQuota.js';
import { discardFreeStreamStartJobs, isFreeTierProfile, reconcileFreeStreamRows, stopFreeStreamRow } from './freeStreamRecovery.js';
import { isStreamManuallyStopped, markStreamManuallyStopped } from './freeStreamStopIntent.js';
import { finalizeFreeQuotaStop } from './freeQuotaStopFinalizer.js';

dotenv.config();

// ----------------------------------------------------------------------------
// Worker Node Identity & Capacity Configuration
// ----------------------------------------------------------------------------
export const WORKER_NODE_ID = process.env.WORKER_NODE_ID || `worker-node-${os.hostname()}-${randomUUID().slice(0, 8)}`;
const WORKER_BOOTED_AT_MS = Date.now();
export const MAX_CONCURRENT_STREAMS = Math.max(1, Number.parseInt(process.env.MAX_CONCURRENT_STREAMS || '10', 10) || 10);
export const MAX_RESTART_RETRIES = Math.max(0, Number.parseInt(process.env.MAX_RESTART_RETRIES || '5', 10) || 0);
const BASE_RECONNECT_DELAY_MS = 3000; // 3-second base exponential backoff
const DEFAULT_CONCURRENCY = Math.max(1, Math.min(
  Number.parseInt(process.env.WORKER_CONCURRENCY || '10', 10) || 10,
  MAX_CONCURRENT_STREAMS,
));
let currentConcurrency = DEFAULT_CONCURRENCY;

const HEARTBEAT_FILE = path.resolve('/tmp/worker-heartbeat.json');
const DEFAULT_UPLOADS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../uploads');
const MEMORY_CEILING_MB = parseInt(process.env.MEMORY_CEILING_MB || '1850', 10); // Hard limit 2048MB, soft cycle at 1850MB
const CONTAINER_HARD_MEMORY_LIMIT_MB = 2048;

console.log('====================================================================');
console.log('[StreamPulse Worker] Node ID: ' + WORKER_NODE_ID);
console.log('[StreamPulse Worker] Queue: "' + QUEUE_NAME + '"');
console.log('[StreamPulse Worker] Hard Limit: MAX ' + MAX_CONCURRENT_STREAMS + ' concurrent streams per container');
var reconnectDelaySecs = BASE_RECONNECT_DELAY_MS / 1000;
console.log('[StreamPulse Worker] Auto-Recovery: MAX ' + MAX_RESTART_RETRIES + ' retries with ' + reconnectDelaySecs + 's exponential backoff');
console.log('[StreamPulse Worker] File input pacing: -re; video/audio stream copy enabled');
console.log('[StreamPulse Worker] Storage Provider: ' + STORAGE_PROVIDER.toUpperCase() + ' (Bucket: ' + SUPABASE_STORAGE_BUCKET + ')');
console.log('====================================================================');

// ----------------------------------------------------------------------------
// 1. Process Registry: Isolated Stream Tracking
// Maps streamId -> streamController
// Guarantees stopping or crashing one stream NEVER drops concurrent sibling streams!
// ----------------------------------------------------------------------------
const activeStreams = new Map();
const pendingStreamStarts = new Map();
const freeStopDirectivesInFlight = new Set();
const SIGNED_SOURCE_URL_TTL_MS = 24 * 60 * 60 * 1000;
const SIGNED_SOURCE_REFRESH_SKEW_MS = 5 * 60 * 1000;

function terminateFfmpegChild(child, gracePeriodMs = 5000) {
  return terminateChildAndWait(child, { gracePeriodMs });
}

function redactUrlQuery(value) {
  try {
    new URL(value);
    return '[REMOTE VIDEO SOURCE REDACTED]';
  } catch {
    return value;
  }
}

function logFfmpegLifecycle(event, details = {}) {
  console.log(`[FFmpeg Lifecycle] ${JSON.stringify({ timestamp: new Date().toISOString(), event, ...details })}`);
}

/**
 * Gracefully terminates the exact FFmpeg child process associated with streamId.
 * Sets isIntentionalStop = true to prevent auto-recovery loop from restarting.
 * Uses SIGTERM initially, with a 5-second fallback to SIGKILL if stubborn.
 */
export async function stopStreamProcess(streamId, reason = 'User requested stop') {
  const streamInstance = activeStreams.get(streamId);

  if (!streamInstance) {
    const pendingStart = pendingStreamStarts.get(streamId);
    if (pendingStart) {
      pendingStart.abortController.abort();
      console.log('[Process Tracker] Cancelled pending start for stream ' + streamId + ' on worker node ' + WORKER_NODE_ID + '.');
      return true;
    }
    console.log('[Process Tracker] Stream ' + streamId + ' not running on worker node ' + WORKER_NODE_ID + '.');
    return true;
  }

  console.log('[Process Tracker] Terminating stream ' + streamId + ' (Reason: ' + reason + ')');
  // Stop is authoritative: mark intentional and cancel any scheduled reconnect
  // before awaiting process termination, so crash handling cannot restart it.
  streamInstance.isIntentionalStop = true;

  if (typeof streamInstance.stop === 'function') {
    return await streamInstance.stop(reason);
  }

  const { child, pid } = streamInstance;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (stopped) => {
      if (settled) return;
      settled = true;
      clearTimeout(forceKillTimer);
      activeStreams.delete(streamId);
      resolve(stopped);
    };
    const forceKillTimer = setTimeout(() => {
      try {
        console.warn('[Process Tracker] Stream ' + streamId + ' PID ' + pid + ' did not exit in 5s. Sending SIGKILL.');
        child?.kill('SIGKILL');
      } catch (err) {
        console.error('[Process Tracker] SIGKILL failed for stream ' + streamId + ':', err?.message || err);
        finish(false);
      }
    }, 5000);

    child?.once('exit', () => {
      console.log('[Process Tracker] Stream ' + streamId + ' stopped. Remaining active: ' + activeStreams.size + '/' + MAX_CONCURRENT_STREAMS);
      finish(true);
    });

    try {
      child?.kill('SIGTERM');
    } catch (err) {
      clearTimeout(forceKillTimer);
      console.error('[Process Tracker] SIGTERM failed for stream ' + streamId + ':', err?.message || err);
      finish(child?.exitCode != null || child?.signalCode != null || !child);
    }
  });
}

async function finalizeFreeStreamStopWithoutLocalController(streamId) {
  const { data: row, error } = await supabase.from('streams')
    .select('id,user_id,status,ffmpeg_pid,worker_node_id,last_heartbeat,updated_at')
    .eq('id', streamId).maybeSingle();
  if (error) throw error;
  if (!row) return false;
  const { data: profile, error: profileError } = await supabase.from('profiles')
    .select('role,plan_tier,subscription_tier,expires_at,subscription_status,paid_plan_tier,paid_plan_expires_at')
    .eq('id', row.user_id).maybeSingle();
  if (profileError) throw profileError;
  if (!profile || !isFreeTierProfile(profile)) return false;
  await discardFreeStreamStartJobs(streamQueue, streamId);
  if (String(row.status).toLowerCase() === 'stopped' && row.ffmpeg_pid == null) return true;
  if (String(row.status).toLowerCase() !== 'stopping') return false;
  const stopped = await stopFreeStreamRow({ database: supabase, row, redis: redisClient });
  if (!stopped) {
    const { data: latest, error: latestError } = await supabase.from('streams')
      .select('status,ffmpeg_pid').eq('id', streamId).maybeSingle();
    if (latestError) throw latestError;
    if (String(latest?.status).toLowerCase() === 'stopped' && latest?.ffmpeg_pid == null) return true;
    console.warn(`[Free Stream STOP] Ownership or status changed before finalizing ${streamId}; leaving the newer row untouched.`);
  }
  return stopped;
}

async function reconcileStoppedStream(streamId, reason = 'Stop reconciliation', cutoff = null) {
  const stopRequested = reason.includes('STOP command');
  const stopIntentPromise = stopRequested
    ? markStreamManuallyStopped(redisClient, streamId).catch((error) => {
      console.error(`[Manual Stop] Could not persist stop intent for ${streamId}:`, error?.message || error);
    })
    : Promise.resolve();
  if (stopRequested) {
    try { await stopIntentPromise; }
    catch {}
    try { await discardFreeStreamStartJobs(streamQueue, streamId); }
    catch (error) { console.error(`[Manual Stop] Could not discard start jobs for ${streamId}:`, error?.message || error); }
  }
  const streamInstance = activeStreams.get(streamId);
  if (!streamInstance) {
    if (stopRequested) {
      const pendingStart = pendingStreamStarts.get(streamId);
      pendingStart?.abortController?.abort();
      await stopIntentPromise;
      return finalizeFreeStreamStopWithoutLocalController(streamId);
    }
    // The watchdog may find a stale Free stopping row after its owning
    // controller disappeared; finalize only after the helper verifies tier
    // and current stopping status. Paid rows remain untouched.
    return finalizeFreeStreamStopWithoutLocalController(streamId);
  }
  if (stopRequested) {
    try {
      await stopIntentPromise;
      if (pendingStreamStarts.has(streamId)) {
        pendingStreamStarts.get(streamId).abortController.abort();
        // Abort can race the worker's start handler. Continue through stop
        // reconciliation so an already-registered controller is also stopped.
      }
    } catch (error) {
      console.error(`[Manual Stop] Could not complete pending-start cancellation for ${streamId}:`, error?.message || error);
    }
  }
  const leaseToken = streamInstance?.leaseToken;
  if (streamInstance) {
    streamInstance.isIntentionalStop = true;
    if (typeof streamInstance.cancelRestart === 'function') streamInstance.cancelRestart();
  }
  try {
    await stopStreamProcess(streamId, reason);
  } catch (error) {
    console.error(`[Stop Reconciliation] Process termination failed for ${streamId}:`, error?.message || error);
  } finally {
    try {
      if (stopRequested) {
        const now = new Date().toISOString();
        if (leaseToken) {
          const released = await updateStreamWhenOwned(supabase, {
            streamId,
            token: leaseToken,
            updates: {
              status: 'stopped', ffmpeg_pid: null, last_error: null,
              updated_at: now, last_stopped_at: now,
            },
            release: true,
          });
          if (released) return;
          console.warn(`[Stop Reconciliation] Ownership changed while finalizing ${streamId}; checking stale stop state.`);
        }
        const { data: latest, error: latestError } = await supabase.from('streams')
          .select('id,status,ffmpeg_pid,worker_node_id')
          .eq('id', streamId).eq('status', 'stopping').maybeSingle();
        if (latestError) throw latestError;
        const local = activeStreams.get(streamId);
        const child = local?.child;
        const liveLocalChild = Boolean(child && child.exitCode == null && child.signalCode == null);
        if (latest && !liveLocalChild && (await isStreamManuallyStopped(redisClient, streamId) || stopRequested)) {
          let staleStop = supabase.from('streams').update({
            status: 'stopped', ffmpeg_pid: null, worker_node_id: null,
            last_heartbeat: null, updated_at: now, last_stopped_at: now,
          }).eq('id', streamId).eq('status', 'stopping').eq('worker_node_id', latest.worker_node_id || null);
          if (cutoff) staleStop = staleStop.lt('updated_at', cutoff);
          const { error: finalizeError } = await staleStop;
          if (finalizeError) throw finalizeError;
          return;
        }
          const finalized = await finalizeFreeStreamStopWithoutLocalController(streamId);
          if (finalized) return;
          // A free-plan row can change during ownership reconciliation. Do not
          // overwrite a newer/live owner; leave it for its owner or watchdog.
          if (liveLocalChild) return;
          const { data: currentRow, error: currentError } = await supabase.from('streams')
            .select('id,user_id,status,ffmpeg_pid,worker_node_id,last_heartbeat,updated_at')
            .eq('id', streamId).eq('status', 'stopping').maybeSingle();
          if (currentError) throw currentError;
          if (!currentRow) return;
          const { data: currentProfile, error: currentProfileError } = await supabase.from('profiles')
            .select('role,plan_tier,subscription_tier,expires_at,subscription_status,paid_plan_tier,paid_plan_expires_at')
            .eq('id', currentRow.user_id).maybeSingle();
          if (currentProfileError) throw currentProfileError;
          if (currentProfile && isFreeTierProfile(currentProfile)) return;
          await finalizeFreeStreamStopWithoutLocalController(streamId);
          return;
      } else {
        let update = supabase.from('streams').update({
          status: 'stopped', ffmpeg_pid: null, worker_node_id: null,
          last_heartbeat: null, updated_at: now, last_stopped_at: now,
        }).eq('id', streamId).eq('status', 'stopping');
        if (cutoff) update = update.lt('updated_at', cutoff);
        const { error } = await update;
        if (error) throw error;
        return;
      }
      const now = new Date().toISOString();
      const { error } = await supabase.from('streams').update({
        status: 'stopped',
        ffmpeg_pid: null,
        worker_node_id: null,
        last_heartbeat: null,
        updated_at: now,
        last_stopped_at: now,
      }).eq('id', streamId).eq('status', 'stopping').lt('updated_at', cutoff || new Date(Date.now() - STOP_STALE_AFTER_MS).toISOString());
      if (error) throw error;
    } catch (error) {
      console.error(`[Stop Reconciliation] Could not persist stopped state for ${streamId}:`, error?.message || error);
    }
  }
}

// ----------------------------------------------------------------------------
// 2. FFmpeg Isolated Spawn Engine with Autonomous Auto-Recovery & Zero-Lag Flags
// ----------------------------------------------------------------------------
async function launchFfmpegStream(job, lease, abortSignal) {
  const {
    streamId, videoUrl, streamKey, rtmpServerUrl, destinations, subscriptionTier, orientation,
    maxHeight, maxBitrateKbps, normalized, normalizationStatus, normalizedObjectKey, preprocessProfile,
  } = job.data;

  // Defense in depth: only ready processed or direct-source uploads enter
  // this worker. FFmpeg keeps their existing audio and video bitstreams.
  if (normalized !== true || normalizationStatus !== 'ready' || !normalizedObjectKey
    || !['youtube-stream-copy-v1', 'direct-stream-copy-v1'].includes(preprocessProfile)) {
    throw new Error('Live streaming requires a ready video source.');
  }

  // Container Overload Load-Balancing & Failover (Auto-Shift):
  // When a worker container reaches 10 active streams, route new stream requests dynamically
  // to the next available idle worker node via BullMQ failover.
  if (activeStreams.size >= MAX_CONCURRENT_STREAMS) {
    var overloadNotice = '[Container Overload Auto-Shift] Worker container ' + WORKER_NODE_ID + ' saturated (' + activeStreams.size + '/' + MAX_CONCURRENT_STREAMS + '). Auto-shifting stream ' + streamId + ' to next idle worker node...';
    console.warn(overloadNotice);
    throw new Error('CONTAINER_OVERLOAD: ' + overloadNotice);
  }
  if (activeStreams.has(streamId)) {
    throw new Error('This worker already owns a process for the requested stream.');
  }
  const ownershipToken = lease?.token;
  if (typeof ownershipToken !== 'string' || !ownershipToken) {
    throw new Error('A distributed ownership token is required before FFmpeg can start.');
  }

  // Keep the YouTube backup separate from secondary tee outputs; the backup
  // becomes the primary endpoint only after an FFmpeg failure and reconnect.
  const destinationPlan = buildStreamDestinationPlan({
    rtmpServerUrl,
    streamKey,
    destinations,
    subscriptionTier,
  });
  const activeDestinations = destinationPlan.destinations;

  // Resolve video source from active modular storage adapter (Supabase or switchable R2)
  let inputSource = videoUrl;
  let signedUrlGeneratedAt = null;
  let signedUrlTtlMs = null;
  let refreshSignedInputSource = null;
  let storageSourceToCache = null;
  let r2CacheAttempted = false;
  let cachedR2SourceLease = null;
  const streamStartController = new AbortController();
  const sensitiveValues = [streamKey, ...(Array.isArray(destinations) ? destinations.map((destination) => destination?.streamKey) : [])];
  if (videoUrl && !videoUrl.startsWith('http://') && !videoUrl.startsWith('https://')) {
    // Resolve API-facing /uploads URLs against this worker's configured local
    // directory; preserve other absolute paths for existing deployments.
    if (videoUrl.startsWith('/')) {
      inputSource = resolveLocalUpload(
        videoUrl,
        process.env.UPLOADS_DIR || DEFAULT_UPLOADS_DIR,
      ) || videoUrl;
    } else {
      const r2Provider = STORAGE_PROVIDER === 'r2' ? getStorageProvider('r2') : null;
      const cleanPath = r2Provider
        ? normalizeR2ObjectKey(videoUrl, r2Provider.bucket)
        : videoUrl.replace(/^(stream-assets|live-stream-assets)\//, '').replace(/^\/+/, '');
      if (r2Provider) {
        logR2ObjectRequest({ operation: 'HeadObject', bucket: r2Provider.bucket, key: cleanPath });
        const metadata = await r2Provider.headObject(cleanPath);
        storageSourceToCache = {
          provider: r2Provider,
          objectKey: cleanPath,
          expectedBytes: Number(metadata.ContentLength),
          etag: metadata.ETag || null,
          lastModified: metadata.LastModified instanceof Date ? metadata.LastModified.toISOString() : null,
        };
        inputSource = '[R2 source will be cached locally]';
      } else {
        const provider = getStorageProvider(STORAGE_PROVIDER);
        if (typeof provider.headObject === 'function') {
          try {
            const metadata = await provider.headObject(cleanPath);
            const expectedBytes = Number(metadata?.ContentLength);
            const etag = metadata?.ETag || null;
            const lastModified = metadata?.LastModified
              ? new Date(metadata.LastModified).toISOString()
              : null;
            if (Number.isSafeInteger(expectedBytes) && expectedBytes > 0 && (etag || lastModified)) {
              storageSourceToCache = { provider, objectKey: cleanPath, expectedBytes, etag, lastModified };
            }
          } catch {
            // Metadata is optional; retain the existing signed-URL download path.
          }
        }
        let signedUrl = null;
        try {
          signedUrl = await getSignedStorageUrl(cleanPath);
        } catch {
          console.warn('[FFmpeg Engine] Storage URL signing failed for stream ' + streamId);
        }
        inputSource = signedUrl || getPublicStorageUrl(cleanPath);
        if (signedUrl) {
          refreshSignedInputSource = () => provider.getSignedUrl(cleanPath, SIGNED_SOURCE_URL_TTL_MS / 1000);
          signedUrlGeneratedAt = Date.now();
          signedUrlTtlMs = SIGNED_SOURCE_URL_TTL_MS;
        }
      }
    }
  } else if (typeof videoUrl === 'string' && /^https?:\/\//i.test(videoUrl)) {
    let identifiedR2Source = false;
    try {
      const parsedUrl = new URL(videoUrl);
      const r2Provider = getStorageProvider('r2');
      const r2Object = parseR2ObjectUrl(videoUrl, {
        bucket: r2Provider.bucket,
        endpoint: r2Provider.endpoint,
        publicDomain: r2Provider.publicDomain,
      });
      identifiedR2Source = Boolean(r2Object);
      const pathname = decodeURIComponent(parsedUrl.pathname.replace(/^\/+/, ''));
      const supabaseStorageMatch = pathname.match(/^storage\/v1\/object\/(?:public|sign|authenticated)\/[^/]+\/(.+)$/);
      const isSupabaseStorageUrl = parsedUrl.hostname.includes('supabase.co') && Boolean(supabaseStorageMatch);
      if (r2Object || isSupabaseStorageUrl) {
        const isR2Url = Boolean(r2Object);
        const objectKey = isR2Url ? r2Object.key : supabaseStorageMatch[1];
        const provider = isR2Url ? r2Provider : getStorageProvider('supabase');
        if (isR2Url) {
          logR2ObjectRequest({ operation: 'HeadObject', bucket: r2Object.bucket, key: objectKey });
          const metadata = await provider.headObject(objectKey);
          storageSourceToCache = {
            provider,
            objectKey,
            expectedBytes: Number(metadata.ContentLength),
            etag: metadata.ETag || null,
            lastModified: metadata.LastModified instanceof Date ? metadata.LastModified.toISOString() : null,
          };
          inputSource = '[R2 source will be cached locally]';
        } else {
          try {
            const metadata = await provider.headObject(objectKey);
            const expectedBytes = Number(metadata?.ContentLength);
            const etag = metadata?.ETag || null;
            const lastModified = metadata?.LastModified
              ? new Date(metadata.LastModified).toISOString()
              : null;
            if (Number.isSafeInteger(expectedBytes) && expectedBytes > 0 && (etag || lastModified)) {
              storageSourceToCache = { provider, objectKey, expectedBytes, etag, lastModified };
            }
          } catch {
            // Metadata is optional; retain the existing signed-URL download path.
          }
          const signedUrl = await provider.getSignedUrl(objectKey, SIGNED_SOURCE_URL_TTL_MS / 1000);
          if (signedUrl && signedUrl !== videoUrl) {
            inputSource = signedUrl;
            refreshSignedInputSource = () => provider.getSignedUrl(objectKey, SIGNED_SOURCE_URL_TTL_MS / 1000);
            signedUrlGeneratedAt = Date.now();
            signedUrlTtlMs = SIGNED_SOURCE_URL_TTL_MS;
          }
        }
      }
    } catch (err) {
      if (identifiedR2Source) {
        const provider = getStorageProvider('r2');
        const object = parseR2ObjectUrl(videoUrl, {
          bucket: provider.bucket,
          endpoint: provider.endpoint,
          publicDomain: provider.publicDomain,
        });
        logR2ObjectRequest({
          operation: 'HeadObject',
          bucket: object?.bucket || provider.bucket,
          key: object?.key || 'unknown',
        });
        const status = err?.$metadata?.httpStatusCode ?? err?.statusCode ?? err?.status ?? 'unknown';
        console.error('[FFmpeg Engine] R2 source preparation failed:', {
          name: err?.name || 'Error',
          message: err?.cause?.message || err?.message || 'Unknown error',
          httpStatus: status,
        });
        if (isR2ObjectNotFound(err)) {
          await recordMissingR2Source({
            streamId,
            persist: (id, updates, release) => updateStreamWhenOwned(supabase, {
              streamId: id,
              token: lease?.token,
              updates,
              release,
            }),
            publish: async (payload) => {
              try {
                await redisClient.publish(`stream:telemetry:${streamId}`, JSON.stringify(payload));
                await redisClient.publish('stream-telemetry-events', JSON.stringify(payload));
              } catch {}
            },
          });
          throw await classifyR2SourceError(err);
        }
        throw new Error('R2 video could not be prepared for local worker storage.');
      }
      console.warn('[FFmpeg Engine] Remote video source could not be resolved for stream ' + streamId);
    }
  }

  if (lease?.lost) {
    throw new Error('Distributed stream lock was lost before FFmpeg startup.');
  }
  if (abortSignal?.aborted) return;

  const claimTimestamp = new Date().toISOString();
  const claimed = await claimStreamOwnership(supabase, {
    streamId,
    token: ownershipToken,
    redis: redisClient,
    workerNodeId: WORKER_NODE_ID,
    updates: {
      status: 'starting',
      ffmpeg_pid: null,
      last_heartbeat: claimTimestamp,
      last_error: null,
      updated_at: claimTimestamp,
    },
  });
  if (!claimed) {
    throw new Error('The stream is owned by another runtime or has a current heartbeat.');
  }

  // Reload the owner profile at job execution time. Queue payloads can become
  // stale while waiting; only the current paid entitlement and lifetime usage
  // decide whether FFmpeg may start.
  let entry;
  try {
    entry = await inspectFreeQuotaAtWorkerEntry({
      userId: job.data.userId,
      loadProfile: (userId) => loadFreeQuotaProfile(supabase, userId),
      now: Date.now,
      markExhausted: async () => {},
    });
  } catch (error) {
    await updateStreamWhenOwned(supabase, {
      streamId,
      token: ownershipToken,
      updates: { status: 'stopped', ffmpeg_pid: null, last_error: 'Could not verify stream plan before start.', updated_at: new Date().toISOString() },
      release: true,
    }).catch(() => false);
    throw error;
  }
  const isFreePlan = entry.free;
  if (await isStreamManuallyStopped(redisClient, streamId, job.data.manualStartRequestedAt)) {
    const timestamp = new Date().toISOString();
    const message = 'Stream was manually stopped; use an explicit start request before streaming again.';
    await updateStreamWhenOwned(supabase, { streamId, token: ownershipToken,
      updates: { status: 'stopped', ffmpeg_pid: null, last_error: message, updated_at: timestamp, last_stopped_at: timestamp }, release: true,
    }).catch(() => false);
    throw new UnrecoverableError(message);
  }
  const requestedAtMs = Date.parse(job.data.manualStartRequestedAt || '');
  if (isFreePlan && (!Number.isFinite(requestedAtMs) || requestedAtMs < WORKER_BOOTED_AT_MS)) {
    const timestamp = new Date().toISOString();
    const message = 'Recovered Free stream start jobs are disabled; use an explicit manual start request.';
    console.warn(`[Worker Boot] ${timestamp} Rejected recovered Free stream job for ${streamId}; no FFmpeg process will start.`);
    await updateStreamWhenOwned(supabase, {
      streamId, token: ownershipToken,
      updates: { status: 'stopped', ffmpeg_pid: null, last_error: message, updated_at: timestamp, last_stopped_at: timestamp },
      release: true,
    }).catch(() => false);
    throw new UnrecoverableError(message);
  }
  if (entry.exhausted || entry.trialExpired) {
    const message = entry.trialExpired ? 'The Free trial has expired.' : FREE_QUOTA_EXHAUSTED_MESSAGE;
    const timestamp = new Date().toISOString();
    console.warn(`[Free Quota] ${timestamp} Blocked FFmpeg start for exhausted Free user ${job.data.userId} on stream ${streamId} (${entry.usedSeconds}/${entry.maxSeconds}s lifetime).`);
    await updateStreamWhenOwned(supabase, {
      streamId,
      token: ownershipToken,
      updates: { status: 'stopped', ffmpeg_pid: null, last_error: message, updated_at: timestamp, last_stopped_at: timestamp },
      release: true,
    }).catch(() => false);
    throw new UnrecoverableError(message);
  }
  return new Promise((resolve, reject) => {
    let reconnectAttempts = 0;
    let youtubeBackupActive = false;
    let currentChild = null;
    let reconnectTimeout = null;
    let isTerminated = false;
    let ffmpegStartSequence = 0;
    let telemetryUpdateCount = 0;
    let telemetrySequence = 0;
    const isVertical = orientation === 'vertical';
    let leaseLostError = null;
    let leaseLossHandled = false;
    let heartbeatTimer = null;
    let progressWatchdogTimer = null;
    let cacheTelemetry = { cache_status: storageSourceToCache ? 'pending' : 'local-or-remote' };
    const releaseCachedR2Source = async () => {
      const cacheLease = cachedR2SourceLease;
      cachedR2SourceLease = null;
      if (cacheLease) await cacheLease.release().catch(() => {});
    };
    const terminateAndReleaseCachedSource = async (child) => {
      return terminateChildAndReleaseCache(child, releaseCachedR2Source);
    };
    const publishTelemetry = async (payload) => {
      try {
        const message = JSON.stringify(payload);
        await redisClient.publish(`stream:telemetry:${streamId}`, message);
        await redisClient.publish('stream-telemetry-events', message);
      } catch {}
    };
    const handleAbort = () => {
      streamStartController.abort();
      void (async () => {
        try {
          await markStreamManuallyStopped(redisClient, streamId);
        } catch (error) {
          console.error(`[Manual Stop] Could not persist cancellation intent for ${streamId}:`, error?.message || error);
        }
        await streamController.stop('Start cancelled before broadcast');
      })();
    };
    const updateOwnedStream = (updates, release = false) => updateStreamWhenOwned(supabase, {
      streamId,
      token: ownershipToken,
      updates,
      release,
    });
    let freeQuotaFlushPromise = Promise.resolve();
    let freeQuotaTimer = null;
    let freeQuotaLastTickAt = null;
    let freeQuotaStopRequested = false;
    const freeQuota = isFreePlan ? createFreeStreamQuota({
      maxSeconds: 3600,
      consumeSeconds: async (seconds) => {
        let result;
        try {
          result = await recordFreeQuotaUsageWithLimit(supabase, { userId: job.data.userId, streamId, seconds });
        } catch (error) {
          const missingRpc = ['PGRST202', '42883'].includes(String(error?.code || ''))
            || /record_free_stream_usage_event.*(not found|does not exist|schema cache)/i.test(String(error?.message || ''));
          if (!missingRpc) throw error;
          console.error('[Free Quota] Atomic usage RPC is unavailable; using direct ledger insert fallback:', error);
          const { data: events, error: readError } = await supabase.from('free_stream_usage_events')
            .select('seconds_used, recorded_at').eq('user_id', job.data.userId);
          if (readError) throw readError;
        const used = getRollingFreeUsageSeconds(events);
          if (used >= 3600) return { tracked: true, used_seconds: used, remaining_seconds: 0, exhausted: true };
          const added = Math.min(Math.max(0, Math.floor(Number(seconds) || 0)), 3600 - used);
          if (added > 0) {
            const { error: insertError } = await supabase.from('free_stream_usage_events').insert({
              user_id: job.data.userId,
              stream_id: streamId,
              seconds_used: added,
              recorded_at: new Date().toISOString(),
            });
            if (insertError) throw insertError;
          }
          result = { tracked: true, used_seconds: used + added, remaining_seconds: 3600 - used - added, exhausted: used + added >= 3600 };
        }
        if (result.paid) return { ...result, paid: true };
        if (result.expired) return { ...result, exhausted: true, expired: true };
        if (result.tracked === false && result.exhausted === true) return { ...result, exhausted: true };
        const usedSeconds = Number(result.used_seconds) || 0;
        if (usedSeconds >= 3600) streamController.stopReason = FREE_QUOTA_EXHAUSTED_REASON;
        return { ...result, used_seconds: usedSeconds, remaining_seconds: Math.max(0, 3600 - usedSeconds), exhausted: result.exhausted === true || usedSeconds >= 3600 };
      },
      stop: async (reason) => {
        freeQuotaStopRequested = reason === FREE_QUOTA_EXHAUSTED_REASON || reason === FREE_TRIAL_EXPIRED_REASON;
        if (freeQuotaTimer) clearInterval(freeQuotaTimer);
        freeQuotaTimer = null;
        streamController.stopReason = reason;
        void streamController.stop(reason).catch((error) => {
          console.error(`[Free Quota] ${new Date().toISOString()} Direct stream stop failed for ${streamId}:`, error?.message || error);
        });
      },
    }) : null;
    const setFreeQuotaLive = (isLive) => {
      if (!freeQuota || streamController.isIntentionalStop) return;
      if (isLive && !freeQuotaTimer) {
        freeQuotaLastTickAt = Date.now();
        freeQuotaTimer = setInterval(() => {
          const now = Date.now();
          const delta = Math.max(0, Math.floor((now - freeQuotaLastTickAt) / 1000));
          freeQuotaLastTickAt += delta * 1000;
          freeQuotaFlushPromise = freeQuotaFlushPromise.then(() => freeQuota.addSeconds(delta)).catch((error) => {
            console.error('[Free Quota] Usage accounting failed; stream usage may not be recorded. Verify service-role access, free_stream_usage_events schema, and record_free_stream_usage_event RPC:', error);
            streamController.stopReason = 'Free quota accounting unavailable';
            void streamController.stop('Free quota accounting unavailable');
          });
          freeQuotaFlushPromise = freeQuotaFlushPromise.then(async () => {
            if (freeQuota.stopped) {
              clearInterval(freeQuotaTimer);
              freeQuotaTimer = null;
            }
          });
        }, 1000);
        freeQuotaTimer.unref?.();
      } else if (!isLive && freeQuotaTimer) {
        clearInterval(freeQuotaTimer);
        freeQuotaTimer = null;
        const delta = Math.max(0, Math.floor((Date.now() - freeQuotaLastTickAt) / 1000));
        freeQuotaLastTickAt = null;
        freeQuotaFlushPromise = freeQuotaFlushPromise.then(() => freeQuota.addSeconds(delta))
          .then(() => freeQuota.drain()).catch((error) => {
            console.error('[Free Quota] Final usage accounting failed; verify service-role access, free_stream_usage_events schema, and record_free_stream_usage_event RPC:', error);
            streamController.stopReason = 'Free quota accounting unavailable';
            void streamController.stop('Free quota accounting unavailable');
          });
      }
    };

  console.log("[FFmpeg Engine] Preparing stream " + streamId + " | Destinations: " + activeDestinations.length);
  console.log("[FFmpeg Engine] Source: " + redactUrlQuery(inputSource) + " | Vertical: " + isVertical + " | DirectCopy: true");

    // Stream Controller registered in activeStreams
    const streamController = {
      streamId,
      job,
      startedAt: new Date(),
      destinationsCount: activeDestinations.length,
      get child() { return currentChild; },
      get pid() { return currentChild?.pid || null; },
      get reconnectAttempts() { return reconnectAttempts; },
      isIntentionalStop: false,
      get isFreeQuotaStop() { return freeQuotaStopRequested; },
      stop: async (reason = 'User requested stop', { startupReconciliation = false } = {}) => {
        isTerminated = true;
        streamController.stopReason = reason;
        streamController.isIntentionalStop = true;
        streamStartController.abort();
        if (freeQuotaTimer) {
          clearInterval(freeQuotaTimer);
          freeQuotaTimer = null;
          if (![FREE_QUOTA_EXHAUSTED_REASON, 'Free quota accounting unavailable'].includes(reason)) {
            const elapsed = Math.max(0, Math.floor((Date.now() - freeQuotaLastTickAt) / 1000));
            freeQuotaLastTickAt = null;
            freeQuotaFlushPromise = freeQuotaFlushPromise.then(() => freeQuota?.addSeconds(elapsed)).catch(() => {});
          }
        }
        try {
          await freeQuotaFlushPromise;
        } catch (error) {
          console.error('[Free Quota] Final usage write failed:', error?.message || error);
          if (reason !== FREE_QUOTA_EXHAUSTED_REASON) {
            streamController.stopReason = 'Free quota accounting unavailable';
            reason = 'Free quota accounting unavailable';
          }
        }
        if (reconnectTimeout) {
          clearTimeout(reconnectTimeout);
          reconnectTimeout = null;
        }

        logFfmpegLifecycle('controller_stop_started', { timestamp: new Date().toISOString(), streamId, pid: currentChild?.pid ?? null, reason, workerNodeId: WORKER_NODE_ID });
        const childStopped = await terminateAndReleaseCachedSource(currentChild);
        if (!childStopped) {
          console.error('[Process Tracker] Could not confirm FFmpeg exit for stream ' + streamId + '; forcing termination before finalizing stop.');
          try { currentChild?.kill('SIGKILL'); } catch (error) {
            console.error('[Process Tracker] SIGKILL failed for stream ' + streamId + ':', error?.message || error);
          }
          await new Promise((resolve) => {
            const child = currentChild;
            if (!child || child.exitCode != null || child.signalCode != null) return resolve();
            const timer = setTimeout(resolve, 1000);
            child.once('exit', () => { clearTimeout(timer); resolve(); });
          });
          if (currentChild && currentChild.exitCode == null && currentChild.signalCode == null) {
            logFfmpegLifecycle('stop_unconfirmed', { streamId, pid: currentChild.pid ?? null, reason, workerNodeId: WORKER_NODE_ID });
          }
        }
        if (reason === FREE_QUOTA_EXHAUSTED_REASON) {
          await freeQuotaFlushPromise;
          try { await freeQuota?.drain(); }
          catch (error) {
            console.error('[Free Quota] Final usage write after quota stop failed:', error?.message || error);
            streamController.stopReason = 'Free quota accounting unavailable';
          }
        }
        if (reason !== FREE_QUOTA_EXHAUSTED_REASON) {
          try { await freeQuotaFlushPromise; }
          catch (error) {
            console.error('[Free Quota] Final usage write failed:', error?.message || error);
            streamController.stopReason = 'Free quota accounting unavailable';
            reason = 'Free quota accounting unavailable';
          }
        }
        if (startupReconciliation && (activeStreams.get(streamId) !== streamController
          || (currentChild && currentChild.exitCode == null && currentChild.signalCode == null))) return false;
        if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
        if (progressWatchdogTimer) { clearInterval(progressWatchdogTimer); progressWatchdogTimer = null; }
        if (activeStreams.get(streamId) === streamController) activeStreams.delete(streamId);

        const released = startupReconciliation ? true : await updateOwnedStream({
          status: reason === 'Free quota accounting unavailable' ? 'failed' : 'stopped',
          ffmpeg_pid: null,
          last_error: reason === FREE_QUOTA_EXHAUSTED_REASON
          ? FREE_QUOTA_EXHAUSTED_MESSAGE
            : streamController.stopReason === 'Free quota accounting unavailable' ? 'Free quota accounting unavailable' : null,
          updated_at: new Date().toISOString(),
          last_stopped_at: new Date().toISOString(),
        }, true).catch(() => false);
        if (!released && !leaseLostError && !startupReconciliation) {
          console.warn('[Process Tracker] Ownership changed while stopping stream ' + streamId + '; not overwriting the current owner.');
          if (childStopped) return false;
        }

        // The API marks a requested stop as `stopping` until a worker confirms
        // it. Publish that confirmation even when the child-close callback
        // raced ahead, so the dashboard can safely re-enable sync/edit actions.
        if (!startupReconciliation) {
          await publishTelemetry({
            streamId,
            status: reason === 'Free quota accounting unavailable' ? 'failed' : 'stopped',
            health_status: reason === 'Free quota accounting unavailable' ? 'error' : 'warning',
            last_error: reason === FREE_QUOTA_EXHAUSTED_REASON
              ? FREE_QUOTA_EXHAUSTED_MESSAGE
              : reason === 'Free quota accounting unavailable' ? 'Free quota accounting unavailable' : undefined,
            timestamp: new Date().toISOString(),
          });
        }

        console.log("[Process Tracker] Stream " + streamId + " cleanly stopped ( " + reason + " ). Active: " + activeStreams.size + " / " + MAX_CONCURRENT_STREAMS);
        if (leaseLostError) reject(new Error('Distributed stream lock was lost; FFmpeg was stopped.'));
        else resolve(true);
      },
      cancelRestart: () => {
        if (reconnectTimeout) {
          clearTimeout(reconnectTimeout);
          reconnectTimeout = null;
        }
        isTerminated = true;
      },
    };

    async function finishAsManualStop() {
      streamController.isIntentionalStop = true;
      streamController.cancelRestart?.();
      await streamController.stop('Manual stop');
    }

    async function stopIfDatabaseRequested() {
      try {
        const { data: currentStream, error } = await supabase.from('streams')
          .select('status').eq('id', streamId).maybeSingle();
        if (error) return false;
        if (!['stopping', 'stopped', 'idle', 'failed'].includes(String(currentStream?.status || '').toLowerCase())) {
          return false;
        }
        await finishAsManualStop();
        return true;
      } catch {
        // A transient status lookup failure must not stop a valid stream.
        return false;
      }
    }

    abortSignal?.addEventListener('abort', handleAbort, { once: true });
    if (abortSignal?.aborted) handleAbort();

    const handleLeaseLoss = async (error) => {
      if (leaseLossHandled) return;
      leaseLossHandled = true;
      leaseLostError = error || new Error('Distributed stream lock was lost.');
      isTerminated = true;
      streamStartController.abort();
      if (freeQuota) {
        setFreeQuotaLive(false);
        try {
          await freeQuotaFlushPromise;
          await freeQuota.drain();
        } catch (quotaError) {
          console.error('[Free Quota] Usage flush after lease loss failed:', quotaError?.message || quotaError);
        }
      }
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
      streamController.isIntentionalStop = true;
      if (reconnectTimeout) clearTimeout(reconnectTimeout);
      const childStopped = await terminateAndReleaseCachedSource(currentChild);
      if (!childStopped && currentChild) {
        const child = currentChild;
        let finalized = false;
        const retainClaimHeartbeat = setInterval(() => {
          if (child.exitCode != null || child.signalCode != null) return;
          const now = new Date().toISOString();
          void updateOwnedStream({ last_heartbeat: now, updated_at: now }).catch(() => {});
        }, 5000);
        retainClaimHeartbeat.unref?.();
        const finalizeAfterChildExit = async () => {
          if (finalized) return;
          finalized = true;
          clearInterval(retainClaimHeartbeat);
          if (progressWatchdogTimer) { clearInterval(progressWatchdogTimer); progressWatchdogTimer = null; }
          if (freeQuota) {
            setFreeQuotaLive(false);
            try {
              await freeQuotaFlushPromise;
              await freeQuota.drain();
            } catch (quotaError) {
              console.error('[Free Quota] Usage flush after lease-loss child exit failed:', quotaError?.message || quotaError);
            }
          }
          activeStreams.delete(streamId);
          abortSignal?.removeEventListener('abort', handleAbort);
          try {
            await updateOwnedStream({
              status: 'stopped',
              ffmpeg_pid: null,
              last_error: 'Distributed stream lock was lost; FFmpeg was stopped to avoid split ownership.',
              updated_at: new Date().toISOString(),
            }, true);
          } catch {}
          await releaseCachedR2Source();
          reject(new Error('Distributed stream lock was lost; FFmpeg was stopped to avoid split ownership.'));
        };
        child.once('exit', () => { void finalizeAfterChildExit(); });
        child.once('close', () => { void finalizeAfterChildExit(); });
        if (child.exitCode != null || child.signalCode != null) void finalizeAfterChildExit();
        console.error('[Process Tracker] Distributed lease was lost, but FFmpeg exit is unconfirmed; retaining the database claim until the child exits.');
        return;
      }
      if (progressWatchdogTimer) { clearInterval(progressWatchdogTimer); progressWatchdogTimer = null; }
      activeStreams.delete(streamId);
      const safeError = 'Distributed stream lock was lost; FFmpeg was stopped to avoid split ownership.';
      try {
        await updateOwnedStream({
          status: 'ERROR',
          ffmpeg_pid: null,
          last_error: safeError,
          updated_at: new Date().toISOString(),
        }, true);
      } catch {}
      try {
        await releaseStreamLockAndReset(streamId, 'idle');
      } catch {}
      reject(new Error(safeError));
    };

    lease?.onLost(handleLeaseLoss);
    if (lease?.lost) {
      void handleLeaseLoss(new Error('Distributed stream lock was lost.'));
    }

    activeStreams.set(streamId, streamController);
    // Record the Redis lease token so shutdown/cleanup can release the lock
    // only if this process still owns it (fenced delete, no lock theft).
    streamController.leaseToken = lease?.token || null;

    // Spawns FFmpeg with Zero-Lag and Low-Latency configuration
    async function startFfmpegProcess() {
      if (await isStreamManuallyStopped(redisClient, streamId, job.data.manualStartRequestedAt)) {
        await finishAsManualStop();
        return;
      }
      if (await stopIfDatabaseRequested()) return;
      if (isTerminated || streamController.isIntentionalStop) {
        abortSignal?.removeEventListener('abort', handleAbort);
        if (leaseLostError) reject(new Error('Distributed stream lock was lost; FFmpeg was stopped.'));
        else resolve();
        return;
      }

      if (storageSourceToCache && !cachedR2SourceLease && !r2CacheAttempted) {
        r2CacheAttempted = true;
        const cacheDir = process.env.VIDEO_CACHE_DIR || path.join(os.tmpdir(), 'streempulse-video-cache');
        const expectedBytes = storageSourceToCache.expectedBytes;
        const maxFileBytes = Number(process.env.VIDEO_CACHE_MAX_FILE_BYTES) || 5_000_000_000;
        const minFreeBytes = Number(process.env.VIDEO_CACHE_MIN_FREE_BYTES) || 1024 * 1024 * 1024;
        try { await cleanupOrphanedVideoCacheFiles(cacheDir, { redis: redisClient }); } catch {}

        let cachePreparation;
        try {
          cachePreparation = await retryCachePreparation({
            attempts: 2,
            shouldAbort: () => streamStartController.signal.aborted || Boolean(lease?.lost),
            prepare: async () => {
              const signedUrl = await storageSourceToCache.provider.getSignedUrl(
                storageSourceToCache.objectKey,
                SIGNED_SOURCE_URL_TTL_MS / 1000,
              );
              if (!signedUrl) throw new Error('Storage URL unavailable.');
              let lastProgressAt = 0;
              let lastProgressBytes = 0;
              let lastProgressTime = Date.now();
              return acquireVideoCache({
                redis: redisClient,
                cacheDir,
                identity: {
                  provider: storageSourceToCache.provider.name,
                  bucket: storageSourceToCache.provider.bucket,
                  objectKey: storageSourceToCache.objectKey,
                  etag: storageSourceToCache.etag,
                  lastModified: storageSourceToCache.lastModified,
                  expectedBytes,
                },
                expectedBytes,
                maxFileBytes,
                minFreeBytes,
                signal: streamStartController.signal,
                verify: probeFfmpegVideoMetadata,
                onProgress: (receivedBytes, totalBytes) => {
                  const now = Date.now();
                  if (now - lastProgressAt < 1000) return;
                  const elapsedSeconds = Math.max((now - lastProgressTime) / 1000, 0.001);
                  const downloadMbps = ((receivedBytes - lastProgressBytes) * 8) / elapsedSeconds / 1_000_000;
                  lastProgressAt = now;
                  lastProgressBytes = receivedBytes;
                  lastProgressTime = now;
                  cacheTelemetry = {
                    cache_status: 'downloading',
                    cache_bytes_downloaded: receivedBytes,
                    cache_total_bytes: totalBytes || expectedBytes,
                    cache_progress_pct: totalBytes || expectedBytes
                      ? Math.min(100, (receivedBytes / (totalBytes || expectedBytes)) * 100)
                      : null,
                    input_download_mbps: +downloadMbps.toFixed(2),
                  };
                  void publishTelemetry({ streamId, ...cacheTelemetry, timestamp: new Date().toISOString() });
                },
                download: (destinationPath, { signal, onProgress }) => {
                  if (storageSourceToCache.provider.name === 'r2') {
                    logR2ObjectRequest({
                      operation: 'GetObject',
                      bucket: storageSourceToCache.provider.bucket,
                      key: storageSourceToCache.objectKey,
                    });
                  }
                  return downloadVideoToLocalFile(signedUrl, destinationPath, {
                    expectedBytes, maxBytes: maxFileBytes, signal, onProgress,
                  });
                },
              });
            },
          });
        } catch (error) {
          if (storageSourceToCache.provider.name !== 'r2' || !isR2ObjectNotFound(error)) throw error;
          const unrecoverable = await classifyR2SourceError(error);
          const missingMessage = r2ObjectMissingMessage();
          const recorded = await updateOwnedStream({
            status: 'failed',
            ffmpeg_pid: null,
            last_error: missingMessage,
            updated_at: new Date().toISOString(),
          }, true).catch(() => false);
          if (recorded) {
            await publishTelemetry({
              streamId,
              status: 'failed',
              health_status: 'error',
              last_error: missingMessage,
              timestamp: new Date().toISOString(),
            });
          }
          await releaseCachedR2Source();
          reject(unrecoverable);
          return;
        }
        const cachedVideo = cachePreparation.value;
        if (cachePreparation.cancelled) {
          await cachedVideo?.release();
          return;
        }

        if (cachedVideo) {
          cachedR2SourceLease = cachedVideo;
          inputSource = cachedVideo.path;
          const cacheStats = await getVideoCacheStats(cacheDir).catch(() => ({}));
          cacheTelemetry = {
            cache_status: cachedVideo.cacheHit ? 'hit' : 'ready',
            cache_progress_pct: 100,
            cache_bytes_downloaded: cachedVideo.sizeBytes,
            cache_total_bytes: cachedVideo.sizeBytes,
            input_download_mbps: cachedVideo.cacheHit ? 0 : cacheTelemetry.input_download_mbps,
            cache_disk_total_bytes: cacheStats.diskTotalBytes ?? null,
            cache_disk_available_bytes: cacheStats.diskAvailableBytes ?? null,
            cache_disk_used_bytes: cacheStats.diskTotalBytes != null && cacheStats.diskAvailableBytes != null
              ? cacheStats.diskTotalBytes - cacheStats.diskAvailableBytes
              : null,
            cache_used_bytes: cacheStats.cachedVideoBytes ?? null,
            cache_video_count: cacheStats.cachedVideoCount ?? null,
            cached_video_width: cachedVideo.mediaMetadata?.width ?? null,
            cached_video_height: cachedVideo.mediaMetadata?.height ?? null,
            cached_video_codec: cachedVideo.mediaMetadata?.codecName ?? null,
          };
          console.log('[Video Cache] ' + (cachedVideo.cacheHit ? 'hit' : 'created') + ' for stream ' + streamId);
        } else {
          r2CacheAttempted = false;
          await handleProcessCrash(new Error('The video could not be prepared in the local cache; refusing to stream without a verified local source.'), null, null);
          return;
        }
        void publishTelemetry({ streamId, ...cacheTelemetry, timestamp: new Date().toISOString() });
      }

      if (!storageSourceToCache && /^https?:\/\//i.test(inputSource) && !cachedR2SourceLease) {
        const cacheDir = process.env.VIDEO_CACHE_DIR || path.join(os.tmpdir(), 'streempuls-video-cache');
        const maxFileBytes = Number(process.env.VIDEO_CACHE_MAX_FILE_BYTES) || 5_000_000_000;
        const localPath = path.join(cacheDir, `${randomUUID()}.media`);
        let lastProgressAt = 0;
        try {
          await downloadVideoToLocalFile(inputSource, localPath, {
            maxBytes: maxFileBytes,
            signal: streamStartController.signal,
            onProgress: (receivedBytes, totalBytes) => {
              const now = Date.now();
              if (now - lastProgressAt < 1000 && !(totalBytes && receivedBytes >= totalBytes)) return;
              lastProgressAt = now;
              cacheTelemetry = {
                cache_status: 'downloading',
                cache_bytes_downloaded: receivedBytes,
                cache_total_bytes: totalBytes ?? null,
                cache_progress_pct: totalBytes ? Math.min(100, (receivedBytes / totalBytes) * 100) : null,
              };
              void publishTelemetry({ streamId, ...cacheTelemetry, timestamp: new Date().toISOString() });
            },
          });
          cachedR2SourceLease = {
            path: localPath,
            sizeBytes: (await fs.promises.stat(localPath)).size,
            cacheHit: false,
            release: () => fs.promises.rm(localPath, { force: true }),
          };
          inputSource = localPath;
          refreshSignedInputSource = null;
          signedUrlGeneratedAt = null;
          signedUrlTtlMs = null;
          cacheTelemetry = {
            cache_status: 'ready',
            cache_progress_pct: 100,
            cache_bytes_downloaded: cachedR2SourceLease.sizeBytes,
            cache_total_bytes: cachedR2SourceLease.sizeBytes,
          };
          console.log('[Video Cache] Remote source downloaded locally before FFmpeg startup for stream ' + streamId);
          void publishTelemetry({ streamId, ...cacheTelemetry, timestamp: new Date().toISOString() });
        } catch (error) {
          await fs.promises.rm(localPath, { force: true }).catch(() => {});
          await handleProcessCrash(error, null, null);
          return;
        }
      }

      if (streamStartController.signal.aborted || isTerminated || streamController.isIntentionalStop) {
        await releaseCachedR2Source();
        return;
      }

      if (await stopIfDatabaseRequested()) return;

      if (refreshSignedInputSource && signedUrlGeneratedAt && signedUrlTtlMs
        && !cachedR2SourceLease
        && Date.now() >= signedUrlGeneratedAt + signedUrlTtlMs - SIGNED_SOURCE_REFRESH_SKEW_MS) {
        try {
          const refreshedUrl = await refreshSignedInputSource();
          if (!refreshedUrl) throw new Error('Storage provider returned an empty signed source URL.');
          inputSource = refreshedUrl;
          signedUrlGeneratedAt = Date.now();
        } catch (error) {
          await handleProcessCrash(error, null, null);
          return;
        }
      }

      if (streamStartController.signal.aborted || isTerminated || streamController.isIntentionalStop) {
        await releaseCachedR2Source();
        return;
      }

      if (lease?.lost) {
        await handleLeaseLoss(new Error('Distributed stream lock was lost before FFmpeg startup.'));
        return;
      }

      if (/^https?:\/\//i.test(inputSource)) {
        await handleProcessCrash(new Error('FFmpeg startup blocked because the remote video was not cached locally.'), null, null);
        return;
      }

      try {
        const localInput = await fs.promises.stat(inputSource);
        if (!localInput.isFile() || localInput.size <= 0) {
          throw new Error('Local video input is missing or empty.');
        }
      } catch {
        await handleProcessCrash(new Error('The local video cache file is missing or empty; FFmpeg was not started.'), null, null);
        return;
      }

      const planCheck = await inspectVideoPlanLimits({
        probe: probeFfmpegVideoMetadata,
        source: inputSource,
        maxHeight,
        maxBitrateKbps,
      });
      if (!planCheck.allowed) {
        isTerminated = true;
        streamController.isIntentionalStop = true;
        activeStreams.delete(streamId);
        abortSignal?.removeEventListener('abort', handleAbort);
        try {
          const recorded = await updateOwnedStream({
            status: 'failed',
            ffmpeg_pid: null,
            last_error: planCheck.error,
            updated_at: new Date().toISOString(),
          }, true);
          if (!recorded) {
            await handleLeaseLoss(new Error('Distributed stream ownership was lost while recording plan video limits.'));
            return;
          }
        } catch {
          await handleLeaseLoss(new Error('Distributed stream ownership could not be verified while recording plan video limits.'));
          return;
        }

        const failureEvent = {
          streamId,
          status: 'failed',
          health_status: 'error',
          last_error: planCheck.error,
          timestamp: new Date().toISOString(),
        };
        try {
          await redisClient.publish(`stream:telemetry:${streamId}`, JSON.stringify(failureEvent));
          await redisClient.publish('stream-telemetry-events', JSON.stringify(failureEvent));
        } catch {}
        await releaseCachedR2Source();
        reject(new UnrecoverableError(planCheck.error));
        return;
      }

      console.log("[FFmpeg Spawn] Starting 24/7 stream: " + streamId + " (Attempt " + (reconnectAttempts + 1) + "/" + (MAX_RESTART_RETRIES + 1) + ")");

      // Read the fully downloaded local file at realtime speed without
      // re-encoding its cached video or audio streams.
      const ffmpegArgs = [
        // Keep FFmpeg silent except for the bounded machine-readable progress
        // stream below. This avoids terminal-rendering and stderr log work.
        '-nostats',
        '-loglevel', 'quiet',
        '-re',
        '-stream_loop', '-1',
        '-fflags', 'nobuffer',
      ];

      ffmpegArgs.push(
        '-i', inputSource,
        '-progress', 'pipe:1',
      );

      if (streamStartController.signal.aborted || isTerminated || streamController.isIntentionalStop) {
        await releaseCachedR2Source();
        return;
      }

      ffmpegArgs.push(...(isFreePlan
        ? buildStrictLiveVideoEncodingArgs({ subscriptionTier: 'free' })
        : ['-c:v', 'copy']),
        '-c:a', 'copy',
        '-flags', 'low_delay',
      );

      const attemptDestinations = selectStreamDestinationsForAttempt(destinationPlan, {
        useYoutubeBackup: youtubeBackupActive,
      });
      if (attemptDestinations.length === 1) {
        ffmpegArgs.push(
          '-flvflags', 'no_duration_filesize',
          '-f', 'flv',
          attemptDestinations[0]
        );
      } else {
        // While a YouTube backup is configured, abort on primary failure so
        // reconnect logic can switch endpoints. Secondary tee outputs still
        // use onfail=ignore and therefore do not interrupt one another.
        const teeOutputString = attemptDestinations
          .map((url, index) => `[f=flv:onfail=${index === 0 && destinationPlan.backup ? 'abort' : 'ignore'}]${url}`)
          .join('|');

        ffmpegArgs.push(
          '-flags', '+global_header',
          '-f', 'tee',
          teeOutputString
        );
      }

      const currentProcessSequence = ++ffmpegStartSequence;
      telemetryUpdateCount = 0;
      telemetrySequence = 0;
      console.log('[FFmpeg Mode] copy');
      const attemptStartedAt = Date.now();
      let childErrorHandled = false;
      let processCloseHandled = false;
      let childSpawnError = '';
      let progressBuffer = '';
      let progressRecord = [];
      let processCpuSample = null;
      let previousOutputTime = null;
      let previousProgressFrame = null;
      let lastOutputAdvanceAt = attemptStartedAt;
      let lastProgressMetricsWriteAt = 0;
      let previousDroppedFrames = 0;
      let stallRecoveryStarted = false;
      // stdout contains only structured -progress records needed for health
      // telemetry. stderr is intentionally ignored because -loglevel quiet
      // suppresses FFmpeg diagnostics, avoiding a hot log-processing path.
      currentChild = spawn('ffmpeg', ffmpegArgs, { stdio: ['ignore', 'pipe', 'ignore'] });
      const pid = currentChild.pid;

      currentChild.once('error', (err) => {
        if (childErrorHandled) return;
        childErrorHandled = true;
        const safeError = sanitizeChildProcessError(err, { secrets: sensitiveValues });
        childSpawnError = safeError;
        console.error('[FFmpeg Child Error] Stream ' + streamId + ': ' + safeError);
      });

      if (!pid) {
        console.error('[FFmpeg Spawn] Stream ' + streamId + ' did not return a child PID.');
      }

      console.log("[FFmpeg Spawn] Stream " + streamId + " active with PID " + pid + " (Attempts used: " + reconnectAttempts + "/" + MAX_RESTART_RETRIES + ")");

      // Account for the hard Free limit from the moment the FFmpeg process is
      // spawned, rather than depending solely on live telemetry arriving. This
      // ensures an exhausted usage ledger is enforced even if status/telemetry
      // confirmation is delayed or interrupted.
      setFreeQuotaLive(true);

      // FFmpeg process spawned — but we do NOT mark 'live' yet.
      // Status becomes 'live' only after the first telemetry (bitrate/fps) confirms
      // that FFmpeg is actively sending data to the RTMP destination.
      try {
        const stillOwned = await updateOwnedStream({
          status: 'starting',
          ffmpeg_pid: pid,
          last_started_at: new Date().toISOString(),
          last_heartbeat: new Date().toISOString(),
          last_error: null,
          reconnect_attempts: reconnectAttempts,
          updated_at: new Date().toISOString(),
        });
        if (!stillOwned) {
          await handleLeaseLoss(new Error('Distributed stream ownership was lost before FFmpeg startup completed.'));
          return;
        }
      } catch {
        await handleLeaseLoss(new Error('Distributed stream ownership could not be verified before FFmpeg startup completed.'));
        return;
      }

      const progressWatchdogThresholdMs = Number(process.env.FFMPEG_PROGRESS_STALL_MS) || 30_000;
      progressWatchdogTimer = setInterval(() => {
        if (stallRecoveryStarted || isTerminated || streamController.isIntentionalStop) return;
        if (Date.now() - lastOutputAdvanceAt < progressWatchdogThresholdMs) return;
        stallRecoveryStarted = true;
        console.warn('[FFmpeg Watchdog] No advancing output progress for stream ' + streamId + '; restarting FFmpeg.');
        void terminateFfmpegChild(currentChild, 5000);
      }, 5000);
      progressWatchdogTimer.unref?.();

      let rtmpConfirmed = false;
      const processStartedAt = Date.now();
      const handleProgressRecord = async (record) => {
        if (currentProcessSequence !== ffmpegStartSequence || !record.trim()) return;
        const progress = parseFfmpegProgressRecord(record);
        const now = Date.now();
        const outputTimeAdvanced = progress.outputTimeSeconds !== null
          && (previousOutputTime === null || Math.abs(progress.outputTimeSeconds - previousOutputTime) > 0.001);
        const frameAdvanced = progress.frame !== null
          && (previousProgressFrame === null || progress.frame > previousProgressFrame);
        if (outputTimeAdvanced || frameAdvanced) {
          if (progress.outputTimeSeconds !== null) previousOutputTime = progress.outputTimeSeconds;
          if (progress.frame !== null) previousProgressFrame = progress.frame;
          lastOutputAdvanceAt = now;
          // Begin charging as soon as FFmpeg demonstrates forward output. The
          // separate three-record threshold below remains the stream's status
          // confirmation rule, but must not defer quota accounting.
          if (!rtmpConfirmed) setFreeQuotaLive(true);
          if (!rtmpConfirmed) telemetryUpdateCount++;
        }

        const cpuSample = await sampleProcessCpuPercent(pid, processCpuSample);
        processCpuSample = cpuSample.sample;
        const ffmpegMemoryMb = await readProcessMemoryMb(pid);
        const uptimeSeconds = Math.max(0, Math.floor((now - processStartedAt) / 1000));
        const droppedDelta = progress.droppedFrames === null
          ? null
          : Math.max(0, progress.droppedFrames - previousDroppedFrames);
        if (progress.droppedFrames !== null) previousDroppedFrames = progress.droppedFrames;
        const telemetryPayload = {
          streamId,
          status: rtmpConfirmed ? 'live' : 'starting',
          ...(progress.bitrateKbps !== null ? { bitrate_kbps: progress.bitrateKbps } : {}),
          ...(progress.fps !== null ? { fps: progress.fps } : {}),
          ...(progress.droppedFrames !== null ? { dropped_frames: progress.droppedFrames } : {}),
          ...(cpuSample.cpuPercent !== null ? { cpu_usage_pct: +cpuSample.cpuPercent.toFixed(2) } : {}),
          ...(ffmpegMemoryMb !== null ? { mem_usage_mb: ffmpegMemoryMb } : {}),
          speed: progress.speed === null ? null : `${progress.speed.toFixed(2)}x`,
          output_time_seconds: progress.outputTimeSeconds,
          playback_delay_seconds: progress.outputTimeSeconds === null
            ? null
            : +(uptimeSeconds - progress.outputTimeSeconds).toFixed(2),
          health_status: droppedDelta > 0 ? 'warning' : 'good',
          video_mode: 'copy',
          transcode_reason: null,
          uptime_seconds: uptimeSeconds,
          destinations_count: activeDestinations.length,
          reconnect_attempts: reconnectAttempts,
          ...cacheTelemetry,
          ffmpegStartSequence: currentProcessSequence,
          sequence: ++telemetrySequence,
          timestamp: new Date(now).toISOString(),
        };

        if (!rtmpConfirmed && telemetryUpdateCount >= 3) {
          const stillOwned = await updateOwnedStream({
            status: 'live',
            ffmpeg_pid: pid,
            last_heartbeat: new Date(now).toISOString(),
            ...(progress.bitrateKbps !== null ? { current_bitrate_kbps: Math.round(progress.bitrateKbps) } : {}),
            ...(progress.fps !== null ? { fps: progress.fps } : {}),
            updated_at: new Date(now).toISOString(),
          });
          if (!stillOwned) {
            await handleLeaseLoss(new Error('Distributed stream ownership was lost while marking FFmpeg live.'));
            return;
          }
          rtmpConfirmed = true;
          telemetryPayload.status = 'live';
          setFreeQuotaLive(true);
        }

        await publishTelemetry(telemetryPayload);
        if (now - lastProgressMetricsWriteAt >= 2000) {
          lastProgressMetricsWriteAt = now;
          const updates = {
            last_heartbeat: new Date(now).toISOString(),
            updated_at: new Date(now).toISOString(),
            ...(progress.bitrateKbps !== null ? { current_bitrate_kbps: Math.round(progress.bitrateKbps) } : {}),
            ...(progress.fps !== null ? { fps: progress.fps } : {}),
            ...(cpuSample.cpuPercent !== null ? { cpu_usage_pct: +cpuSample.cpuPercent.toFixed(2) } : {}),
          };
          const stillOwned = await updateOwnedStream(updates);
          if (!stillOwned) await handleLeaseLoss(new Error('Distributed stream ownership was lost during telemetry update.'));
        }
      };

      currentChild.stdout?.on('data', (chunk) => {
        progressBuffer += chunk.toString();
        if (progressBuffer.length > 64 * 1024) progressBuffer = progressBuffer.slice(-16 * 1024);
        const lines = progressBuffer.split(/\r?\n/);
        progressBuffer = lines.pop() || '';
        for (const line of lines) {
          progressRecord.push(line);
          if (line.startsWith('progress=')) {
            const record = progressRecord.join('\n');
            progressRecord = [];
            void handleProgressRecord(record).catch(() => {});
          }
        }
      });

      // Independent heartbeat: keep last_heartbeat fresh in Supabase even when
      // FFmpeg stderr is silent, so a stale owner cannot steal the stream.
      const HEARTBEAT_INTERVAL_MS = 5000;
      const refreshHeartbeat = async () => {
        if ((isTerminated || streamController.isIntentionalStop)
          && (!currentChild || currentChild.exitCode != null || currentChild.signalCode != null)) return;
        try {
          if (await isStreamManuallyStopped(redisClient, streamId, job.data.manualStartRequestedAt)) {
            await finishAsManualStop();
            return;
          }
          const { data: currentStream, error: statusReadError } = await supabase
            .from('streams')
            .select('status,ffmpeg_pid,worker_node_id,updated_at')
            .eq('id', streamId)
            .maybeSingle();
          if (statusReadError) throw statusReadError;
          if (['stopping', 'stopped', 'idle', 'failed'].includes(String(currentStream?.status || '').toLowerCase())) {
            streamController.isIntentionalStop = true;
            streamController.stopReason = String(currentStream.status).toLowerCase() === 'stopping'
              ? 'Stop requested in database'
              : 'Stream marked stopped in database';
            streamController.cancelRestart?.();
            if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
            await streamController.stop(streamController.stopReason);
            const now = new Date().toISOString();
            await supabase.from('streams').update({
              ffmpeg_pid: null,
              worker_node_id: null,
              last_heartbeat: null,
              updated_at: now,
              last_stopped_at: now,
            }).eq('id', streamId).eq('status', currentStream.status)
              .eq('ffmpeg_pid', currentStream.ffmpeg_pid)
              .eq('worker_node_id', ownershipToken)
              .eq('updated_at', currentStream.updated_at);
            return;
          }
          const stillOwned = await updateOwnedStream({
            last_heartbeat: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          });
          if (!stillOwned) {
            await handleLeaseLoss(new Error('Distributed stream ownership was lost during heartbeat.'));
          }
        } catch {
          // Transient DB error: do NOT kill the stream. The Redis lease is still
          // held; retry on the next tick. Repeated failures will surface via
          // Redis lease renewal rather than an immediate FFmpeg stop.
        }
      };
      refreshHeartbeat();
      heartbeatTimer = setInterval(refreshHeartbeat, HEARTBEAT_INTERVAL_MS);

      currentChild.once('close', async (code, signal) => {
        if (processCloseHandled) return;
        processCloseHandled = true;
        if (leaseLostError) return;
        if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
        if (progressWatchdogTimer) { clearInterval(progressWatchdogTimer); progressWatchdogTimer = null; }
        if (freeQuota) {
            if (streamController.stopReason === FREE_QUOTA_EXHAUSTED_REASON) {
            if (freeQuotaTimer) clearInterval(freeQuotaTimer);
            freeQuotaTimer = null;
            freeQuotaLastTickAt = null;
          } else {
            setFreeQuotaLive(false);
          }
          try {
            await freeQuotaFlushPromise;
            await freeQuota.drain();
          } catch (error) {
            console.error('[Free Quota] Usage flush at FFmpeg close failed:', error?.message || error);
            streamController.stopReason = 'Free quota accounting unavailable';
            void streamController.stop('Free quota accounting unavailable');
          }
        }

        console.log(`[FFmpeg Close] Stream ${streamId} exited (code=${code ?? 'N/A'}, signal=${signal ?? 'NONE'})`);

        if (streamController.isIntentionalStop || isTerminated) {
          await finalizeFreeQuotaStop({
            streamId,
            reason: streamController.stopReason,
            updateOwnedStream,
            publishTelemetry,
          });
          try {
            await updateOwnedStream({
              status: streamController.stopReason === 'Free quota accounting unavailable' ? 'failed' : 'stopped',
              ffmpeg_pid: null,
              last_error: streamController.stopReason === FREE_QUOTA_EXHAUSTED_REASON
                ? FREE_QUOTA_EXHAUSTED_MESSAGE
                : streamController.stopReason === 'Free quota accounting unavailable' ? 'Free quota accounting unavailable' : null,
              updated_at: new Date().toISOString(),
            }, true);
          } catch {}
          await publishTelemetry({
            streamId,
            status: streamController.stopReason === 'Free quota accounting unavailable' ? 'failed' : 'stopped',
            health_status: streamController.stopReason === 'Free quota accounting unavailable' ? 'error' : 'warning',
            timestamp: new Date().toISOString(),
          });
          await releaseCachedR2Source();
          console.log(`[FFmpeg Exit] Stream ${streamId} idle (intentionally stopped/terminated)`);
          resolve();
        } else {
          // A non-intentional process exit is not a healthy live stream, even if
          // FFmpeg returns code 0 (e.g. the source ended before the loop resumed).
          const exitDetails = `FFmpeg exited with code=${code ?? 'N/A'}, signal=${signal ?? 'NONE'}${childSpawnError ? `; spawn error: ${childSpawnError}` : ''}`;
          await handleProcessCrash(new Error(exitDetails), code, signal, true);
        }
      });
    }

    // ------------------------------------------------------------------------
    // Autonomous Auto-Recovery & Restart Handler
    // - Up to 5 reconnect attempts (MAX_RESTART_RETRIES=5)
    // - 3-second exponential backoff delay (3s, 6s, 12s, 24s, 48s)
    // - Permanent failure after 5 attempts -> status: 'ERROR', detailed failure log
    // ------------------------------------------------------------------------
    async function handleProcessCrash(error, code, signal, ffmpegExited = false) {
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
      if (progressWatchdogTimer) { clearInterval(progressWatchdogTimer); progressWatchdogTimer = null; }
      if (await isStreamManuallyStopped(redisClient, streamId, job.data.manualStartRequestedAt)) {
        await finishAsManualStop();
        return;
      }
      if (isTerminated || streamController.isIntentionalStop) {
        activeStreams.delete(streamId);
        abortSignal?.removeEventListener('abort', handleAbort);
        await releaseCachedR2Source();
        resolve();
        return;
      }

      if (error?.name === 'UnrecoverableError' || isR2ObjectNotFound(error)) {
        isTerminated = true;
        activeStreams.delete(streamId);
        abortSignal?.removeEventListener('abort', handleAbort);
        const message = error?.name === 'UnrecoverableError'
          ? error.message
          : 'Source video is missing from R2. Re-upload the video, then edit the stream to select the new upload.';
        if (isR2ObjectNotFound(error)) {
          await recordMissingR2Source({
            streamId,
            persist: (id, updates, release) => updateStreamWhenOwned(supabase, {
              streamId: id, token: ownershipToken, updates, release,
            }),
          });
        } else {
          await updateOwnedStream({
            status: 'stopped', ffmpeg_pid: null, last_error: message, updated_at: new Date().toISOString(),
          }, true).catch(() => false);
          await publishTelemetry({ streamId, status: 'stopped', health_status: 'warning', last_error: message, timestamp: new Date().toISOString() });
        }
        await releaseCachedR2Source();
        reject(error);
        return;
      }
      if (await isStreamManuallyStopped(redisClient, streamId, job.data.manualStartRequestedAt)) {
        await finishAsManualStop();
        return;
      }
      if (isFreePlan) {
        const timestamp = new Date().toISOString();
        const quotaStop = streamController.isFreeQuotaStop;
        const { data: currentRow, error: rowError } = await supabase.from('streams').select('status').eq('id', streamId).maybeSingle();
        if (rowError) throw rowError;
        const manualStop = await isStreamManuallyStopped(redisClient, streamId, job.data.manualStartRequestedAt)
          || String(currentRow?.status || '').toLowerCase() === 'stopping';
        if (manualStop) await markStreamManuallyStopped(redisClient, streamId);
        const stopMessage = manualStop ? 'Free stream was manually stopped.' : quotaStop
          ? FREE_QUOTA_EXHAUSTED_MESSAGE
          : 'Free stream process exited unexpectedly; attempting quota-checked recovery.';
        const latestQuota = manualStop || quotaStop ? null : await inspectFreeQuotaAtWorkerEntry({
          userId: job.data.userId, loadProfile: (userId) => loadFreeQuotaProfile(supabase, userId), markExhausted: async () => {},
        });
        if (manualStop || quotaStop || !latestQuota?.free || latestQuota.exhausted) {
        isTerminated = true;
        activeStreams.delete(streamId);
        abortSignal?.removeEventListener('abort', handleAbort);
        await releaseCachedR2Source();
        await updateOwnedStream({
          status: manualStop || quotaStop || latestQuota?.exhausted ? 'stopped' : 'failed', ffmpeg_pid: null,
          last_error: stopMessage, updated_at: timestamp,
          ...(manualStop || quotaStop || latestQuota?.exhausted ? { last_stopped_at: timestamp } : {}),
        }, true).catch(() => false);
        reject(error); return;
        }
        if (reconnectAttempts < MAX_RESTART_RETRIES) {
          reconnectAttempts++;
          const backoffDelay = Math.min(BASE_RECONNECT_DELAY_MS * Math.pow(2, reconnectAttempts - 1), 60000);
          const stillOwned = await updateOwnedStream({ status: 'reconnecting', reconnect_attempts: reconnectAttempts, last_error: stopMessage, updated_at: timestamp, last_heartbeat: timestamp });
          if (!stillOwned) { await handleLeaseLoss(new Error('Free stream ownership lost during recovery.')); return; }
          reconnectTimeout = scheduleRestartAfterExit({ child: currentChild, delayMs: backoffDelay,
            shouldRestart: () => !isTerminated && !streamController.isIntentionalStop,
            restart: async () => {
              if (await isStreamManuallyStopped(redisClient, streamId, job.data.manualStartRequestedAt)) { await finishAsManualStop(); return; }
              const retryQuota = await inspectFreeQuotaAtWorkerEntry({ userId: job.data.userId, loadProfile: (userId) => loadFreeQuotaProfile(supabase, userId), markExhausted: async () => {} });
              if (!retryQuota.free || retryQuota.exhausted || retryQuota.trialExpired) { streamController.isIntentionalStop = true; await streamController.stop(retryQuota.trialExpired ? FREE_TRIAL_EXPIRED_REASON : 'Free quota exhausted before retry'); return; }
              await startFfmpegProcess();
            },
          });
          return;
        }
        isTerminated = true;
        activeStreams.delete(streamId);
        abortSignal?.removeEventListener('abort', handleAbort);
        await releaseCachedR2Source();
        await updateOwnedStream({ status: 'failed', ffmpeg_pid: null, last_error: stopMessage, updated_at: timestamp }, true).catch(() => false);
        reject(error); return;
      }
      if (reconnectAttempts < MAX_RESTART_RETRIES) {
        reconnectAttempts++;

        if (ffmpegExited && !youtubeBackupActive && destinationPlan.backup) {
          youtubeBackupActive = true;
          console.warn(`[YouTube Failover] Stream ${streamId} will reconnect to the configured backup RTMP endpoint.`);
        }

        // Exponential backoff: 3s * 2^(attempt - 1)
        const backoffDelay = Math.min(BASE_RECONNECT_DELAY_MS * Math.pow(2, reconnectAttempts - 1), 60000);
        const failureDetail = error?.message
          ? sanitizeFfmpegDiagnostic(error.message, { secrets: sensitiveValues, maxLength: 900 })
          : '';
        const retryMsg = sanitizeFfmpegDiagnostic(
          `FFmpeg stream process ended (code: ${code ?? 'N/A'}, signal: ${signal ?? 'NONE'}).${failureDetail ? ` Details: ${failureDetail}` : ''} Autonomous auto-recovery attempt ${reconnectAttempts}/${MAX_RESTART_RETRIES} in ${(backoffDelay / 1000).toFixed(1)}s.`,
          { secrets: sensitiveValues, maxLength: 1800 },
        );
        console.warn(`[Auto-Recovery] Stream ${streamId}: ${retryMsg}`);

        try {
          const stillOwned = await updateOwnedStream({
            status: 'reconnecting',
            reconnect_attempts: reconnectAttempts,
            last_error: retryMsg,
            last_heartbeat: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          });
          if (!stillOwned) {
            await handleLeaseLoss(new Error('Distributed stream ownership was lost during FFmpeg recovery.'));
            return;
          }

          try {
            await redisClient.publish(`stream:telemetry:${streamId}`, JSON.stringify({
              streamId,
              health_status: 'reconnecting',
              status: 'idle',
              reconnectAttempts,
              maxRetries: MAX_RESTART_RETRIES,
              backoffDelaySeconds: backoffDelay / 1000,
              last_error: retryMsg,
              timestamp: new Date().toISOString(),
            }));
            await redisClient.publish('stream-telemetry-events', JSON.stringify({
              streamId,
              status: 'reconnecting',
              health_status: 'reconnecting',
              last_error: retryMsg,
              timestamp: new Date().toISOString(),
            }));
          } catch (e) {}
        } catch {
          await handleLeaseLoss(new Error('Distributed stream ownership could not be verified during FFmpeg recovery.'));
          return;
        }

        reconnectTimeout = scheduleRestartAfterExit({
          child: currentChild,
          delayMs: backoffDelay,
          shouldRestart: () => !isTerminated && !streamController.isIntentionalStop,
          restart: async () => {
            if (await isStreamManuallyStopped(redisClient, streamId, job.data.manualStartRequestedAt)) { await finishAsManualStop(); return; }
            await startFfmpegProcess();
          },
        });
      } else {
        // Permanent failure: All 5 restart retries exhausted
        isTerminated = true;
        activeStreams.delete(streamId);
        abortSignal?.removeEventListener('abort', handleAbort);

        // Cleanly terminate any orphaned child process to free all system resources
        if (currentChild && !currentChild.killed) {
          try {
            currentChild.kill('SIGKILL');
          } catch (e) {}
        }

        const failureDetail = error?.message
          ? sanitizeFfmpegDiagnostic(error.message, { secrets: sensitiveValues, maxLength: 900 })
          : '';
        const permanentFailureLog = sanitizeFfmpegDiagnostic(
          `CRITICAL FAILURE: FFmpeg stream failed after ${MAX_RESTART_RETRIES} reconnect attempts. Last exit code: ${code ?? 'N/A'}, signal: ${signal ?? 'NONE'}.${failureDetail ? ` Details: ${failureDetail}` : ''}`,
          { secrets: sensitiveValues, maxLength: 1800 },
        );
        console.error(`[Permanent Failure] Stream ${streamId}: ${permanentFailureLog}`);

        try {
          const released = await updateOwnedStream({
            status: 'failed',
            ffmpeg_pid: null,
            reconnect_attempts: reconnectAttempts,
            last_error: permanentFailureLog,
            updated_at: new Date().toISOString(),
          }, true);
          if (!released) {
            await handleLeaseLoss(new Error('Distributed stream ownership was lost while recording FFmpeg failure.'));
            return;
          }

          await supabase
            .from('stream_telemetry_logs')
            .insert({
              stream_id: streamId,
              health_status: 'error',
              bitrate_kbps: 0,
              fps: 0,
              dropped_frames: 0,
              cpu_pct: 0,
              mem_mb: 0,
            });

          try {
            await redisClient.publish(`stream:telemetry:${streamId}`, JSON.stringify({
              streamId,
              status: 'failed',
              health_status: 'error',
              reconnectAttempts,
              maxRetries: MAX_RESTART_RETRIES,
              last_error: permanentFailureLog,
              timestamp: new Date().toISOString(),
            }));
            await redisClient.publish('stream-telemetry-events', JSON.stringify({
              streamId,
              status: 'failed',
              health_status: 'error',
              last_error: permanentFailureLog,
              timestamp: new Date().toISOString(),
            }));
          } catch (e) {}
        } catch {
          await handleLeaseLoss(new Error('Distributed stream ownership could not be verified while recording FFmpeg failure.'));
          return;
        }

        await releaseCachedR2Source();
        reject(new Error(permanentFailureLog));
      }
    }

    startFfmpegProcess();
  });
}

// ----------------------------------------------------------------------------
// 3. Dynamic Concurrency Loader (Enforced Maximum of 10)
// ----------------------------------------------------------------------------
async function loadDynamicConcurrency() {
  let timeout;
  try {
    return await Promise.race([
      (async () => {
        const cached = await redisClient.get('system_settings:primary_cluster');
        if (cached) {
          const parsed = JSON.parse(cached);
          const requested = Number(parsed.worker_concurrency);
          if (Number.isInteger(requested) && requested > 0) {
            return Math.min(requested, MAX_CONCURRENT_STREAMS);
          }
        }

        const { data, error } = await supabase
          .from('system_settings')
          .select('worker_concurrency')
          .eq('id', 'primary_cluster')
          .single();

        const requested = Number(data?.worker_concurrency);
        if (!error && Number.isInteger(requested) && requested > 0) {
          return Math.min(requested, MAX_CONCURRENT_STREAMS);
        }
        return DEFAULT_CONCURRENCY;
      })(),
      new Promise((resolve) => {
        timeout = setTimeout(() => {
          console.warn(`[Dynamic Scaler] Configuration lookup timed out; starting with default concurrency (${DEFAULT_CONCURRENCY}).`);
          resolve(DEFAULT_CONCURRENCY);
        }, Math.max(1000, Number(process.env.WORKER_CONFIG_TIMEOUT_MS) || 5000));
        timeout.unref?.();
      }),
    ]);
  } catch (err) {
    console.warn(`[Dynamic Scaler] Using default concurrency (${DEFAULT_CONCURRENCY}):`, err.message);
    return DEFAULT_CONCURRENCY;
  } finally {
    clearTimeout(timeout);
  }
}

// ----------------------------------------------------------------------------
// 4. BullMQ Worker Instance
// ----------------------------------------------------------------------------
currentConcurrency = await loadDynamicConcurrency();

await reconcileFreeStreamRows({ database: supabase, queue: streamQueue, redis: redisClient, activeStreams, pendingStreamStarts, workerBootedAtMs: WORKER_BOOTED_AT_MS });

export const streamWorker = new Worker(
  QUEUE_NAME,
  async (job) => {
    if (job.name === 'start-stream') {
      const streamId = job.data?.streamId;
      if (typeof streamId !== 'string' || !streamId) throw new Error('Stream start job is missing its stream ID.');
      if (!job.data?.userId) throw new Error('Stream start job is missing its owner ID.');
      if (await isStreamManuallyStopped(redisClient, streamId, job.data.manualStartRequestedAt)) {
        await discardFreeStreamStartJobs(streamQueue, streamId);
        return;
      }
      try {
        const result = await runWithStreamLease({
          redis: redisClient,
          streamId,
          workerId: WORKER_NODE_ID,
          run: async (lease) => {
            const abortController = new AbortController();
            const pendingStart = { abortController, jobId: job.id };
            pendingStreamStarts.set(streamId, pendingStart);
            try {
              return await launchFfmpegStream(job, lease, abortController.signal);
            } finally {
              if (pendingStreamStarts.get(streamId) === pendingStart) pendingStreamStarts.delete(streamId);
            }
          }
        });
        if (!result.acquired) {
          console.log(`[Distributed Stream Lock] Stream ${streamId} is owned by another worker; duplicate job will not spawn FFmpeg.`);
        }
      } catch (error) {
        const quotaMessage = FREE_QUOTA_EXHAUSTED_MESSAGE.replace(/^The /, 'Your ');
        const streamController = activeStreams.get(streamId);
        const quotaAccountingFailed = streamController?.stopReason === 'Free quota accounting unavailable';
        if ((error?.name === 'UnrecoverableError' && error.message === quotaMessage) || quotaAccountingFailed) {
          const { data: current, error: readError } = await supabase.from('streams').select('user_id').eq('id', streamId).maybeSingle();
          if (readError) console.error(`[Free Quota] Could not read stream owner for ${streamId}:`, readError.message);
          const userId = current?.user_id || job.data?.userId;
          if (userId) {
            const { error: persistError } = await supabase.from('streams').update({
              status: quotaAccountingFailed ? 'failed' : 'stopped', ffmpeg_pid: null, last_error: quotaAccountingFailed ? 'Free quota accounting unavailable' : quotaMessage, updated_at: new Date().toISOString(),
            }).eq('id', streamId).eq('user_id', userId);
            if (persistError) console.error(`[Free Quota] Could not persist exhausted stream ${streamId}:`, persistError.message);
          }
          const payload = JSON.stringify({ streamId, status: quotaAccountingFailed ? 'failed' : 'stopped', health_status: quotaAccountingFailed ? 'error' : 'warning', last_error: quotaAccountingFailed ? 'Free quota accounting unavailable' : quotaMessage, timestamp: new Date().toISOString() });
          await redisClient.publish(`stream:telemetry:${streamId}`, payload).catch(() => {});
          await redisClient.publish('stream-telemetry-events', payload).catch(() => {});
        }
        throw error;
      }
    }
  },
  {
    connection: redisConfig,
    concurrency: currentConcurrency,
    stalledInterval: 15_000,
    maxStalledCount: 3,
    limiter: {
      max: MAX_CONCURRENT_STREAMS * 2,
      duration: 1000,
    },
  }
);

const STOP_STALE_AFTER_MS = 10_000;
const STOP_HARD_LIMIT_MS = 30_000;
const stopWatchdogTimer = setInterval(async () => {
  try {
    await reconcileFreeStreamRows({
      database: supabase,
      queue: streamQueue,
      redis: redisClient,
      activeStreams,
      pendingStreamStarts,
      stopLocalStream: (controller, row) => stopStreamProcess(row.id, 'Free stream startup recovery'),
    });
    const hardLimitCutoff = new Date(Date.now() - STOP_HARD_LIMIT_MS).toISOString();
    const { data: timedOutStops, error: timeoutError } = await supabase.from('streams')
      .select('id')
      .eq('status', 'stopping')
      .lte('updated_at', hardLimitCutoff);
    if (timeoutError) throw timeoutError;
    await Promise.all((timedOutStops || []).map(async ({ id }) => {
      const localChild = activeStreams.get(id)?.child;
      if (localChild && localChild.exitCode == null && localChild.signalCode == null) {
        try {
          localChild.kill('SIGKILL');
        } catch (killError) {
          console.error(`[Stop Watchdog] SIGKILL failed for timed-out stream ${id}:`, killError?.message || killError);
        }
      }
      const now = new Date().toISOString();
      const { error: finalizeError } = await supabase.from('streams').update({
        status: 'stopped',
        ffmpeg_pid: null,
        worker_node_id: null,
        last_heartbeat: null,
        updated_at: now,
        last_stopped_at: now,
      }).eq('id', id).eq('status', 'stopping');
      if (finalizeError) {
        console.error(`[Stop Watchdog] Could not force-finalize timed-out stream ${id}:`, finalizeError.message || finalizeError);
      }
    }));

    const cutoff = new Date(Date.now() - STOP_STALE_AFTER_MS).toISOString();
    const { data: staleStops, error } = await supabase.from('streams')
      .select('id')
      .eq('status', 'stopping')
      .lt('updated_at', cutoff);
    if (error) throw error;
    await Promise.all((staleStops || []).map(({ id }) => reconcileStoppedStream(id, 'Stale stop watchdog', cutoff)));
  } catch (error) {
    console.error('[Stop Watchdog] Failed to reconcile stale stops:', error?.message || error);
  }
}, 15_000);
stopWatchdogTimer.unref?.();

await reconcileWorkerStartupState({
  database: supabase,
  redis: redisClient,
  activeStreams,
  stopLocalStream: async (controller, row) => {
    if (activeStreams.get(row.id) !== controller || controller.leaseToken !== row.worker_node_id) return false;
    const observedChild = controller.child;
    if (!observedChild || !Number.isInteger(observedChild.pid)
      || observedChild.exitCode != null || observedChild.signalCode != null) return false;
    const stopped = await controller.stop('Boot reconciliation', { startupReconciliation: true });
    return stopped
      && activeStreams.get(row.id) !== controller
      && (observedChild.exitCode != null || observedChild.signalCode != null);
  },
  staleAfterMs: STOP_STALE_AFTER_MS,
  onStaleStopping: undefined,
});

console.log('[BullMQ Worker] Listening on "' + QUEUE_NAME + '" with active concurrency: ' + currentConcurrency + ' (Max Cap: ' + MAX_CONCURRENT_STREAMS + ')');

streamWorker.on('completed', (job) => {
  console.log('[BullMQ Job] Job ' + job.id + ' completed. Active: ' + activeStreams.size + '/' + MAX_CONCURRENT_STREAMS);
});

streamWorker.on('failed', (job, err) => {
  if (job?.name === 'start-stream' && job.data?.streamId) {
    const streamId = job.data.streamId;
    void (async () => {
      try {
        const profile = await loadFreeQuotaProfile(supabase, job.data.userId);
        if (!isFreeTierProfile(profile)) return;
        await markStreamManuallyStopped(redisClient, job.data.streamId);
        await discardFreeStreamStartJobs(streamQueue, job.data.streamId);
        const { data: row, error } = await supabase.from('streams')
          .select('id,user_id,status,ffmpeg_pid,worker_node_id,last_heartbeat,updated_at')
          .eq('id', job.data.streamId).eq('user_id', job.data.userId).maybeSingle();
        if (error) throw error;
        if (row && ['queued', 'starting', 'live', 'active', 'running', 'reconnecting', 'stopping'].includes(String(row.status).toLowerCase())) {
          await stopFreeStreamRow({ database: supabase, row, redis: redisClient });
        }
      } catch (failureError) {
        console.error(`[Free Stream Recovery] Failed-job cleanup failed for ${job.data.streamId}:`, failureError?.message || failureError);
      }
    })();
  }
  console.error('[BullMQ Job] Job ' + job?.id + ' failed:', err?.message);
});

streamWorker.on('stalled', (jobId) => {
  void (async () => {
    try {
      const job = await streamQueue.getJob(jobId);
      if (!job || job.name !== 'start-stream' || !job.data?.streamId || !job.data?.userId) return;
      const profile = await loadFreeQuotaProfile(supabase, job.data.userId);
      if (!isFreeTierProfile(profile)) return;
      await discardFreeStreamStartJobs(streamQueue, job.data.streamId);
      const { data: row, error } = await supabase.from('streams').select('id,user_id,status,ffmpeg_pid,worker_node_id,last_heartbeat,updated_at')
        .eq('id', job.data.streamId).eq('user_id', job.data.userId).maybeSingle();
      if (error) throw error;
      if (row && ['queued', 'starting', 'live', 'active', 'running', 'reconnecting', 'stopping'].includes(String(row.status).toLowerCase())) {
        await stopFreeStreamRow({ database: supabase, row, redis: redisClient });
      }
    } catch (error) {
      console.error(`[Free Stream Recovery] Stalled-job cleanup failed for ${jobId}:`, error?.message || error);
    }
  })();
});

streamWorker.on('error', (error) => {
  console.error('[BullMQ Worker Error] Redis/queue connection will retry when available:', error?.message || error);
});
streamWorker.on('ready', () => {
  console.log('[BullMQ Worker] Redis connection is ready.');
});

// ----------------------------------------------------------------------------
// 5. Container Heartbeat & Memory Watchdog Loop
// Runs every 5s to report health for Docker HEALTHCHECK and guard memory limits
// ----------------------------------------------------------------------------
const watchdogTimer = setInterval(async () => {
  await reconcileFreeStreamRows({ database: supabase, queue: streamQueue, activeStreams, pendingStreamStarts, stopLocalStream: (controller, row) => stopStreamProcess(row.id, 'Free stream heartbeat enforcement') })
    .catch((error) => console.error('[Free Stream Heartbeat] Reconciliation failed:', error?.message || error));
  const mem = process.memoryUsage();
  const rssMb = +(mem.rss / (1024 * 1024)).toFixed(1);
  const heapUsedMb = +(mem.heapUsed / (1024 * 1024)).toFixed(1);

  const heartbeatData = {
    workerNodeId: WORKER_NODE_ID,
    timestamp: Date.now(),
    activeStreams: activeStreams.size,
    maxConcurrentStreams: MAX_CONCURRENT_STREAMS,
    concurrency: currentConcurrency,
    storageProvider: STORAGE_PROVIDER,
    memory: { rssMb, heapUsedMb },
  };

  // 1. Write to local file for Docker HEALTHCHECK
  try {
    fs.writeFileSync(HEARTBEAT_FILE, JSON.stringify(heartbeatData), 'utf-8');
  } catch (err) {}

  // 2. Publish to Redis for cluster monitoring
  try {
    await redisClient.set(
      `worker:heartbeat:${WORKER_NODE_ID}`,
      JSON.stringify(heartbeatData),
      'EX',
      15
    );
  } catch (err) {}

  // 3. Memory Watchdog (Guard against container OOM kill)
  if (rssMb > MEMORY_CEILING_MB) {
    console.warn('[Memory Watchdog CRITICAL] Worker RSS memory (' + rssMb + 'MB) approached ceiling (' + MEMORY_CEILING_MB + 'MB). Initiating graceful worker cycling...');
    clearInterval(watchdogTimer);
    await shutdownWorker('MEMORY_CEILING_GUARD');
  }
}, 5000);

// ----------------------------------------------------------------------------
// 6. Distributed Dynamic Concurrency & Stream Stop Subscriptions
// ----------------------------------------------------------------------------
const subClient = redisClient.duplicate();
subClient.on('error', (error) => {
  console.error('[Redis PubSub Error] Subscription connection will retry when available:', error?.message || error);
});

await subClient.subscribe('cluster-scaling-events', 'stream-control-bus', (err) => {
  if (err) {
    console.error('[Redis PubSub] Subscription error:', err);
  } else {
    console.log('[Redis PubSub] Subscribed to cluster control channels');
  }
});

subClient.on('message', async (channel, message) => {
  try {
    const payload = JSON.parse(message);

    // Dynamic Concurrency Scaling Event (Clamped to MAX_CONCURRENT_STREAMS)
    if (channel === 'cluster-scaling-events' && payload.workerConcurrency) {
      const requested = parseInt(payload.workerConcurrency, 10);
      const clamped = Math.min(requested, MAX_CONCURRENT_STREAMS);
      if (clamped && clamped !== currentConcurrency) {
        console.log(`[1-Click Scaler] Dynamically scaling worker concurrency in RAM: ${currentConcurrency} -> ${clamped} (Hard cap: ${MAX_CONCURRENT_STREAMS})`);
        currentConcurrency = clamped;
        streamWorker.concurrency = currentConcurrency;
      }
    }

    // Selective Stream Stop Command (Distributed Kill Switch)
    if (channel === 'stream-control-bus' && payload.action === 'STOP' && payload.streamId) {
      await markStreamManuallyStopped(redisClient, payload.streamId);
      await discardFreeStreamStartJobs(streamQueue, payload.streamId);
      const { data: owner } = await supabase.from('streams').select('user_id').eq('id', payload.streamId).maybeSingle();
      const profile = owner?.user_id ? await loadFreeQuotaProfile(supabase, owner.user_id) : null;
      const isFreeStop = isFreeTierProfile(profile);
      if (isFreeStop && freeStopDirectivesInFlight.has(payload.streamId)) {
        console.log(`[Stream Control Bus] Ignoring duplicate in-flight Free STOP directive for ${payload.streamId}.`);
        return;
      }
      if (isFreeStop) freeStopDirectivesInFlight.add(payload.streamId);
      console.log(`[Stream Control Bus] Received STOP directive for stream: ${payload.streamId}`);
      try {
        await reconcileStoppedStream(payload.streamId, 'Remote API Gateway STOP command');
      } finally {
        if (isFreeStop) freeStopDirectivesInFlight.delete(payload.streamId);
      }
    }
  } catch (err) {
    console.error('[Redis PubSub Error]', err);
  }
});

// ----------------------------------------------------------------------------
// 7. Graceful Host Shutdown Handler
// ----------------------------------------------------------------------------
async function shutdownWorker(signal) {
  console.log(`\\n[Shutdown] Received ${signal}. Gracefully stopping all ${activeStreams.size} active streams...`);

  clearInterval(watchdogTimer);
  try {
    await streamWorker.pause(true);
  } catch {}
  for (const pendingStart of pendingStreamStarts.values()) {
    pendingStart.abortController.abort();
  }

  // Each stream stop releases its fenced ownership claim only after FFmpeg exit
  // is confirmed. Never clear claims ahead of child termination during recycle.
  const stopped = await stopStreamsThenClose({
    streamIds: Array.from(activeStreams.keys()),
    stopStream: (streamId) => stopStreamProcess(streamId, `Worker container recycle (${signal})`),
    closeResources: async () => {
      try { await streamWorker.close(); } catch {}
      try { await subClient.quit(); await redisClient.quit(); } catch {}
    },
  });
  if (!stopped) {
    console.error('[Shutdown] At least one FFmpeg exit is unconfirmed; retaining worker ownership and Redis connections.');
    return;
  }

  console.log('[Shutdown] All worker resources cleaned up. Exiting process.');
  process.exit(signal === 'MEMORY_CEILING_GUARD' ? 1 : 0);
}

// Helper: release Redis lease and reset Supabase stream status
//
// The Redis lease delete is fenced: we only remove the key if this process
// still holds the ownership token. An unfenced DEL would allow a stopping
// worker to steal/delete another worker's active stream lock, causing the
// "stream is owned by another runtime" / distributed lock loss errors.
async function releaseStreamLockAndReset(streamId, status = 'idle', errorMsg = null) {
  try {
    // Release Redis lease if it exists (fenced by ownership token)
    const leaseKey = `streempulse:active-stream:${streamId}`;
    const streamInstance = activeStreams.get(streamId);
    const token = streamInstance?.leaseToken || null;
    try {
      if (token) {
        const current = await redisClient.get(leaseKey);
        if (current === token) {
          await redisClient.del(leaseKey);
        }
      } else {
        // No token tracked (e.g. called before lease acquisition): fall back
        // to unfenced delete only when this process is exiting.
        await redisClient.del(leaseKey);
      }
    } catch {}
    // Clear Supabase heartbeat and ownership for the stream (fenced: only this
    // process's own token can clear the claim, preventing lock theft).
    try {
      const fenceToken = streamInstance?.leaseToken || null;
      let ownershipQuery = supabase
        .from('streams')
        .update({ status, ffmpeg_pid: null, worker_node_id: null, last_heartbeat: null, updated_at: new Date().toISOString() })
        .eq('id', streamId);
      if (fenceToken) {
        ownershipQuery = ownershipQuery.eq('worker_node_id', fenceToken);
      } else {
        ownershipQuery = ownershipQuery.is('worker_node_id', null);
      }
      await ownershipQuery;
    } catch {}
    // Publish telemetry event for dashboard
    try {
      await redisClient.publish('stream-telemetry-events', JSON.stringify({
        streamId,
        status,
        health_status: errorMsg ? 'error' : 'warning',
        last_error: errorMsg || null,
        timestamp: new Date().toISOString(),
      }));
    } catch {}
  } catch {}
}

process.on('SIGTERM', () => shutdownWorker('SIGTERM'));
process.on('SIGINT', () => shutdownWorker('SIGINT'));

