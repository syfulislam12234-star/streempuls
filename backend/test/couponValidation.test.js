import assert from 'node:assert/strict';
import test from 'node:test';
import { validateCouponForPurchase } from '../couponValidation.js';
import { getManualPaymentPricingColumns, resolveManualPaymentPricing } from '../manualPaymentPricing.js';

class FakeQuery {
  constructor(database, table) {
    this.database = database;
    this.table = table;
    this.filters = [];
  }
  select() { return this; }
  eq(column, value) { this.filters.push([column, value]); return this; }
  async maybeSingle() {
    if (this.database.errors[this.table]) return { data: null, error: this.database.errors[this.table] };
    const row = (this.database.tables[this.table] || []).find((item) => this.filters.every(([key, value]) => item[key] === value));
    return { data: row ? { ...row } : null, error: null };
  }
}

class FakeDatabase {
  constructor(tables = {}, errors = {}) { this.tables = tables; this.errors = errors; }
  from(table) { return new FakeQuery(this, table); }
}

const missingCreatorTable = { code: '42P01', message: 'table missing in this test fixture' };

function couponDatabase(overrides = {}) {
  return new FakeDatabase({
    coupons: [{
      code: 'SAVE20',
      is_active: true,
      discount_type: 'percent',
      discount_value: 20,
      times_used: 2,
      max_uses: 10,
      valid_until: null,
      applicable_tiers: ['basic', 'pro', 'business'],
      ...overrides,
    }],
  }, { creator_promo_codes: missingCreatorTable });
}

test('manual payment uses the configured payable price for every paid tier', async () => {
  const cases = [
    ['weekly', 300, 300],
    ['basic', 1200, 800],
    ['pro', 3500, 2345],
    ['business', 8000, 5360],
  ];

  for (const [planTier, originalPrice, discountedPrice] of cases) {
    const pricing = await resolveManualPaymentPricing({ planTier }, {
      getTierConfigForPurchase: () => ({ price_bdt: originalPrice, discounted_price_bdt: discountedPrice }),
    });
    assert.equal(pricing.originalPrice, originalPrice);
    assert.equal(pricing.discountedPrice, discountedPrice);
    assert.equal(pricing.amountBdt, discountedPrice);
    assert.equal(pricing.paidAmount, discountedPrice);
  }
});

test('weekly manual payment charges exactly 300 BDT without coupon or sale discount', async () => {
  const pricing = await resolveManualPaymentPricing({ planTier: 'weekly', couponCode: 'IGNORED' }, {
    getTierConfigForPurchase: () => ({ price_bdt: 300 }),
    validateCoupon: async () => ({ ok: false, status: 400, error: 'Weekly must not validate coupons' }),
  });

  assert.equal(pricing.ok, true);
  assert.equal(pricing.originalPrice, 300);
  assert.equal(pricing.discountedPrice, 300);
  assert.equal(pricing.amountBdt, 300);
});

test('manual payment pricing ignores client amounts and applies the fixed Basic coupon discount', async () => {
  let validationArgs;
  const pricing = await resolveManualPaymentPricing({
    planTier: 'basic',
    couponCode: 'SAVE20',
    buyerUserId: 'buyer-1',
    amountBdt: 1,
    discountBdt: 1199,
  }, {
    getTierConfigForPurchase: (tier) => {
      assert.equal(tier, 'basic');
      return { price_bdt: 1200, discounted_price_bdt: 800 };
    },
    validateCoupon: async (args) => {
      validationArgs = args;
      return validateCouponForPurchase(args, { database: couponDatabase() });
    },
  });

  assert.deepEqual(validationArgs, {
    code: 'SAVE20', planTier: 'basic', buyerUserId: 'buyer-1', basePrice: 800,
  });
  assert.deepEqual(pricing, {
    ok: true,
    basePrice: 800,
    originalPrice: 1200,
    discountedPrice: 800,
    planDiscountBdt: 400,
    couponDiscountBdt: 100,
    discountBdt: 500,
    discountAmount: 500,
    amountBdt: 700,
    paidAmount: 700,
    couponCode: 'SAVE20',
  });
  assert.deepEqual(getManualPaymentPricingColumns(pricing), {
    amount_bdt: 700,
    paid_amount: 700,
    original_price: 1200,
    discount_bdt: 500,
    discount_amount: 500,
    coupon_code: 'SAVE20',
  });
});

