import assert from 'node:assert/strict';
import test from 'node:test';
import { createFreeStreamQuota, inspectFreeQuotaAtWorkerEntry, isFreeQuotaExhausted, loadFreeQuotaProfile } from '../freeStreamQuota.js';

test('clamps a single Free stream reservation to the shared 3600 second lifetime cap', async () => {
  let used = 3598;
  const stops = [];
  const quota = createFreeStreamQuota({
    maxSeconds: 90_000,
    consumeSeconds: async (seconds) => {
      const tracked = Math.min(seconds, 3600 - used);
      used += tracked;
      return { tracked: true, used_seconds: used, exhausted: used >= 3600 };
    },
    stop: async (reason) => stops.push(reason),
  });

  await quota.addSeconds(6000);
  assert.equal(used, 3600);
  assert.deepEqual(stops, ['Free lifetime streaming quota exhausted']);
});

test('recognizes an exhausted live profile before a worker starts FFmpeg', () => {
  assert.equal(isFreeQuotaExhausted({ free_seconds_used: 3599 }), false);
  assert.equal(isFreeQuotaExhausted({ free_seconds_used: 3600 }), true);
  assert.equal(isFreeQuotaExhausted({ free_seconds_used: 5000 }), true);
});

test('worker entry blocks exhausted Free profiles but not paid subscriptions', async () => {
  let marked = 0;
  const loadProfile = async () => ({ plan_tier: 'free', free_seconds_used: 3600 });
  const exhausted = await inspectFreeQuotaAtWorkerEntry({
    userId: 'free-user', loadProfile, markExhausted: async () => { marked++; },
  });
  assert.equal(exhausted.exhausted, true);
  assert.equal(marked, 1);

  const paid = await inspectFreeQuotaAtWorkerEntry({
    userId: 'paid-user',
    loadProfile: async () => ({ plan_tier: 'pro', subscription_status: 'active', expires_at: new Date(Date.now() + 86_400_000).toISOString(), free_seconds_used: 9000 }),
    markExhausted: async () => { marked++; },
  });
  assert.equal(paid.free, false);
  assert.equal(paid.exhausted, false);
  assert.equal(marked, 1);
});

test('worker entry recognizes active paid tiers and caps starter accounts', async () => {
  const activePaid = async (plan_tier) => inspectFreeQuotaAtWorkerEntry({
    userId: 'paid-user',
    loadProfile: async () => ({ plan_tier, subscription_status: 'active', expires_at: new Date(Date.now() + 86400000).toISOString(), free_seconds_used: 3600 }),
    markExhausted: async () => assert.fail('Paid plan must not enter Free quota rejection'),
  });
  assert.equal((await activePaid('weekly')).free, false);
  assert.equal((await activePaid('basic')).free, false);
  assert.equal((await activePaid('pro')).free, false);
  assert.equal((await activePaid('business')).free, false);
  const starter = await inspectFreeQuotaAtWorkerEntry({
    userId: 'starter-user',
    loadProfile: async () => ({ plan_tier: 'starter', free_seconds_used: 3600 }),
    markExhausted: async () => {},
  });
  assert.equal(starter.free, true);
  assert.equal(starter.exhausted, true);
});

test('valid paid tenure bypasses Free quota even when the displayed tier is Free', async () => {
  for (const tenure of [
    { subscription_status: 'active', subscription_tier: 'pro', expires_at: new Date(Date.now() + 86_400_000).toISOString() },
    { subscription_status: 'active', subscription_tier: 'pro' },
    { paid_plan_tier: 'pro', paid_plan_expires_at: new Date(Date.now() + 86_400_000).toISOString() },
  ]) {
    const result = await inspectFreeQuotaAtWorkerEntry({
      userId: 'paid-user',
      loadProfile: async () => ({ plan_tier: 'free', free_seconds_used: 3600, ...tenure }),
      markExhausted: async () => assert.fail('A valid paid plan must bypass Free quota'),
    });
    assert.equal(result.free, false);
    assert.equal(result.exhausted, false);
  }
});

