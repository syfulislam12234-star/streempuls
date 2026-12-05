import { getTierConfig } from './planCatalog.js';
import { validateCouponForPurchase } from './couponValidation.js';

const FIXED_COUPON_DISCOUNTS = Object.freeze({ basic: 100, pro: 150 });
const SALE_DISCOUNT_PERCENT = 33;

function calculateDiscountedPrice(originalPrice) {
  return Math.round(originalPrice * ((100 - SALE_DISCOUNT_PERCENT) / 100));
}

/** Resolve all manual-payment amounts from server-owned plan and coupon data. */
export async function resolveManualPaymentPricing({ planTier, couponCode, buyerUserId }, {
  getTierConfigForPurchase = getTierConfig,
  validateCoupon = validateCouponForPurchase,
} = {}) {
  const plan = getTierConfigForPurchase(planTier);
  const originalPrice = Number(plan?.price_bdt);
  if (!Number.isFinite(originalPrice) || originalPrice < 0) {
    return { ok: false, status: 400, error: 'A valid payment plan is required.' };
  }
  // The catalog owns the sale price. Do not accept a browser-supplied amount,
  // even when a coupon is also present.
  const discountedPrice = Number.isFinite(Number(plan?.discounted_price))
    ? Number(plan.discounted_price)
    : planTier === 'weekly' ? originalPrice : calculateDiscountedPrice(originalPrice);
  const basePrice = Math.max(0, discountedPrice);
  const planDiscountBdt = Math.max(0, originalPrice - basePrice);

  let couponDiscountBdt = 0;
  let normalizedCode = null;
  // Business pricing deliberately does not accept coupons. Avoid even
  // looking one up so a supplied code cannot affect the checkout outcome.
  if (couponCode !== undefined && planTier !== 'business' && planTier !== 'weekly') {
    const coupon = await validateCoupon({
      code: couponCode,
      planTier,
      buyerUserId,
      basePrice,
    });
    if (!coupon.ok) return coupon;
    couponDiscountBdt = planTier === 'business'
      ? 0
      : coupon.isCreatorPromo
        ? Math.min(basePrice, Number(coupon.discountBdt) || 0)
        : Math.min(basePrice, FIXED_COUPON_DISCOUNTS[planTier]);
    normalizedCode = String(coupon.code).trim().toUpperCase();
  }

  const amountBdt = Math.max(0, basePrice - couponDiscountBdt);
  const discountBdt = Math.max(0, originalPrice - amountBdt);

  return {
    ok: true,
    basePrice,
    originalPrice,
    discountedPrice: basePrice,
    planDiscountBdt,
    couponDiscountBdt,
    discountBdt,
    discountAmount: discountBdt,
    amountBdt,
    paidAmount: amountBdt,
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
