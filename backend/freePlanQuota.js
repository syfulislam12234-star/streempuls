export const DEFAULT_FREE_MAX_STREAM_SECONDS = 3600;

export function evaluateFreePlanQuota(profile, maxSeconds = DEFAULT_FREE_MAX_STREAM_SECONDS) {
  const requestedLimit = Number.isSafeInteger(Number(maxSeconds)) && Number(maxSeconds) > 0
    ? Number(maxSeconds)
    : DEFAULT_FREE_MAX_STREAM_SECONDS;
  const limit = Math.min(DEFAULT_FREE_MAX_STREAM_SECONDS, requestedLimit);
  const usedSeconds = Math.max(0, Math.floor(Number(profile?.free_seconds_used) || 0));
  const claimed = profile?.free_plan_claimed === true;
  return {
    // Claim state is metadata, not evidence of consumed streaming time. A
    // Free account remains entitled to stream until its lifetime usage reaches
    // the limit, including legacy/unclaimed profiles with zero recorded usage.
    allowed: usedSeconds < limit,
    claimed,
    usedSeconds,
    maxSeconds: limit,
    remainingSeconds: Math.max(0, limit - usedSeconds),
  };
}