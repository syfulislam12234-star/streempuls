import { supabase } from './supabase.js';

const INVALID_COUPON = 'Invalid or unavailable coupon code.';
const MISSING_CREATOR_TABLE_CODES = new Set(['42P01', 'PGRST205']);
const VALID_TIERS = new Set(['free', 'basic', 'pro', 'business']);

function normalizeTier(value) {
  const tier = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (tier === 'starter') return 'free';
  return VALID_TIERS.has(tier) ? tier : null;
}

function isExpired(record) {
  if (!record?.valid_until) return false;
  const expiresAt = Date.parse(record.valid_until);
  return !Number.isFinite(expiresAt) || expiresAt <= Date.now();
}

function isExhausted(used, maximum) {
  const maxUses = Number(maximum || 0);
  return !Number.isFinite(maxUses) || maxUses < 0 || Number(used || 0) >= maxUses;
}

function buildDiscount({ basePrice, discountType, discountValue }) {
  const value = Number(discountValue);
  if (!Number.isFinite(basePrice) || basePrice < 0 || !Number.isFinite(value) || value <= 0) return null;

  const discountBdt = discountType === 'percent'
    ? Math.min(basePrice, Math.round((basePrice * Math.min(value, 100)) / 100))
    : discountType === 'fixed_bdt'
      ? Math.min(basePrice, value)
      : null;
  if (discountBdt === null) return null;
  return {
    discountBdt,
    discountPercent: basePrice > 0
      ? (discountType === 'percent' ? Math.min(value, 100) : Math.round((discountBdt / basePrice) * 100))
      : 0,
  };
}

/**
 * Validate one creator promo code or coupons-table code for a purchase.
 * All code-specific failures intentionally share the same response.
 */
export async function validateCouponForPurchase({ code, planTier, buyerUserId, basePrice }, { database = supabase } = {}) {
  const cleanCode = typeof code === 'string' ? code.trim().toUpperCase() : '';
  const normalizedTier = normalizeTier(planTier);
  if (!cleanCode || !normalizedTier || !Number.isFinite(Number(basePrice)) || Number(basePrice) < 0) {
    return { ok: false, status: 400, error: INVALID_COUPON };
  }

  let creatorPromo = null;
  const { data: creatorData, error: creatorLookupError } = await database
    .from('creator_promo_codes')
    .select('*')
    .eq('code', cleanCode)
    .maybeSingle();
  if (creatorLookupError && !MISSING_CREATOR_TABLE_CODES.has(creatorLookupError.code)) {
    throw creatorLookupError;
  }
  if (!creatorLookupError) creatorPromo = creatorData;

  if (creatorPromo) {
    if (!creatorPromo.is_active
      || isExhausted(creatorPromo.usage_count, creatorPromo.max_uses)
      || isExpired(creatorPromo)
      || (buyerUserId && creatorPromo.creator_id === buyerUserId)) {
      return { ok: false, status: 400, error: INVALID_COUPON };
    }

    if (creatorPromo.creator_id) {
      const { data: creator, error } = await database
        .from('profiles')
        .select('subscription_tier,subscription_status')
        .eq('id', creatorPromo.creator_id)
        .maybeSingle();
      if (error) throw error;
      const creatorStatus = String(creator?.subscription_status || '').trim().toLowerCase();
      const creatorTier = normalizeTier(creator?.subscription_tier);
      if (creator && (!['active', 'paid'].includes(creatorStatus) || creatorTier === 'free')) {
        return { ok: false, status: 400, error: INVALID_COUPON };
      }
    }

    const discount = buildDiscount({
      basePrice: Number(basePrice),
      discountType: 'percent',
      discountValue: creatorPromo.discount_percent,
    });
    if (!discount || discount.discountBdt <= 0) return { ok: false, status: 400, error: INVALID_COUPON };
    return {
      ok: true,
      ...discount,
      code: creatorPromo.code,
      discountType: 'percent',
      discountValue: Number(creatorPromo.discount_percent),
      creatorId: creatorPromo.creator_id || null,
      creatorName: creatorPromo.creator_name || null,
      rewardBdt: Number(creatorPromo.reward_bdt_per_use) || 0,
    };
  }

  const { data: coupon, error: couponLookupError } = await database
    .from('coupons')
    .select('*')
    .eq('code', cleanCode)
    .maybeSingle();
  if (couponLookupError) throw couponLookupError;
  if (!coupon || !coupon.is_active
    || isExhausted(coupon.times_used, coupon.max_uses)
    || isExpired(coupon)
    || (Array.isArray(coupon.applicable_tiers)
      && !coupon.applicable_tiers.map(normalizeTier).includes(normalizedTier))) {
    return { ok: false, status: 400, error: INVALID_COUPON };
  }

  const discount = buildDiscount({
    basePrice: Number(basePrice),
    discountType: coupon.discount_type,
    discountValue: coupon.discount_value,
  });
  if (!discount || discount.discountBdt <= 0) return { ok: false, status: 400, error: INVALID_COUPON };
  return {
    ok: true,
    ...discount,
    code: coupon.code,
    discountType: coupon.discount_type,
    discountValue: Number(coupon.discount_value),
    creatorId: null,
    creatorName: null,
    rewardBdt: 0,
  };
}
