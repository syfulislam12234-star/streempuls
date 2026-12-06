export function freeStreamManualStopKey(streamId) {
  return `stream:free:manual-stop:${streamId}`;
}

export async function isFreeStreamManuallyStopped(redis, streamId) {
  if (!redis || !streamId) return false;
  return (await redis.get(freeStreamManualStopKey(streamId))) === '1';
}

export async function markFreeStreamManuallyStopped(redis, streamId) {
  if (!redis || !streamId) return false;
  const configuredTtl = Number.parseInt(process.env.MANUAL_STOP_TTL_SECONDS || '', 10);
  const ttlSeconds = Number.isSafeInteger(configuredTtl) && configuredTtl > 0 ? configuredTtl : 7 * 24 * 3600;
  await redis.set(freeStreamManualStopKey(streamId), '1', 'EX', ttlSeconds);
  return true;
}

export async function clearFreeStreamManualStop(redis, streamId) {
  if (!redis || !streamId) return false;
  await redis.del(freeStreamManualStopKey(streamId));
  return true;
}

export const isStreamManuallyStopped = isFreeStreamManuallyStopped;
export const markStreamManuallyStopped = markFreeStreamManuallyStopped;
export const clearStreamManualStop = clearFreeStreamManualStop;