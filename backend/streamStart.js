import { withRedisLease } from './redisLease.js';
import { reconcileUserStreamsForStart } from './streamOwnership.js';
import { countActiveStreams } from './streamQuota.js';
import { DIRECT_STREAM_COPY_PROFILE, UPLOAD_PREPROCESS_PROFILE } from './videoPreprocess.js';
import { DATA_STORE, getStream, updateStream, streamToRuntimePatch } from './dataStore.js';
import { clearStreamManualStop } from './freeStreamStopIntent.js';
import { getStreamLeaseKey } from './streamLeaseRunner.js';

const START_REQUEST_LOCK_TTL_MS = 30_000;
const STALE_START_TIMEOUT_MS = 30_000 // 30 seconds - same as lock TTL, can be configured separately
const ACTIVE_STREAM_STATUSES = new Set(['queued', 'starting', 'active', 'live', 'running', 'reconnecting', 'stopping']);
const ACTIVE_JOB_STATES = new Set(['active', 'wait', 'waiting', 'delayed', 'paused', 'waiting-children', 'prioritized']);
const TERMINAL_JOB_STATES = new Set(['completed', 'failed']);

function isActiveHeartbeat(row, now) {
  const status = String(row?.status || '').toLowerCase();
  if (status === 'queued' || status === 'starting') {
    const updatedAt = typeof row.updated_at === 'string' ? Date.parse(row.updated_at) : NaN;
    return Number.isFinite(updatedAt) && updatedAt >= now - STALE_START_TIMEOUT_MS;
  }
  const heartbeat = typeof row?.last_heartbeat === 'string' ? Date.parse(row.last_heartbeat) : NaN;
  return Number.isFinite(heartbeat) && heartbeat >= now - 30_000;
}

function filterObserved(query, column, value) {
  return value == null ? query.is(column, null) : query.eq(column, value);
}

export function getStreamStartJobId(streamId) {
  return `stream-start-${streamId}`;
}

async function findExistingJob(queue, streamId, deterministicJobId) {
  const deterministicJob = await queue.getJob(deterministicJobId);
  if (deterministicJob) return deterministicJob;

  // Find timestamp-ID jobs created by the previous API implementation while
  // they are still active/queued, so rollout does not duplicate those starts.
  const jobs = await queue.getJobs(['active', 'wait', 'waiting', 'delayed', 'paused', 'waiting-children', 'prioritized'], 0, -1);
  return jobs.find((job) => job.name === 'start-stream' && job.data?.streamId === streamId) || null;
}

/**
 * Atomically serialize start requests across API replicas. All callbacks that
 * read/update the persisted stream record run while the Redis token lease is held.
 */
