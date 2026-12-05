/** Check Redis readiness without allowing a stalled socket to hold the probe open. */
export async function isRedisReady(redis, timeoutMs = 1000) {
  if (!redis || typeof redis.ping !== 'function') return false;
  let timeout;
  try {
    const result = await Promise.race([
      redis.ping(),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Redis readiness check timed out.')), timeoutMs);
        timeout.unref?.();
      }),
    ]);
    return result === 'PONG';
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}