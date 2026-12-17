export function freeStreamManualStopKey(streamId) {
  return `stream:free:manual-stop:${streamId}`;
}
const freeStreamManualStopAtKey = (streamId) => `${freeStreamManualStopKey(streamId)}:at`;

export async function isFreeStreamManuallyStopped(redis, streamId, manualStartRequestedAt = null) {
  if (!redis || !streamId) return false;
  const marker = await redis.get(freeStreamManualStopKey(streamId));
  if (!marker) return false;
  if (manualStartRequestedAt) {
    const stoppedAt = Date.parse(await redis.get(freeStreamManualStopAtKey(streamId)) || '');
    const startedAt = Date.parse(manualStartRequestedAt);
    // A legacy marker may not have a timestamp. It predates this explicit
    // start request, so it must not override a valid request timestamp.
    if (Number.isFinite(startedAt) && (!Number.isFinite(stoppedAt) || startedAt > stoppedAt)) return false;
  }
  return true;
}

export async function markFreeStreamManuallyStopped(redis, streamId) {
  if (!redis || !streamId) return false;
  const ttlSeconds = 7 * 24 * 60 * 60;
  // Write the timestamp first: readers must never observe a fresh marker paired
  // with a missing/old timestamp during the two Redis writes.
  await redis.set(freeStreamManualStopAtKey(streamId), new Date().toISOString(), 'EX', ttlSeconds);
  await redis.set(freeStreamManualStopKey(streamId), '1', 'EX', ttlSeconds);
  return true;
}

export async function clearFreeStreamManualStop(redis, streamId) {
  if (!redis || !streamId) return false;
  await redis.del(freeStreamManualStopKey(streamId), freeStreamManualStopAtKey(streamId));
  return true;
}

export const isStreamManuallyStopped = isFreeStreamManuallyStopped;
export const markStreamManuallyStopped = markFreeStreamManuallyStopped;
export const clearStreamManualStop = clearFreeStreamManualStop;