export async function enqueueStreamStart({
  redis,
  queue,
  streamId,
  getStream,
  getSubscriptionTier,
  markStarting,
  authorizeStream = async () => true,
  ensureStreamRecord = async () => {},
  database,
  dataDir,
  streamsFile,
  dataStore = DATA_STORE,
  planMaxStreams,
  maxHeight,
  maxBitrateKbps,
  authorizeFreeQuota = async () => ({ allowed: true }),
  userId,
}) {
  // Serialize every start for one owner, not merely duplicate starts for one
  // stream. This makes the active-count check and reservation atomic per user.
  const lockKey = `streempulse:start-request:user:${userId || streamId}`;
  const result = await withRedisLease(redis, lockKey, async () => {
    const stream = await getStream();
    if (!stream) return { kind: 'not-found' };
    if (!await authorizeStream(stream)) return { kind: 'not-found' };

    if (stream && stream.status === 'starting') {
      const startedAt = stream.updated_at ? new Date(stream.updated_at).getTime() : 0;
      const now = Date.now();
      const age = now - startedAt;
      if (age > STALE_START_TIMEOUT_MS) {
        // Reset the status to allow a new start attempt
        try {
          const nowIso = new Date().toISOString();
          const recoveryPatch = {
            status: 'idle', updated_at: nowIso,
            last_started_at: stream.last_started_at || nowIso,
          };
          const recovered = dataStore === 'supabase'
            ? await database.from('streams').update(streamToRuntimePatch(recoveryPatch))
              .eq('id', streamId).eq('user_id', stream.user_id).eq('status', 'starting')
              .eq('updated_at', stream.updated_at).select('*').maybeSingle().then(({ data, error }) => {
                if (error) throw error;
                return data;
              })
            : await updateStream(database, dataDir, streamsFile, streamId, stream.user_id, recoveryPatch, {
              mode: dataStore, expectedStatus: 'starting', expectedUpdatedAt: stream.updated_at,
            });
          if (recovered) {
            Object.assign(stream, recovered);
            console.log(`[streamStart] Reset stale starting state for stream ${streamId} (age: ${age}ms)`);
          }
        } catch (e) {
          console.warn(`[streamStart] Failed to reset stale state for ${streamId}:`, e);
        }
      }
    }
    if (!stream.video_url || !stream.stream_key) return { kind: 'invalid-stream' };
    if (stream.normalized !== true
      || stream.normalization_status !== 'ready'
      || !stream.normalized_object_key
      || ![UPLOAD_PREPROCESS_PROFILE, DIRECT_STREAM_COPY_PROFILE].includes(stream.preprocess_profile)) {
      return { kind: 'video-not-ready', normalizationStatus: stream.normalization_status || 'required' };
    }

    const freeQuota = await authorizeFreeQuota(stream);
    const latestTier = await getSubscriptionTier(stream);
    const paidBypass = ['weekly', 'basic', 'pro', 'business'].includes(String(latestTier || '').toLowerCase());
    if (ACTIVE_STREAM_STATUSES.has(String(stream.status).toLowerCase())) {
      const status = String(stream.status).toLowerCase();
      const stalePaidActive = paidBypass && ['active', 'live', 'reconnecting'].includes(status)
        && !isActiveHeartbeat(stream, Date.now());
      if (!stalePaidActive) return { kind: 'already-running', status: stream.status };
      if (!database || !['supabase', 'json'].includes(dataStore)) return { kind: 'already-running', status: stream.status };
      let leaseOwner;
      try {
        leaseOwner = await redis.get(getStreamLeaseKey(streamId));
      } catch {
        return { kind: 'already-running', status: stream.status };
      }
      if (leaseOwner) return { kind: 'already-running', status: stream.status };
      const recoveredAt = new Date().toISOString();
      const recovered = dataStore === 'supabase'
        ? await (async () => {
          let update = database.from('streams').update(streamToRuntimePatch({ status: 'idle', ffmpeg_pid: null, worker_node_id: null, last_heartbeat: null, updated_at: recoveredAt }))
            .eq('id', streamId).eq('user_id', stream.user_id).eq('status', stream.status);
          for (const column of ['worker_node_id', 'ffmpeg_pid', 'last_heartbeat', 'updated_at']) {
            update = filterObserved(update, column, stream[column]);
          }
          const { data, error } = await update.select('*').maybeSingle();
            if (error) throw error;
            return data;
          })()
        : await updateStream(database, dataDir, streamsFile, streamId, stream.user_id,
          { status: 'idle', ffmpeg_pid: null, worker_node_id: null, last_heartbeat: null, updated_at: recoveredAt },
          { mode: dataStore, expectedStatus: stream.status, expectedUpdatedAt: stream.updated_at });
      if (!recovered) {
        const current = await getStream();
        if (!current || current.status !== 'idle') return { kind: 'already-running', status: current?.status || stream.status };
        Object.assign(stream, current);
      } else {
        Object.assign(stream, recovered);
      }
    }

    if (freeQuota?.allowed === false && !paidBypass) {
      return { kind: 'free-quota-exhausted', usedSeconds: freeQuota.usedSeconds, maxSeconds: freeQuota.maxSeconds };
    }
    const manualStartRequestedAt = new Date().toISOString();
    if (typeof redis?.del === 'function') await clearStreamManualStop(redis, streamId);

    // --- Cleanup: clear stale/stopped records for this user in Supabase ---
    // Prevents split ownership and distributed stream lock loss when a user
    // has leftover records from crashed or previously stopped broadcasts.
    if (database && typeof userId === 'string' && userId) {
      const now = Date.now();
      const reconciliation = dataStore === 'json'
        ? await reconcileUserStreamsForStart(database, {
        userId,
        exceptStreamId: streamId,
        now,
        mode: dataStore,
        dataDir,
        streamsFile,
        })
        : { deleted: 0, reclaimed: 0 };
      if (dataStore === 'json' && (reconciliation.deleted || reconciliation.reclaimed)) {
        const refreshed = await getStream(database, streamsFile, streamId, dataStore, userId);
        if (refreshed) Object.assign(stream, refreshed);
      }
    }

    // --- Plan limit: count the user's fresh active streams (excluding this one) ---
    const planLimit = Number.isSafeInteger(planMaxStreams) && planMaxStreams >= 0
      ? planMaxStreams
      : 1;
    if (database && typeof userId === 'string' && userId && planLimit !== Infinity) {
      const { data: activeRows, error: activeError } = await database
        .from('streams').select('id,last_heartbeat,updated_at').eq('user_id', userId)
        .neq('id', streamId).in('status', [...ACTIVE_STREAM_STATUSES]);
      if (activeError) throw activeError;

      const now = Date.now();
      const activeCount = (Array.isArray(activeRows) ? activeRows : []).filter((row) => {
        return isActiveHeartbeat(row, now);
      }).length;

      if (activeCount >= planLimit) {
        return {
          kind: 'plan-limit-exceeded',
          activeCount,
          planMaxStreams: planLimit,
          planTier: await getSubscriptionTier(stream),
        };
      }
    }

    // The API's local stream catalog and the worker's Supabase ownership
    // record must both exist before a job can be consumed by the worker.
    await ensureStreamRecord(stream);

    const jobId = getStreamStartJobId(streamId);
    const existingJob = await findExistingJob(queue, streamId, jobId);
    if (existingJob) {
      const state = await existingJob.getState();
      if (ACTIVE_JOB_STATES.has(state)) {
        if (['wait', 'waiting', 'delayed', 'paused', 'waiting-children', 'prioritized'].includes(state)) {
          const refreshedData = { ...existingJob.data, manualStartRequestedAt };
          if (typeof existingJob.updateData === 'function') await existingJob.updateData(refreshedData);
          else existingJob.data = refreshedData;
        }
        await markStarting(stream);
        return { kind: 'already-queued', jobId: existingJob.id, state };
      }
      if (TERMINAL_JOB_STATES.has(state)) {
        await existingJob.remove();
      } else {
        // Unknown/transition state is treated as occupied rather than risking a duplicate.
        return { kind: 'already-queued', jobId: existingJob.id, state };
      }
    }

    const job = await queue.add('start-stream', {
      streamId: stream.id,
      videoUrl: stream.video_url,
      normalized: stream.normalized === true,
      normalizationStatus: stream.normalization_status,
      normalizedObjectKey: stream.normalized_object_key || null,
      preprocessProfile: stream.preprocess_profile || null,
      streamKey: stream.stream_key,
      rtmpServerUrl: stream.rtmp_server_url,
      destinations: stream.destinations,
      subscriptionTier: await getSubscriptionTier(stream),
      orientation: stream.orientation,
      directCopyMode: stream.direct_copy_mode,
      isLooping: stream.is_looping,
      maxHeight,
      maxBitrateKbps,
      freePlan: freeQuota?.freePlan === true,
      freeSecondsRemaining: freeQuota?.remainingSeconds ?? null,
      freeMaxSeconds: freeQuota?.maxSeconds ?? null,
      manualStartRequestedAt,
      userId,
    }, { jobId });

    await markStarting(stream);
    return { kind: 'started', jobId: job.id };
  }, { ttlMs: START_REQUEST_LOCK_TTL_MS, renewIntervalMs: 5_000 });

  if (!result.acquired) return { kind: 'request-in-progress' };
  return result.value;
}
