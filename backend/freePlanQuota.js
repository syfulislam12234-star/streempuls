export const DEFAULT_FREE_MAX_STREAM_SECONDS = 3600;

export function evaluateFreePlanQuota(profile, maxSeconds = DEFAULT_FREE_MAX_STREAM_SECONDS) {
  const limit = Number.isSafeInteger(Number(maxSeconds)) && Number(maxSeconds) > 0
    ? Number(maxSeconds)
    : DEFAULT_FREE_MAX_STREAM_SECONDS;
  const usedSeconds = Math.min(limit, Math.max(0, Math.floor(Number(profile?.free_seconds_used) || 0)));
  const claimed = profile?.free_plan_claimed === true;
  return {
    allowed: claimed && usedSeconds < limit,
    claimed,
    usedSeconds,
    maxSeconds: limit,
    remainingSeconds: Math.max(0, limit - usedSeconds),
  };
}