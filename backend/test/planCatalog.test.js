import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_PLAN_CATALOG,
  getDiscountedPrice,
  getTierConfig,
  loadPlanCatalog,
} from '../planCatalog.js';

const failingClient = {
  from() {
    return {
      select() { return this; },
      eq() { return this; },
      order: async () => ({ data: null, error: new Error('catalog unavailable') }),
    };
  },
};

test('plan catalog keeps defaults when Supabase is unavailable', async () => {
  await loadPlanCatalog(failingClient);
  assert.equal(getTierConfig('free').hour_limit, 1);
  assert.equal(getTierConfig('free').max_stream_seconds, 3600);
  assert.equal(getTierConfig('weekly').duration_days, 7);
  assert.equal(getTierConfig('weekly').price_bdt, 300);
  assert.equal(getDiscountedPrice('weekly'), 300);
  assert.equal(getTierConfig('pro').price_bdt, 3500);
  const expectedStorageByTier = { free: 2, weekly: 5, basic: 10, pro: 30, business: 50 };
  for (const [tier, storageLimitGb] of Object.entries(expectedStorageByTier)) {
    assert.equal(getTierConfig(tier).storage_limit_gb, storageLimitGb, `${tier} storage quota`);
    assert.equal(getTierConfig(tier).max_storage_gb, storageLimitGb, `${tier} legacy storage quota`);
    assert.ok(DEFAULT_PLAN_CATALOG.find((plan) => plan.tier === tier).features.some((feature) => feature.includes(`${storageLimitGb} GB`) && /storage/i.test(feature)), `${tier} storage feature`);
  }
  assert.equal(getTierConfig('starter').storage_limit_gb, 10, 'starter alias uses Basic storage quota');
  assert.deepEqual(
    ['basic', 'pro', 'business'].map((tier) => getDiscountedPrice(tier)),
    [800, 2345, 5360],
  );
  assert.deepEqual(
    ['free', 'weekly', 'basic', 'pro', 'business'].map((tier) => {
      const { max_height, max_bitrate_kbps } = getTierConfig(tier);
      return [max_height, max_bitrate_kbps];
    }),
    [[720, 4000], [1080, 6000], [1080, 6000], [1080, 8000], [1080, 8000]],
  );
  assert.equal(DEFAULT_PLAN_CATALOG.length, 5);
  assert.equal(DEFAULT_PLAN_CATALOG.find((plan) => plan.tier === 'free').is_active, true);
  assert.equal(DEFAULT_PLAN_CATALOG.find((plan) => plan.tier === 'weekly').duration_days, 7);
  const planText = DEFAULT_PLAN_CATALOG.map((plan) => [plan.price_note, ...plan.features].join(' ')).join(' ');
  assert.doesNotMatch(planText, /2K|QHD/i);
  assert.doesNotMatch(planText, /Mbps/i);
  assert.doesNotMatch(planText, /\bchannels?\b/i);
  assert.match(DEFAULT_PLAN_CATALOG[0].features[0], /^1 Stream Slot live broadcast$/);
  assert.match(DEFAULT_PLAN_CATALOG[3].features[0], /^3 Stream Slots live broadcast$/);
  assert.match(DEFAULT_PLAN_CATALOG[4].features[0], /^5 Stream Slots live broadcast$/);
});

test('plan catalog keeps defaults when no active visible plans are configured', async () => {
  const emptyClient = {
    from() {
      return {
        select() { return this; },
        eq() { return this; },
        order: async () => ({ data: [], error: null }),
      };
    },
  };

  const plans = await loadPlanCatalog(emptyClient);
  assert.equal(plans.length, DEFAULT_PLAN_CATALOG.length);
  assert.ok(plans.some((plan) => plan.is_active), 'default plans remain available');
});

test('tier config merges catalog values over defaults', async () => {
  const client = {
    from() {
      return {
        select() { return this; },
        eq() { return this; },
        order: async () => ({
          data: [{
            ...DEFAULT_PLAN_CATALOG[3],
            price_bdt: 3750,
            discounted_price_bdt: 2513,
            channel_limit: 4,
            max_stream_seconds: null,
            features: ['Updated feature'],
          }],
          error: null,
        }),
      };
    },
  };

  await loadPlanCatalog(client);
  assert.deepEqual(getTierConfig('pro'), {
    channel_limit: 4,
    video_limit: 3,
    duration_days: 30,
    hour_limit: null,
    max_stream_seconds: null,
    max_height: 1080,
    max_bitrate_kbps: 8000,
    storage_limit_gb: 30,
    max_storage_gb: 30,
    has_watermark: false,
    is_brand_free: true,
    price_bdt: 3750,
  });
  assert.equal(getDiscountedPrice('pro'), 2513);
});
