const PAID_TIERS = new Set(['basic', 'pro', 'business']);

function normalizeTier(value) {
  const tier = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return PAID_TIERS.has(tier) ? tier : null;
}

function parseFutureDate(value, now) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) && time > now ? time : null;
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
  const status = typeof profile?.subscription_status === 'string'
    ? profile.subscription_status.trim().toLowerCase()
    : '';
  const currentExpiry = parseFutureDate(profile?.expires_at, now);
  if (currentTier && ['active', 'paid'].includes(status) && currentExpiry) {
    return { tier: currentTier, expiresAt: currentExpiry };
  }

  return null;
}

export function isPaidPlanTier(tier) {
  return normalizeTier(tier) !== null;
}
