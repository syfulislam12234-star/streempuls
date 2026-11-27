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
  assert.equal(getTierConfig('free').hour_limit, 3);
  assert.equal(getTierConfig('pro').price_bdt, 3500);
  assert.deepEqual(
    ['basic', 'pro', 'business'].map((tier) => getDiscountedPrice(tier)),
    [804, 2345, 5360],
  );
  assert.deepEqual(
    ['free', 'basic', 'pro', 'business'].map((tier) => {
      const { max_height, max_bitrate_kbps } = getTierConfig(tier);
      return [max_height, max_bitrate_kbps];
    }),
    [[720, 4000], [1080, 6000], [1080, 8000], [1080, 8000]],
  );
  assert.equal(DEFAULT_PLAN_CATALOG.length, 4);
  assert.equal(DEFAULT_PLAN_CATALOG.find((plan) => plan.tier === 'free').is_active, false);
  const planText = DEFAULT_PLAN_CATALOG.map((plan) => [plan.price_note, ...plan.features].join(' ')).join(' ');
  assert.doesNotMatch(planText, /2K|QHD/i);
  assert.match(DEFAULT_PLAN_CATALOG[1].price_note, /6 Mbps/);
  assert.match(DEFAULT_PLAN_CATALOG[2].price_note, /8 Mbps/);
  assert.match(DEFAULT_PLAN_CATALOG[3].price_note, /1080p only.*8 Mbps/);
});

test('tier config merges catalog values over defaults', async () => {
  const client = {
    from() {
      return {
        select() { return this; },
        eq() { return this; },
        order: async () => ({
          data: [{
            ...DEFAULT_PLAN_CATALOG[2],
            price_bdt: 3750,
            channel_limit: 4,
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
    max_height: 1080,
    max_bitrate_kbps: 8000,
    has_watermark: false,
    is_brand_free: true,
    price_bdt: 3750,
  });
  assert.equal(getDiscountedPrice('pro'), 2513);
});
