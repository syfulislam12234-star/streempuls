const PAID_TIERS = new Set(['weekly', 'basic', 'pro', 'business']);

function normalizeTier(value) {
  const tier = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return PAID_TIERS.has(tier) ? tier : null;
}

function parseDate(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1_000_000_000_000 ? value * 1000 : value;
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  const numericValue = Number(value);
  if (Number.isFinite(numericValue) && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    return numericValue < 1_000_000_000_000 ? numericValue * 1000 : numericValue;
  }
  const text = value.trim();
  const normalized = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(text)
    ? `${text.replace(' ', 'T')}Z`
    : text;
  const time = Date.parse(normalized);
  return Number.isFinite(time) ? time : null;
}

export function getSubscriptionPeriodEnd(profile) {
  const values = [profile?.current_period_end, profile?.paid_plan_expires_at, profile?.expires_at];
  const expiries = values.map(parseDate).filter((time) => time !== null);
  return expiries[0] ?? null;
}

export function isSubscriptionExpired(profile, now = Date.now()) {
  const periodEnd = getSubscriptionPeriodEnd(profile);
  if ([profile?.subscription_status, profile?.status].some((status) => String(status || '').trim().toLowerCase() === 'expired')) {
    return periodEnd === null || periodEnd <= now;
  }
  return periodEnd !== null && periodEnd <= now;
}

function parseFutureDate(value, now) {
  const time = parseDate(value);
  return time !== null && time > now ? time : null;
}

/**
 * Returns the paid entitlement that must remain in force for this profile.
 *
 * `paid_plan_*` is deliberately separate from the currently displayed plan:
 * it keeps a transient fallback or stale client write from destroying the
 * purchased plan before its already-paid expiry date.
 */
export function getActivePaidPlanLock(profile, now = Date.now()) {
  const retainedTier = normalizeTier(profile?.paid_plan_tier);
  const retainedExpiry = parseFutureDate(profile?.paid_plan_expires_at, now);
  if (retainedTier && retainedExpiry) {
    return { tier: retainedTier, expiresAt: retainedExpiry };
  }

  // Existing paid subscriptions created before paid_plan_* was introduced
  // remain protected as soon as they are read or changed.
  const currentTier = normalizeTier(profile?.subscription_tier)
    || normalizeTier(profile?.plan_tier);
  const statuses = [profile?.subscription_status, profile?.status].map((value) => String(value || '').trim().toLowerCase());
  const currentExpiry = getSubscriptionPeriodEnd(profile);
  if (currentTier && statuses.some((status) => ['active', 'paid', 'expired'].includes(status)) && currentExpiry) {
    return currentExpiry > now ? { tier: currentTier, expiresAt: currentExpiry } : null;
  }

  return null;
}

export function isPaidPlanTier(tier) {
  return normalizeTier(tier) !== null;
}
