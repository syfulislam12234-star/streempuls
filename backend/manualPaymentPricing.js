import { getTierConfig } from './planCatalog.js';
import { validateCouponForPurchase } from './couponValidation.js';

const FIXED_COUPON_DISCOUNTS = Object.freeze({ basic: 100, pro: 150 });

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
  // Business pricing deliberately does not accept coupons. Avoid even
  // looking one up so a supplied code cannot affect the checkout outcome.
  if (couponCode !== undefined && planTier !== 'business') {
    const coupon = await validateCoupon({
      code: couponCode,
      planTier,
      buyerUserId,
      basePrice,
    });
    if (!coupon.ok) return coupon;
    discountBdt = planTier === 'business'
      ? 0
      : coupon.isCreatorPromo
        ? Math.min(basePrice, Number(coupon.discountBdt) || 0)
        : Math.min(basePrice, FIXED_COUPON_DISCOUNTS[planTier]);
    normalizedCode = String(coupon.code).trim().toUpperCase();
  }

  return {
    ok: true,
    basePrice,
    originalPrice: basePrice,
    discountBdt,
    discountAmount: discountBdt,
    amountBdt: Math.max(0, basePrice - discountBdt),
    paidAmount: Math.max(0, basePrice - discountBdt),
    couponCode: normalizedCode,
  };
}

export function getManualPaymentPricingColumns(pricing) {
  return {
    amount_bdt: pricing.amountBdt,
    paid_amount: pricing.paidAmount,
    original_price: pricing.originalPrice,
    discount_bdt: pricing.discountBdt,
    discount_amount: pricing.discountAmount,
    coupon_code: pricing.couponCode,
  };
}
