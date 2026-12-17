export const FREE_STREAM_LIMIT_SECONDS = 3600;
export const FREE_STREAM_WINDOW_MS = 72 * 60 * 60 * 1000;
export const FREE_QUOTA_EXHAUSTED_REASON = 'Free lifetime streaming quota exhausted';
export const FREE_TRIAL_EXPIRED_REASON = 'Free trial expired';
export const FREE_QUOTA_EXHAUSTED_MESSAGE = 'The Free streaming limit of 1 hour (3,600 seconds) in the rolling 72-hour (3-day) window has been reached. Upgrade to a paid plan to continue streaming.';

const PAID_TIERS = new Set(['weekly', 'basic', 'pro', 'business']);

export function parsePlanExpiry(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const epoch = Number(text);
    return epoch < 1e12 ? epoch * 1000 : epoch;
  }
  const normalized = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(text)
    ? `${text.replace(' ', 'T')}Z` : text;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

/** A retained paid entitlement is valid through its explicit future expiry. */
export function getActivePaidEntitlement(profile, nowMs = Date.now()) {
  const statuses = [String(profile?.subscription_status || '').trim().toLowerCase()];
  const retainedTier = String(profile?.paid_plan_tier || '').trim().toLowerCase();
  const retainedExpiry = parsePlanExpiry(profile?.paid_plan_expires_at);
  if (PAID_TIERS.has(retainedTier) && retainedExpiry !== null && retainedExpiry > nowMs) {
    return { tier: retainedTier, expiresAt: retainedExpiry };
  }
  if (statuses.includes('expired') || statuses.some((status) => status && !['active', 'paid'].includes(status))) return null;
  const allExpiries = [profile?.paid_plan_expires_at, profile?.expires_at]
    .map(parsePlanExpiry).filter((expiry) => expiry !== null);
  const futureExpiry = allExpiries.filter((expiry) => expiry > nowMs).sort((a, b) => b - a)[0];
  if (futureExpiry !== undefined && PAID_TIERS.has(retainedTier)) return { tier: retainedTier, expiresAt: futureExpiry };
  const currentTier = [profile?.subscription_tier, profile?.plan_tier]
    .map((tier) => String(tier || '').trim().toLowerCase()).find((tier) => PAID_TIERS.has(tier));
  if (!currentTier || !statuses.some((status) => ['active', 'paid'].includes(status))) return null;
  const expiryFields = [profile?.paid_plan_expires_at, profile?.expires_at]
    .filter((value) => value !== undefined && value !== null && value !== '');
  const expiries = expiryFields.map(parsePlanExpiry).filter((expiry) => expiry !== null);
  if (expiries.some((expiry) => expiry > nowMs)) {
    return { tier: currentTier, expiresAt: Math.max(...expiries.filter((expiry) => expiry > nowMs)) };
  }
  return expiryFields.length === 0 && statuses.some((status) => ['active', 'paid'].includes(status))
    ? { tier: currentTier, expiresAt: null } : null;
}

export function getRollingFreeUsageSeconds(events, nowMs = Date.now()) {
  const windowStart = nowMs - FREE_STREAM_WINDOW_MS;
  return Math.min(FREE_STREAM_LIMIT_SECONDS, (events || []).reduce((sum, event) => {
    const recordedAt = parsePlanExpiry(event?.recorded_at);
    return recordedAt !== null && recordedAt > windowStart && recordedAt <= nowMs
      ? sum + Math.max(0, Math.floor(Number(event?.seconds_used) || 0)) : sum;
  }, 0));
}

export function getRollingFreeQuotaSnapshot(events, nowMs = Date.now()) {
  const usedSeconds = getRollingFreeUsageSeconds(events, nowMs);
  return {
    usedSeconds,
    remainingSeconds: Math.max(0, FREE_STREAM_LIMIT_SECONDS - usedSeconds),
    maxSeconds: FREE_STREAM_LIMIT_SECONDS,
  };
}

export function isFreeQuotaExhausted(profile, nowMs = Date.now()) {
  return getRollingFreeUsageSeconds(profile?.free_stream_usage_events, nowMs) >= FREE_STREAM_LIMIT_SECONDS;
}

export function isFreeTrialExpired(profile, nowMs = Date.now()) {
  const expiry = parsePlanExpiry(profile?.expires_at);
  return expiry !== null && expiry <= nowMs;
}

export function getEffectiveQuotaTier(profile, nowMs = Date.now()) {
  const paid = getActivePaidEntitlement(profile, nowMs);
  if (paid) return paid.tier;
  const tier = String(profile?.plan_tier || profile?.subscription_tier || 'free').trim().toLowerCase();
  if (tier === 'starter') return 'free';
  if (PAID_TIERS.has(tier)) return 'free';
  return tier;
}

