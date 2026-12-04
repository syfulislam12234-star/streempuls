export const DEFAULT_FREE_MAX_STREAM_SECONDS = 3600;

export function getEffectiveQuotaTier(profile, nowMs = Date.now()) {
  const rawTier = [profile?.plan_tier, profile?.subscription_tier, profile?.paid_plan_tier]
    .find((candidate) => typeof candidate === 'string' && candidate.trim());
  const tier = String(rawTier || 'free').trim().toLowerCase();
  if (profile?.role === 'admin' || profile?.role === 'super_admin') return 'admin';
  if (String(profile?.subscription_status || '').trim().toLowerCase() === 'expired') return 'free';
  if (tier === 'starter' || !['weekly', 'basic', 'pro', 'business'].includes(tier)) return 'free';
  const status = String(profile?.subscription_status || '').trim().toLowerCase();
  if (status && status !== 'active') return 'free';
  const expiresAt = profile?.expires_at ? Date.parse(profile.expires_at) : NaN;
  return Number.isFinite(expiresAt) && expiresAt <= nowMs ? 'free' : tier;
}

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