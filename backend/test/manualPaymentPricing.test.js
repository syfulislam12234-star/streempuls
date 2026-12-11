import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveManualPaymentPricing } from '../manualPaymentPricing.js';

const prices = {
  weekly: [300, 300],
  basic: [1200, 800],
  pro: [3500, 2345],
  business: [8000, 5360],
};

test('manual checkout uses the catalog payable price without applying another sale discount', async () => {
  for (const [planTier, [price_bdt, discounted_price_bdt]] of Object.entries(prices)) {
    const result = await resolveManualPaymentPricing({ planTier }, {
      getTierConfigForPurchase: () => ({ price_bdt, discounted_price_bdt }),
    });
    assert.equal(result.ok, true, planTier);
    assert.equal(result.originalPrice, price_bdt, `${planTier} list price`);
    assert.equal(result.amountBdt, discounted_price_bdt, `${planTier} final price`);
  }
});

test('free tier remains zero priced in the plan catalog', async () => {
  const result = await resolveManualPaymentPricing({ planTier: 'free' }, {
    getTierConfigForPurchase: () => ({ price_bdt: 0, discounted_price_bdt: 0 }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.amountBdt, 0);
});

test('manual checkout subtracts only an explicitly validated coupon from the payable price', async () => {
  const result = await resolveManualPaymentPricing({ planTier: 'basic', couponCode: 'SAVE' }, {
    getTierConfigForPurchase: () => ({ price_bdt: 1200, discounted_price_bdt: 800 }),
    validateCoupon: async ({ basePrice }) => {
      assert.equal(basePrice, 800);
      return { ok: true, code: 'SAVE', isCreatorPromo: true, discountBdt: 100 };
    },
  });
  assert.equal(result.amountBdt, 700);
  assert.equal(result.couponDiscountBdt, 100);
});