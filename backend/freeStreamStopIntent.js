export function freeStreamManualStopKey(streamId) {
  return `stream:free:manual-stop:${streamId}`;
}

export async function isFreeStreamManuallyStopped(redis, streamId) {
  if (!redis || !streamId) return false;
  return (await redis.get(freeStreamManualStopKey(streamId))) === '1';
}

export async function markFreeStreamManuallyStopped(redis, streamId) {
  if (!redis || !streamId) return false;
  await redis.set(freeStreamManualStopKey(streamId), '1');
  return true;
}

export async function clearFreeStreamManualStop(redis, streamId) {
  if (!redis || !streamId) return false;
  await redis.del(freeStreamManualStopKey(streamId));
  return true;
}