test('Pro coupons always discount a fixed 150 BDT regardless of coupon percentage', async () => {
  const pricing = await resolveManualPaymentPricing({
    planTier: 'pro',
    couponCode: 'SAVE20',
    buyerUserId: 'buyer-1',
  }, {
    getTierConfigForPurchase: () => ({ price_bdt: 3500, discounted_price_bdt: 2345 }),
    validateCoupon: (args) => validateCouponForPurchase(args, { database: couponDatabase() }),
  });

  assert.deepEqual(pricing, {
    ok: true,
    basePrice: 2345,
    originalPrice: 3500,
    discountedPrice: 2345,
    planDiscountBdt: 1155,
    couponDiscountBdt: 150,
    discountBdt: 1305,
    discountAmount: 1305,
    amountBdt: 2195,
    paidAmount: 2195,
    couponCode: 'SAVE20',
  });
});

test('Business ignores supplied coupons while retaining the plan sale discount', async () => {
  let validationCalls = 0;
  const pricing = await resolveManualPaymentPricing({
    planTier: 'business',
    couponCode: 'SAVE20',
    amountBdt: 1,
    discountBdt: 7999,
  }, {
    getTierConfigForPurchase: () => ({ price_bdt: 8000, discounted_price_bdt: 5360 }),
    validateCoupon: async () => { validationCalls++; throw new Error('Business coupons must not be validated.'); },
  });

  assert.equal(validationCalls, 0);
  assert.deepEqual(pricing, {
    ok: true,
    basePrice: 5360,
    originalPrice: 8000,
    discountedPrice: 5360,
    planDiscountBdt: 2640,
    couponDiscountBdt: 0,
    discountBdt: 2640,
    discountAmount: 2640,
    amountBdt: 5360,
    paidAmount: 5360,
    couponCode: null,
  });
});

test('coupon validation yields the same flat discount for Basic and Pro', async () => {
  const basic = await validateCouponForPurchase({ code: 'SAVE20', planTier: 'basic', basePrice: 1200 }, { database: couponDatabase() });
  const pro = await validateCouponForPurchase({ code: 'SAVE20', planTier: 'pro', basePrice: 4000 }, { database: couponDatabase() });
  const business = await validateCouponForPurchase({ code: 'SAVE20', planTier: 'business', basePrice: 8000 }, { database: couponDatabase() });

  assert.equal(basic.discountBdt, 100);
  assert.equal(pro.discountBdt, 150);
  assert.equal(Object.hasOwn(basic, 'discountPercent'), false);
  assert.equal(business.ok, false);
});

test('creator referral percentages drive Basic and Pro discount and commission calculations', async () => {
  const database = new FakeDatabase({
    creator_promo_codes: [{
      code: 'RATE833', creator_id: 'creator-1', is_active: true,
      discount_percentage: 8.33, commission_amount: 8.33,
    }],
  });
  const basic = await validateCouponForPurchase({ code: 'RATE833', planTier: 'basic', basePrice: 1200 }, { database });
  const pro = await validateCouponForPurchase({ code: 'RATE833', planTier: 'pro', basePrice: 4000 }, { database });

  assert.equal(basic.discountPercent, 8.33);
  assert.equal(basic.discountBdt, 100);
  assert.equal(basic.commissionPercentage, 8.33);
  assert.equal(basic.commissionBdt, 100);
  assert.equal(pro.discountBdt, 333);
  assert.equal(pro.commissionBdt, 333);
});