test('expired or inactive paid tenure does not bypass Free quota', async () => {
  for (const tenure of [
    { subscription_status: 'expired', expires_at: new Date(Date.now() + 86_400_000).toISOString() },
    { subscription_status: 'cancelled', expires_at: new Date(Date.now() + 86_400_000).toISOString() },
    { subscription_status: 'active', expires_at: new Date(Date.now() - 86_400_000).toISOString() },
  ]) {
    const result = await inspectFreeQuotaAtWorkerEntry({
      userId: 'formerly-paid-user',
      loadProfile: async () => ({ plan_tier: 'pro', free_seconds_used: 3600, ...tenure }),
      markExhausted: async () => {},
    });
    assert.equal(result.free, true);
    assert.equal(result.exhausted, true);
  }
});

test('paid profile expiry values accept SQL timestamps and Unix epochs without masking a future entitlement', async () => {
  const futureEpochSeconds = Math.floor((Date.now() + 86_400_000) / 1000);
  for (const paidExpiry of [
    '2099-12-31 23:59:59',
    futureEpochSeconds,
    String(futureEpochSeconds),
  ]) {
    const result = await inspectFreeQuotaAtWorkerEntry({
      userId: 'paid-user',
      loadProfile: async () => ({
        plan_tier: 'free', subscription_tier: 'pro', subscription_status: 'paid', paid_plan_tier: 'pro',
        expires_at: new Date(Date.now() - 86_400_000).toISOString(), paid_plan_expires_at: paidExpiry,
        free_seconds_used: 3600,
      }),
      markExhausted: async () => assert.fail('Future paid tenure must take precedence over stale expired fields'),
    });
    assert.equal(result.free, false);
    assert.equal(result.exhausted, false);
  }
});

test('worker quota lookup fetches the latest profile tier and lifetime usage', async () => {
  const calls = [];
  const query = {
    select(columns) { calls.push(['select', columns]); return this; },
    eq(column, value) { calls.push(['eq', column, value]); return this; },
    async maybeSingle() { return { data: { plan_tier: 'free', free_seconds_used: 3600 }, error: null }; },
  };
  const profile = await loadFreeQuotaProfile({ from(table) { calls.push(['from', table]); return query; } }, 'owner');
  assert.equal(profile.free_seconds_used, 3600);
  assert.deepEqual(calls.slice(0, 2), [['from', 'profiles'], ['select', 'plan_tier, subscription_tier, free_seconds_used, expires_at, current_period_end, subscription_status, paid_plan_tier, paid_plan_expires_at']]);
  assert.deepEqual(calls[2], ['eq', 'id', 'owner']);
});

test('stops a live Free stream when cumulative lifetime usage reaches 3600 seconds', async () => {
  let used = 3598;
  const stops = [];
  const quota = createFreeStreamQuota({
    maxSeconds: 3600,
    consumeSeconds: async (seconds) => {
      used = Math.min(3600, used + seconds);
      return { tracked: true, used_seconds: used, exhausted: used >= 3600 };
    },
    stop: async (reason) => stops.push(reason),
  });

  await quota.addSeconds(1);
  assert.equal(used, 3599);
  assert.deepEqual(stops, []);
  await quota.addSeconds(1);
  assert.equal(used, 3600);
  assert.deepEqual(stops, ['Free lifetime streaming quota exhausted']);
  await quota.addSeconds(5);
  assert.equal(used, 3600);
  assert.equal(stops.length, 1);
});

test('drains seconds added while the database usage update is in flight', async () => {
  const calls = [];
  const stops = [];
  let releaseFirst;
  const firstUpdate = new Promise((resolve) => { releaseFirst = resolve; });
  const quota = createFreeStreamQuota({
    maxSeconds: 3600,
    consumeSeconds: async (seconds) => {
      calls.push(seconds);
      if (calls.length === 1) await firstUpdate;
      const used = 3598 + calls.reduce((total, amount) => total + amount, 0);
      return { tracked: true, used_seconds: used, exhausted: used >= 3600 };
    },
    stop: async (reason) => stops.push(reason),
  });

  const first = quota.addSeconds(1);
  await Promise.resolve();
  const second = quota.addSeconds(1);
  releaseFirst();
  await Promise.all([first, second]);

  assert.deepEqual(calls, [1, 1]);
  assert.deepEqual(stops, ['Free lifetime streaming quota exhausted']);
});