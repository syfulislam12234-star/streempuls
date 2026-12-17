import { getStreamLeaseKey } from './streamLeaseRunner.js';

export const STALE_START_TIMEOUT_MS = 30_000;

/** Reset only old transitional rows whose shared worker lease is absent. */
export async function selectStaleStreamsForReset(streams, redis, {
  queue,
  nowMs = Date.now(),
  staleAfterMs = STALE_START_TIMEOUT_MS,
  timeoutMs = 1000,
} = {}) {
  if (!redis || typeof redis.get !== 'function') return [];
  const candidates = (Array.isArray(streams) ? streams : []).filter((stream) => {
    if (!['starting', 'stopping'].includes(stream.status)) return false;
    // A PID is evidence of a process, not evidence that it is stale. Do not
    // reset the catalog entry until the worker has cleared it.
    const heartbeat = Date.parse(stream.last_heartbeat || '');
    if (stream.ffmpeg_pid != null || (Number.isFinite(heartbeat) && heartbeat >= nowMs - staleAfterMs)) return false;
    const updatedAt = Date.parse(stream.updated_at || '');
    return Number.isFinite(updatedAt) && updatedAt < nowMs - staleAfterMs;
  });
  if (!candidates.length) return [];

  if (!queue || typeof queue.getJobs !== 'function') return [];
  let startJobs;
  try {
    startJobs = await queue.getJobs(['active', 'wait', 'waiting', 'delayed', 'paused', 'waiting-children', 'prioritized'], 0, -1);
  } catch {
    return [];
  }
  const queuedStreamIds = new Set((startJobs || [])
    .filter((job) => job.name === 'start-stream')
    .map((job) => job.data?.streamId)
    .filter(Boolean));

  try {
    const pong = await Promise.race([
      redis.ping(),
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('Redis check timed out.')), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (pong !== 'PONG') return [];
  } catch {
    return [];
  }

  const stale = [];
  for (const stream of candidates) {
    if (queuedStreamIds.has(stream.id)) continue;
    try {
      const lease = await Promise.race([
        redis.get(getStreamLeaseKey(stream.id)),
        new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error('Redis lease lookup timed out.')), timeoutMs);
          timer.unref?.();
        }),
      ]);
      if (lease === null) stale.push(stream);
    } catch {
      return [];
    }
  }
  return stale;
}