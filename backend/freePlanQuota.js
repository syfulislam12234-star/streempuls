export const DEFAULT_FREE_MAX_STREAM_SECONDS = 3600;

export function getEffectiveQuotaTier(profile, nowMs = Date.now()) {
  if (profile?.role === 'admin' || profile?.role === 'super_admin') return 'admin';
  const rawTier = [profile?.paid_plan_tier, profile?.subscription_tier, profile?.plan_tier]
    .find((candidate) => typeof candidate === 'string' && candidate.trim());
  const tier = String(rawTier || 'free').trim().toLowerCase();
  if (tier === 'starter' || !['weekly', 'basic', 'pro', 'business'].includes(tier)) return 'free';
  const statusValues = [String(profile?.subscription_status || '').trim().toLowerCase()];
  const expiries = [profile?.paid_plan_expires_at, profile?.expires_at]
    .map((value) => {
      if (typeof value === 'number' || (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim()))) {
        const epoch = Number(value);
        return epoch < 1e12 ? epoch * 1000 : epoch;
      }
      if (typeof value !== 'string' || !value.trim()) return null;
      const text = value.trim();
      const parsed = Date.parse(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(text) ? `${text.replace(' ', 'T')}Z` : text);
      return Number.isFinite(parsed) ? parsed : null;
    }).filter((expiry) => expiry !== null);
  const futureExpiry = expiries.some((expiry) => expiry > nowMs);
  if (statusValues.includes('expired') && !futureExpiry) return 'free';
  if (statusValues.some((status) => status && !['active', 'paid', 'expired'].includes(status))) return 'free';
  if (expiries.length && !futureExpiry) return 'free';
  return tier;
}

export function evaluateFreePlanQuota(profile, maxSeconds = DEFAULT_FREE_MAX_STREAM_SECONDS, nowMs = Date.now()) {
  const limit = DEFAULT_FREE_MAX_STREAM_SECONDS;
  const hasLedger = Array.isArray(profile?.free_stream_usage_events);
  const eventUsage = hasLedger
    ? profile.free_stream_usage_events.reduce((sum, event) => {
      const timestamp = typeof event?.recorded_at === 'number' ? event.recorded_at : Date.parse(String(event?.recorded_at || ''));
      return Number.isFinite(timestamp) && timestamp <= nowMs
        ? sum + Math.max(0, Math.floor(Number(event?.seconds_used) || 0)) : sum;
    }, 0)
    : Math.max(0, Math.floor(Number(profile?.free_seconds_used) || 0));
  const usedSeconds = hasLedger ? Math.max(eventUsage, Math.min(limit, Math.max(0, Math.floor(Number(profile?.free_seconds_used) || 0)))) : eventUsage;
  const claimed = profile?.free_plan_claimed === true;
  return {
    allowed: usedSeconds < limit,
    claimed,
    usedSeconds,
    maxSeconds: limit,
    remainingSeconds: Math.max(0, limit - usedSeconds),
  };
}