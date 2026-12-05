/** Allow a persistent status write unless Redis confirms another owner holds the event lock. */
export async function shouldPersistStatusEvent(redis, streamId, eventTs) {
  if (!(eventTs > 0)) return true;
  try {
    const result = await redis.set(
      `streempulse:status-write:${streamId}:${eventTs}`,
      '1', 'PX', 10_000, 'NX',
    );
    return result === 'OK' || result === undefined;
  } catch {
    return true;
  }
}