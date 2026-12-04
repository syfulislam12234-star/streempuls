import { getActivePaidPlanLock } from './subscriptionPlanLock.js';

/** Serially account live Free-stream seconds and stop at the fixed lifetime limit. */
export function isFreeQuotaExhausted(profile) {
  const limit = 3600;
  return Math.max(0, Number(profile?.free_seconds_used) || 0) >= limit;
}

export function getEffectiveQuotaTier(profile) {
  const paidPlanLock = getActivePaidPlanLock(profile);
  if (paidPlanLock) return paidPlanLock.tier;
  const tier = String(profile?.plan_tier || profile?.subscription_tier || 'free').trim().toLowerCase();
  const paidTier = [profile?.paid_plan_tier, profile?.subscription_tier, profile?.plan_tier]
    .find((candidate) => ['weekly', 'basic', 'pro', 'business'].includes(String(candidate || '').trim().toLowerCase()));
  const status = String(profile?.subscription_status || '').trim().toLowerCase();
  const retainedExpiry = parsePlanExpiry(profile?.paid_plan_expires_at);
  const retainedPlanActive = Boolean(profile?.paid_plan_tier && retainedExpiry !== null && retainedExpiry > Date.now());
  const currentExpiries = [profile?.current_period_end, profile?.expires_at, profile?.paid_plan_expires_at]
    .map(parsePlanExpiry)
    .filter((expiry) => expiry !== null);
  const currentPlanActive = ['active', 'paid'].includes(status)
    && (!currentExpiries.length || currentExpiries.some((expiry) => expiry > Date.now()));
  if (paidTier && (retainedPlanActive || currentPlanActive)) {
    return String(paidTier).trim().toLowerCase();
  }
  if (tier === 'starter') return 'free';
  if (['weekly', 'basic', 'pro', 'business'].includes(tier)) {
    const status = String(profile?.subscription_status || '').trim().toLowerCase();
    const expiresAt = [profile?.current_period_end, profile?.expires_at, profile?.paid_plan_expires_at]
      .map(parsePlanExpiry)
      .filter((expiry) => expiry !== null);
    return status === 'expired' || (status && !['active', 'paid'].includes(status) && !retainedPlanActive)
      || (expiresAt.length > 0 && !expiresAt.some((expiry) => expiry > Date.now())) ? 'free' : tier;
  }
  return tier;
}

function parsePlanExpiry(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1_000_000_000_000 ? value * 1000 : value;
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  const numeric = Number(text);
  if (Number.isFinite(numeric) && /^\d+(?:\.\d+)?$/.test(text)) {
    return numeric < 1_000_000_000_000 ? numeric * 1000 : numeric;
  }
  // Treat timezone-less SQL timestamps as UTC, not process-local time.
  const normalized = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(text)
    ? `${text.replace(' ', 'T')}Z`
    : text;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Read fresh plan/usage state and reject exhausted Free jobs before FFmpeg. */
export async function inspectFreeQuotaAtWorkerEntry({
  userId,
  loadProfile,
  markExhausted,
}) {
  const profile = await loadProfile(userId);
  const free = getEffectiveQuotaTier(profile) === 'free';
  if (free && isFreeQuotaExhausted(profile)) {
    await markExhausted(profile);
    return { free: true, exhausted: true, profile };
  }
  return { free, exhausted: false, profile };
}

export async function loadFreeQuotaProfile(database, userId) {
  const { data, error } = await database.from('profiles')
    .select('plan_tier, subscription_tier, free_seconds_used, expires_at, current_period_end, subscription_status, paid_plan_tier, paid_plan_expires_at')
    .eq('id', userId)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error('Could not verify stream owner profile before starting FFmpeg.');
  return data;
}

export function createFreeStreamQuota({ consumeSeconds, stop }) {
  const limit = 3600;
  let pendingSeconds = 0;
  let flushPromise = null;
  let stopped = false;
  let exhausted = false;

  const flush = () => {
    if (flushPromise) return flushPromise;
    flushPromise = (async () => {
      while (pendingSeconds > 0 && !exhausted) {
        const seconds = pendingSeconds;
        pendingSeconds = 0;
        let result;
        try {
          result = await consumeSeconds(seconds);
        } catch (error) {
          pendingSeconds += seconds;
          throw error;
        }
        if (result?.tracked === false) {
          stopped = true;
          exhausted = false;
          pendingSeconds = 0;
          await stop('Free quota account changed');
          break;
        } else if (result?.exhausted === true || (result?.tracked !== false && Number(result?.used_seconds) >= limit)
          || (result?.remaining_seconds != null && Number(result.remaining_seconds) <= 0)) {
          stopped = true;
          exhausted = true;
          pendingSeconds = 0;
          await stop('Free lifetime streaming quota exhausted');
        } else if (seconds > 0 && Number.isFinite(Number(result?.used_seconds))
          && Number(result.used_seconds) < limit) {
          const remaining = limit - Number(result.used_seconds);
          if (pendingSeconds >= remaining) pendingSeconds = remaining;
        }
      }
    })().finally(() => { flushPromise = null; });
    return flushPromise;
  };

  return {
    addSeconds(seconds) {
      if (stopped && !exhausted) return Promise.resolve();
      pendingSeconds += Math.max(0, Math.floor(Number(seconds) || 0));
      return flush();
    },
    async drain() {
      while (flushPromise || pendingSeconds > 0) {
        if (flushPromise) await flushPromise;
        else await flush();
      }
    },
    get stopped() { return stopped; },
  };
}