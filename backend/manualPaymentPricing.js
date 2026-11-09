import { getTierConfig } from './planCatalog.js';
import { validateCouponForPurchase } from './couponValidation.js';

/** Resolve all manual-payment amounts from server-owned plan and coupon data. */
export async function resolveManualPaymentPricing({ planTier, couponCode, buyerUserId }, {
  getTierConfigForPurchase = getTierConfig,
  validateCoupon = validateCouponForPurchase,
} = {}) {
  const basePrice = Number(getTierConfigForPurchase(planTier)?.price_bdt);
  if (!Number.isFinite(basePrice) || basePrice < 0) {
    return { ok: false, status: 400, error: 'A valid payment plan is required.' };
  }

  let discountBdt = 0;
  let normalizedCode = null;
  if (couponCode !== undefined) {
    const coupon = await validateCoupon({
      code: couponCode,
      planTier,
      buyerUserId,
      basePrice,
    });
    if (!coupon.ok) return coupon;
    discountBdt = Math.min(basePrice, coupon.discountBdt);
    normalizedCode = coupon.code;
  }

  return {
    ok: true,
    basePrice,
    discountBdt,
    amountBdt: Math.max(0, basePrice - discountBdt),
    couponCode: normalizedCode,
  };
}
