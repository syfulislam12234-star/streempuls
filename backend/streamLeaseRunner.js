import { acquireRedisLease } from './redisLease.js';

export const STREAM_LEASE_TTL_MS = 30_000;
export const STREAM_LEASE_RENEW_INTERVAL_MS = 8_000;

export function getStreamLeaseKey(streamId) {
  return `streempulse:active-stream:${streamId}`;
}

export function getStreamOwnerMappingKey(token) {
  return `streempulse:stream-owner:${token}`;
}

/** Run one stream job only while this process owns its renewable Redis lease. */
export async function runWithStreamLease({ redis, streamId, workerId, run, onLeaseLost }) {
  const lease = await acquireRedisLease(redis, getStreamLeaseKey(streamId), {
    ttlMs: STREAM_LEASE_TTL_MS,
    renewIntervalMs: STREAM_LEASE_RENEW_INTERVAL_MS,
    onLost: onLeaseLost,
  });
  if (!lease) return { acquired: false };

  const mappingKey = getStreamOwnerMappingKey(lease.token);
  const refreshOwnerMapping = () => redis.set(mappingKey, workerId, 'EX', 15);
  let mappingTimer;

  try {
    if (workerId) {
      await refreshOwnerMapping();
      mappingTimer = setInterval(() => { void refreshOwnerMapping().catch(() => {}); }, 5_000);
      mappingTimer.unref?.();
    }
    return { acquired: true, value: await run(lease) };
  } finally {
    if (mappingTimer) clearInterval(mappingTimer);
    await redis.eval(`
      if redis.call('GET', KEYS[1]) == ARGV[1] then
        return redis.call('DEL', KEYS[1])
      end
      return 0
    `, 1, mappingKey, workerId || '').catch(() => {});
    await lease.release();
  }
}
