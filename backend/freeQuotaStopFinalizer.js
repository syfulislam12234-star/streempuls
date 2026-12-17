export const FREE_QUOTA_STOP_REASON = 'Free lifetime streaming quota exhausted';
export const FREE_QUOTA_ACCOUNTING_ERROR = 'Free quota accounting unavailable';
export const FREE_QUOTA_STOP_MESSAGE = 'Your Free lifetime streaming limit of 1 hour (3,600 seconds) has been reached. Upgrade to a paid plan to continue streaming.';

/** Persist and publish the terminal state after the worker confirms FFmpeg exit. */
export async function finalizeFreeQuotaStop({ streamId, reason, updateOwnedStream, publishTelemetry, now = new Date().toISOString(), logger = console }) {
  const exhausted = reason === FREE_QUOTA_STOP_REASON;
  if (!exhausted && reason !== FREE_QUOTA_ACCOUNTING_ERROR) return false;

  const status = exhausted ? 'stopped' : 'failed';
  const message = exhausted ? FREE_QUOTA_STOP_MESSAGE : FREE_QUOTA_ACCOUNTING_ERROR;
  await updateOwnedStream({
    status,
    ffmpeg_pid: null,
    last_error: message,
    updated_at: now,
    last_stopped_at: now,
  }, true).catch((error) => {
    logger.error(`[Free Quota] Could not persist terminal state for ${streamId}:`, error?.message || error);
  });
  await publishTelemetry({
    streamId,
    status,
    health_status: exhausted ? 'warning' : 'error',
    last_error: message,
    timestamp: now,
  });
  return true;
}