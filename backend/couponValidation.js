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
  if (maximum === undefined || maximum === null || maximum === '') return false;
  const maxUses = Number(maximum || 0);
  return Number.isFinite(maxUses) && maxUses > 0 && Number(used || 0) >= maxUses;
}

function fixedDiscountForTier(planTier, basePrice) {
  if (!Number.isFinite(basePrice) || basePrice < 0) return null;
  if (planTier === 'basic') return Math.min(basePrice, 100);
  if (planTier === 'pro') return Math.min(basePrice, 150);
  return null;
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
    const discountValue = Number(creatorPromo.discount_percentage ?? creatorPromo.discount_percent);
    const commissionPercentage = Number(creatorPromo.commission_percentage ?? creatorPromo.commission_amount);
    const discountPercentage = normalizedTier === 'business'
      ? 0
      : Number.isFinite(discountValue) ? Math.min(100, Math.max(0, discountValue)) : 0;
    const normalizedCommission = Number.isFinite(commissionPercentage)
      ? Math.max(0, commissionPercentage)
      : 0;
    const discountBdt = Math.round((Number(basePrice) * discountPercentage) / 100);
    const commissionBdt = Math.round((Number(basePrice) * normalizedCommission) / 100);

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

    return {
      ok: true,
      discountBdt,
      code: creatorPromo.code,
      discountType: 'percent',
      discountValue: discountPercentage,
      discountPercent: discountPercentage,
      commissionPercentage: normalizedCommission,
      commissionBdt,
      isCreatorPromo: true,
      creatorId: creatorPromo.creator_id || creatorPromo.user_id || null,
      creatorName: creatorPromo.creator_name || null,
      rewardBdt: commissionBdt,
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

  const discountBdt = fixedDiscountForTier(normalizedTier, Number(basePrice));
  if (discountBdt === null || discountBdt === 0) return { ok: false, status: 400, error: INVALID_COUPON };

  return {
    ok: true,
    discountBdt,
    code: coupon.code,
    discountType: 'fixed_bdt',
    discountValue: discountBdt,
    discountPercent: Math.round((discountBdt / Number(basePrice)) * 100),
    commissionPercentage: 0,
    commissionBdt: 0,
    isCreatorPromo: false,
    creatorId: null,
    creatorName: null,
    rewardBdt: 0,
  };
}
