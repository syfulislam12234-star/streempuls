import assert from 'node:assert/strict';
import test from 'node:test';
import { validateCouponForPurchase } from '../couponValidation.js';
import { resolveManualPaymentPricing } from '../manualPaymentPricing.js';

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

test('manual payment pricing ignores client amounts and computes coupon discount from server plan price', async () => {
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
      return { price_bdt: 1200 };
    },
    validateCoupon: async (args) => {
      validationArgs = args;
      return validateCouponForPurchase(args, { database: couponDatabase() });
    },
  });

  assert.deepEqual(validationArgs, {
    code: 'SAVE20', planTier: 'basic', buyerUserId: 'buyer-1', basePrice: 1200,
  });
  assert.deepEqual(pricing, {
    ok: true,
    basePrice: 1200,
    discountBdt: 240,
    amountBdt: 960,
    couponCode: 'SAVE20',
  });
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