export async function inspectFreeQuotaAtWorkerEntry({ userId, loadProfile, markExhausted, now = Date.now }) {
  const nowMs = typeof now === 'function' ? now() : now;
  const profile = await loadProfile(userId);
  const tier = profile?.role === 'admin' || profile?.role === 'super_admin' ? 'admin' : getEffectiveQuotaTier(profile, nowMs);
  const trialExpired = tier === 'free' && Boolean(profile?.free_plan_claimed) && isFreeTrialExpired(profile, nowMs);
  const free = tier === 'free' && !trialExpired;
  const events = free ? (profile?.free_stream_usage_events || []) : [];
  const usedSeconds = getRollingFreeUsageSeconds(events, nowMs);
  const exhausted = free && usedSeconds >= FREE_STREAM_LIMIT_SECONDS;
  if (exhausted) await markExhausted(profile);
  return { free, exhausted, trialExpired, profile, usedSeconds, maxSeconds: FREE_STREAM_LIMIT_SECONDS };
}

export async function loadFreeQuotaUsageEvents(database, userId, nowMs = Date.now()) {
  const events = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await database.from('free_stream_usage_events')
      .select('seconds_used, recorded_at')
      .eq('user_id', userId)
      .order('recorded_at', { ascending: true })
      .range(from, from + 999);
    if (error) throw error;
    const page = data || [];
    events.push(...page);
    if (page.length < 1000) return events;
  }
}

export async function loadFreeQuotaProfile(database, userId) {
  const { data, error } = await database.from('profiles')
    .select('role, plan_tier, subscription_tier, expires_at, subscription_status, paid_plan_tier, paid_plan_expires_at')
    .eq('id', userId).maybeSingle();
  if (error) throw error;
  if (!data) throw new Error('Could not verify stream owner profile before starting FFmpeg.');
  return { ...data, free_stream_usage_events: await loadFreeQuotaUsageEvents(database, userId) };
}

export async function loadQuotaProfile(database, userId) {
  const { data, error } = await database.from('profiles')
    .select('role, paid_plan_tier, paid_plan_expires_at, subscription_tier, plan_tier, subscription_status, expires_at')
    .eq('id', userId).maybeSingle();
  if (error) throw error;
  return data;
}

/** Requires the companion atomic RPC migration to be applied in Supabase. */
export async function recordFreeQuotaUsageWithLimit(database, { userId, streamId, seconds, nowMs = Date.now() }) {
  const { data: profile, error: profileError } = await database.from('profiles')
    .select('role, paid_plan_tier, paid_plan_expires_at, subscription_tier, plan_tier, subscription_status, expires_at')
    .eq('id', userId).maybeSingle();
  if (profileError) throw profileError;
  if (!profile) throw new Error('Could not verify Free quota entitlement.');
  if (profile.role === 'admin' || profile.role === 'super_admin' || getEffectiveQuotaTier(profile, nowMs) !== 'free') {
    return { paid: true, tracked: false, exhausted: false };
  }
  if (profile?.free_plan_claimed && isFreeTrialExpired(profile, nowMs)) {
    return { tracked: false, exhausted: true, expired: true, used_seconds: 0, remaining_seconds: 0 };
  }
  const { data, error } = await database.rpc('record_free_stream_usage_event', {
    p_user_id: userId,
    p_stream_id: streamId || null,
    p_seconds: Math.max(0, Math.floor(Number(seconds) || 0)),
    p_window_start: new Date(nowMs - FREE_STREAM_WINDOW_MS).toISOString(),
    p_max_seconds: FREE_STREAM_LIMIT_SECONDS,
  });
  if (error) throw error;
  return (Array.isArray(data) ? data[0] : data) || { tracked: false, exhausted: false };
}

/** Kept for callers that need a serial accumulator; `consumeSeconds` is backed by the rolling-event RPC. */
export function createFreeStreamQuota({ consumeSeconds, stop }) {
  let pendingSeconds = 0;
  let flushPromise = null;
  let stopped = false;
  let exhausted = false;
  const flush = () => {
    if (flushPromise) return flushPromise;
    flushPromise = (async () => {
      while (pendingSeconds > 0 && !exhausted && !stopped) {
        const seconds = pendingSeconds;
        pendingSeconds = 0;
        let result;
        try { result = await consumeSeconds(seconds); } catch (error) { pendingSeconds += seconds; throw error; }
        if (result?.expired) {
          stopped = true;
          exhausted = true;
          pendingSeconds = 0;
          await stop(FREE_TRIAL_EXPIRED_REASON);
          break;
        }
        if (result?.paid || (result?.tracked === false && result?.exhausted !== true)) {
          stopped = true;
          pendingSeconds = 0;
          break;
        }
        if (result?.tracked === false && result?.exhausted === true) {
          stopped = true;
          exhausted = true;
          await stop(FREE_QUOTA_EXHAUSTED_REASON);
          break;
        }
        if (result?.exhausted === true || Number(result?.remaining_seconds) <= 0
          || Number(result?.used_seconds) >= FREE_STREAM_LIMIT_SECONDS) {
          stopped = true;
          exhausted = true;
          pendingSeconds = 0;
          await stop(FREE_QUOTA_EXHAUSTED_REASON);
        }
      }
    })().finally(() => { flushPromise = null; });
    return flushPromise;
  };
  return {
    addSeconds(seconds) {
      if (stopped) return Promise.resolve();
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