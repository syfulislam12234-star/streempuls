export function isR2ObjectNotFound(error) {
  const code = String(error?.Code || error?.code || error?.cause?.Code || error?.cause?.code || '').toLowerCase();
  const name = String(error?.name || error?.cause?.name || '').toLowerCase();
  const status = Number(error?.$metadata?.httpStatusCode ?? error?.statusCode ?? error?.status
    ?? error?.cause?.$metadata?.httpStatusCode ?? error?.cause?.statusCode ?? error?.cause?.status);
  return status === 404 || ['notfound', 'nosuchkey', 'no such key'].includes(code)
    || ['notfound', 'nosuchkey'].includes(name);
}

export function r2ObjectMissingMessage() {
  return 'Source video is missing from R2. Re-upload the video, then edit the stream to select the new upload.';
}

export async function recordMissingR2Source({ streamId, persist, publish = async () => {} }) {
  const now = new Date().toISOString();
  const message = r2ObjectMissingMessage();
  const recorded = await persist(streamId, {
    status: 'failed', ffmpeg_pid: null, last_error: message, updated_at: now,
  }, true);
  if (!recorded) throw new Error('Could not confirm stream ownership while recording missing R2 source.');
  await publish({ streamId, status: 'failed', health_status: 'error', last_error: message, timestamp: now });
  return message;
}

export async function failForMissingR2Source({ streamId, error, persist, publish }) {
  if (!isR2ObjectNotFound(error)) return false;
  if (persist) await recordMissingR2Source({ streamId, persist, publish });
  const { UnrecoverableError } = await import('bullmq');
  throw new UnrecoverableError(r2ObjectMissingMessage(), { cause: error });
}

export async function classifyR2SourceError(error) {
  if (!isR2ObjectNotFound(error)) return null;
  const { UnrecoverableError } = await import('bullmq');
  return new UnrecoverableError(r2ObjectMissingMessage(), { cause: error });
}

export function logR2ObjectRequest({ operation, bucket, key }) {
  console.info(`[R2 ${operation}] bucket=${JSON.stringify(bucket)} key=${JSON.stringify(key)}`);
}