test('creator referral gives Business 0% buyer discount but calculates commission on plan price', async () => {
  const database = new FakeDatabase({
    creator_promo_codes: [{
      code: 'BUSINESSRATE', creator_id: 'creator-1', is_active: true,
      discount_percentage: 8.33, commission_percentage: 8.33,
    }],
  });
  const business = await validateCouponForPurchase({
    code: 'BUSINESSRATE', planTier: 'business', basePrice: 8000,
  }, { database });

  assert.equal(business.ok, true);
  assert.equal(business.discountPercent, 0);
  assert.equal(business.discountBdt, 0);
  assert.equal(business.commissionPercentage, 8.33);
  assert.equal(business.commissionBdt, 666);
});

test('manual payment pricing uses the Supabase referral percentage instead of fixed coupon values', async () => {
  const database = new FakeDatabase({
    creator_promo_codes: [{
      code: 'DYNAMICRATE', creator_id: 'creator-1', is_active: true,
      discount_percentage: 8.33, commission_amount: 8.33,
    }],
  });
  const pricing = await resolveManualPaymentPricing({
    planTier: 'basic', couponCode: 'DYNAMICRATE', buyerUserId: 'buyer-1',
  }, {
    getTierConfigForPurchase: () => ({ price_bdt: 1200, discounted_price_bdt: 800 }),
    validateCoupon: (args) => validateCouponForPurchase(args, { database }),
  });

  assert.equal(pricing.ok, true);
  assert.equal(pricing.couponDiscountBdt, 67);
  assert.equal(pricing.discountBdt, 467);
  assert.equal(pricing.amountBdt, 733);
});

test('manual payment pricing rejects invalid coupons without accepting client amounts', async () => {
  const pricing = await resolveManualPaymentPricing({
    planTier: 'basic',
    couponCode: 'NOPE',
    amountBdt: 1,
    discountBdt: 1199,
  }, {
    getTierConfigForPurchase: () => ({ price_bdt: 1200 }),
    validateCoupon: (args) => validateCouponForPurchase(args, { database: couponDatabase() }),
  });

  assert.deepEqual(pricing, {
    ok: false,
    status: 400,
    error: 'Invalid or unavailable coupon code.',
  });
});

test('creator promo self-referrals are rejected with the same generic invalid-code result', async () => {
  const database = new FakeDatabase({
    creator_promo_codes: [{
      code: 'OWNREF', creator_id: 'buyer-1', is_active: true, usage_count: 0,
      max_uses: 10, discount_percent: 15,
    }],
  });
  const result = await validateCouponForPurchase({
    code: 'ownref', planTier: 'pro', buyerUserId: 'buyer-1', basePrice: 4000,
  }, { database });

  assert.deepEqual(result, { ok: false, status: 400, error: 'Invalid or unavailable coupon code.' });
});

test('unknown and inactive coupon codes return the same generic response', async () => {
  const unknown = await validateCouponForPurchase({
    code: 'UNKNOWN', planTier: 'pro', basePrice: 4000,
  }, { database: couponDatabase() });
  const inactive = await validateCouponForPurchase({
    code: 'SAVE20', planTier: 'pro', basePrice: 4000,
  }, { database: couponDatabase({ is_active: false }) });
  assert.deepEqual(unknown, inactive);
});

test('usage cap, expiration, and tier mismatch all reject with one generic error', async () => {
  const cases = [
    couponDatabase({ times_used: 10, max_uses: 10 }),
    couponDatabase({ valid_until: new Date(Date.now() - 60_000).toISOString() }),
    couponDatabase({ applicable_tiers: ['business'] }),
  ];
  for (const database of cases) {
    const result = await validateCouponForPurchase({
      code: 'SAVE20', planTier: 'basic', basePrice: 1200,
    }, { database });
    assert.deepEqual(result, { ok: false, status: 400, error: 'Invalid or unavailable coupon code.' });
  }
});
