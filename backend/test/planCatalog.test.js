import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_PLAN_CATALOG,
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
  assert.equal(DEFAULT_PLAN_CATALOG.length, 4);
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
    has_watermark: false,
    is_brand_free: true,
    price_bdt: 3750,
  });
});
