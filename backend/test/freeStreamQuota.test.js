import assert from 'node:assert/strict';
import test from 'node:test';
import { createFreeStreamQuota, getRollingFreeUsageSeconds, inspectFreeQuotaAtWorkerEntry, isFreeQuotaExhausted, loadFreeQuotaProfile, loadFreeQuotaUsageEvents } from '../freeStreamQuota.js';
import { createFreeQuotaStartAuthorizer, createFreeQuotaUsageLoader } from '../freeQuotaEnforcer.js';

test('start authorizer blocks an exhausted Free lifetime ledger while retaining event history', async () => {
  const events = [{ seconds_used: 1800, recorded_at: new Date().toISOString() }, { seconds_used: 1800, recorded_at: new Date().toISOString() }];
  const authorize = createFreeQuotaStartAuthorizer({ getProfile: async () => ({ id: 'free-owner', plan_tier: 'free' }), loadUsage: async () => events });
  const result = await authorize();
  assert.equal(result.allowed, false);
  assert.equal(result.usedSeconds, 3600);
  assert.equal(events.length, 2, 'quota enforcement must preserve usage rows');
});

test('start authorizer permits paid entitlement despite exhausted Free usage history', async () => {
  const authorize = createFreeQuotaStartAuthorizer({
    getProfile: async () => ({ id: 'paid-owner', plan_tier: 'pro', subscription_status: 'active', expires_at: new Date(Date.now() + 86_400_000).toISOString() }),
    loadUsage: async () => [{ seconds_used: 3600, recorded_at: new Date().toISOString() }],
  });
  assert.deepEqual(await authorize(), { allowed: true });
});

test('start quota lookup reuses the already-loaded owner profile and skips ledger reads for paid users', async () => {
  const calls = [];
  const database = {
    from(table) {
      calls.push(table);
      return {
        select() { return this; },
        eq() { return this; },
        order() { return this; },
        range() { return this; },
        then(resolve) { resolve({ data: [{ seconds_used: 120, recorded_at: new Date().toISOString() }], error: null }); },
      };
    },
  };
  const loadUsage = createFreeQuotaUsageLoader(database);
  const paidProfile = { id: 'paid', plan_tier: 'pro', subscription_status: 'active', expires_at: new Date(Date.now() + 86_400_000).toISOString() };
  assert.deepEqual(await loadUsage(paidProfile), { paid: true });
  assert.deepEqual(calls, [], 'paid starts do not read Free usage events');

  const freeProfile = { id: 'free', plan_tier: 'free' };
  const events = await loadUsage(freeProfile);
  assert.equal(events[0].seconds_used, 120);
  assert.deepEqual(calls, ['free_stream_usage_events'], 'the already-verified profile is not fetched again');

  const authorize = createFreeQuotaStartAuthorizer({
    getProfile: async () => freeProfile,
    loadUsage: async (profile) => loadUsage(profile),
  });
  assert.equal((await authorize()).usedSeconds, 120);
  assert.equal(calls.length, 2, 'the start authorizer passes its fetched profile to the usage loader');
});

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

test('lifetime usage sums all historical events without a rolling expiry', () => {
  const now = Date.now();
  const usage = (ageHours, seconds) => ({ recorded_at: new Date(now - ageHours * 60 * 60 * 1000).toISOString(), seconds_used: seconds });
  assert.equal(getRollingFreeUsageSeconds([usage(1, 2100), usage(71, 1499)], now), 3599);
  assert.equal(getRollingFreeUsageSeconds([usage(73, 3600)], now), 3600);
  assert.equal(isFreeQuotaExhausted({ free_seconds_used: 0, free_stream_usage_events: [usage(1000, 3600)] }, now), true);
});

test('active paid entitlements bypass even an exhausted lifetime usage ledger', async () => {
  const paidFields = [
    { paid_plan_tier: 'pro', paid_plan_expires_at: String(Math.floor((Date.now() + 60_000) / 1000)) },
    { subscription_tier: 'basic', subscription_status: 'paid', expires_at: new Date(Date.now() + 60_000).toISOString() },
    { plan_tier: 'weekly', subscription_status: 'active', expires_at: new Date(Date.now() + 60_000).toISOString() },
  ];
  for (const entitlement of paidFields) {
    const result = await inspectFreeQuotaAtWorkerEntry({
      userId: 'paid',
      loadProfile: async () => ({ free_stream_usage_events: [{ seconds_used: 3600, recorded_at: new Date().toISOString() }], ...entitlement }),
      markExhausted: async () => assert.fail('Paid user must bypass Free quota'),
    });
    assert.equal(result.free, false);
    assert.equal(result.exhausted, false);
  }
});

test('atomic usage RPC receives lifetime cutoff and 3600-second cap', async () => {
  const now = Date.now();
  let rpcCall;
  const db = {
    from: () => ({ select() { return this; }, eq() { return this; }, maybeSingle: async () => ({ data: { plan_tier: 'free' }, error: null }) }),
    rpc: async (name, args) => {
      rpcCall = { name, args };
      return { data: { tracked: true, used_seconds: 3600, added_seconds: 1, remaining_seconds: 0, exhausted: true }, error: null };
    },
  };
  const { recordFreeQuotaUsageWithLimit } = await import('../freeStreamQuota.js');
  const result = await recordFreeQuotaUsageWithLimit(db, { userId: 'owner', streamId: 'stream', seconds: 1, nowMs: now });
  assert.equal(rpcCall.name, 'record_free_stream_usage_event');
  assert.equal(rpcCall.args.p_window_start, new Date(0).toISOString());
  assert.equal(rpcCall.args.p_max_seconds, 3600);
  assert.equal(result.exhausted, true);
});

test('usage recorder surfaces missing RPC errors so the worker can log and handle them', async () => {
  const db = {
    from() {
      return {
        select() { return this; },
        eq() { return this; },
        async maybeSingle() { return { data: { plan_tier: 'free' }, error: null }; },
      };
    },
    async rpc() { return { data: null, error: { code: 'PGRST202', message: 'record_free_stream_usage_event not found in schema cache' } }; },
  };
  const { recordFreeQuotaUsageWithLimit } = await import('../freeStreamQuota.js');
  await assert.rejects(
    recordFreeQuotaUsageWithLimit(db, { userId: 'owner', streamId: 'stream', seconds: 1 }),
    (error) => error?.code === 'PGRST202' && /record_free_stream_usage_event not found in schema cache/.test(error.message),
  );
});

test('lifetime sum reaching 3600 is exhausted', () => {
  const now = Date.now();
  const events = [{ seconds_used: 1800, recorded_at: new Date(now - 1000).toISOString() },
    { seconds_used: 1800, recorded_at: new Date(now - 2000).toISOString() }];
  assert.equal(isFreeQuotaExhausted({ free_seconds_used: 0, free_stream_usage_events: events }, now), true);
  assert.equal(isFreeQuotaExhausted({ free_seconds_used: 3600, free_stream_usage_events: [] }, now), false);
});

test('recognizes lifetime exhaustion before a worker starts FFmpeg', () => {
  const recorded_at = new Date().toISOString();
  assert.equal(isFreeQuotaExhausted({ free_seconds_used: 3600, free_stream_usage_events: [{ seconds_used: 3599, recorded_at }] }), false);
  assert.equal(isFreeQuotaExhausted({ free_stream_usage_events: [{ seconds_used: 3600, recorded_at: new Date(Date.now() - 1000 * 86400).toISOString() }] }), true);
  assert.equal(isFreeQuotaExhausted({ free_stream_usage_events: [{ seconds_used: 5000, recorded_at }] }), true);
});

test('worker entry blocks exhausted Free profiles but not paid subscriptions', async () => {
  let marked = 0;
  const loadProfile = async () => ({ plan_tier: 'free', free_stream_usage_events: [{ seconds_used: 3600, recorded_at: new Date().toISOString() }] });
  const exhausted = await inspectFreeQuotaAtWorkerEntry({
    userId: 'free-user', loadProfile, markExhausted: async () => { marked++; },
  });
  assert.equal(exhausted.exhausted, true);
  assert.equal(marked, 1);

  const paid = await inspectFreeQuotaAtWorkerEntry({
    userId: 'paid-user',
    loadProfile: async () => ({ plan_tier: 'pro', subscription_status: 'active', expires_at: new Date(Date.now() + 86_400_000).toISOString(), free_stream_usage_events: [{ seconds_used: 9000, recorded_at: new Date().toISOString() }] }),
    markExhausted: async () => { marked++; },
  });
  assert.equal(paid.free, false);
  assert.equal(paid.exhausted, false);
  assert.equal(marked, 1);
});

test('worker entry recognizes active paid tiers and caps starter accounts', async () => {
  const activePaid = async (plan_tier) => inspectFreeQuotaAtWorkerEntry({
    userId: 'paid-user',
    loadProfile: async () => ({ plan_tier, subscription_status: 'active', expires_at: new Date(Date.now() + 86400000).toISOString(), free_stream_usage_events: [{ seconds_used: 3600, recorded_at: new Date().toISOString() }] }),
    markExhausted: async () => assert.fail('Paid plan must not enter Free quota rejection'),
  });
  assert.equal((await activePaid('weekly')).free, false);
  assert.equal((await activePaid('basic')).free, false);
  assert.equal((await activePaid('pro')).free, false);
  assert.equal((await activePaid('business')).free, false);
  const starter = await inspectFreeQuotaAtWorkerEntry({
    userId: 'starter-user',
    loadProfile: async () => ({ plan_tier: 'starter', free_stream_usage_events: [{ seconds_used: 3600, recorded_at: new Date().toISOString() }] }),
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
      loadProfile: async () => ({ plan_tier: 'free', free_stream_usage_events: [{ seconds_used: 3600, recorded_at: new Date().toISOString() }], ...tenure }),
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
      loadProfile: async () => ({ plan_tier: 'pro', free_stream_usage_events: [{ seconds_used: 3600, recorded_at: new Date().toISOString() }], ...tenure }),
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
        free_stream_usage_events: [{ seconds_used: 3600, recorded_at: new Date().toISOString() }],
      }),
      markExhausted: async () => assert.fail('Future paid tenure must take precedence over stale expired fields'),
    });
    assert.equal(result.free, false);
    assert.equal(result.exhausted, false);
  }
});

test('worker quota lookup fetches the latest profile and rolling usage events', async () => {
  const calls = [];
  const makeQuery = (table) => ({
    select(columns) { calls.push(['select', table, columns]); return this; },
    eq(column, value) { calls.push(['eq', table, column, value]); return this; },
    gte(column, value) { calls.push(['gte', table, column, value]); return this; },
    order() { return this; },
    range(from, to) { this.fromIndex = from; this.toIndex = to; return this; },
    async maybeSingle() { return { data: { plan_tier: 'free' }, error: null }; },
    then(resolve) {
      const rows = [{ seconds_used: 300, recorded_at: new Date().toISOString() }];
      resolve({ data: rows.slice(this.fromIndex || 0, (this.toIndex ?? rows.length - 1) + 1), error: null });
    },
  });
  const profile = await loadFreeQuotaProfile({
    from(table) { calls.push(['from', table]); return makeQuery(table); },
  }, 'owner');
  assert.equal(profile.free_stream_usage_events[0].seconds_used, 300);
  assert.equal(calls[0][1], 'profiles');
  assert.equal(calls.some((call) => call[1] === 'free_stream_usage_events'), true);
  assert.equal(calls.some((call) => call[0] === 'gte'), false, 'lifetime query must not filter old usage events');
});

test('usage event lookup pages through 2500 rows beyond the PostgREST response limit', async () => {
  const rows = Array.from({ length: 2500 }, (_, index) => ({
    seconds_used: 1,
    recorded_at: new Date(index * 1000).toISOString(),
  }));
  const ranges = [];
  const database = {
    from() {
      return {
        select() { return this; },
        eq() { return this; },
        order() { return this; },
        range(from, to) {
          ranges.push([from, to]);
          this.page = rows.slice(from, to + 1);
          return this;
        },
        then(resolve) { resolve({ data: this.page, error: null }); },
      };
    },
  };
  const events = await loadFreeQuotaUsageEvents(database, 'owner');
  assert.equal(events.length, 2500);
  assert.equal(getRollingFreeUsageSeconds(events), 2500);
  assert.deepEqual(ranges, [[0, 999], [1000, 1999], [2000, 2999]]);
});

test('stops a live Free stream when lifetime usage reaches 3600 seconds', async () => {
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

test('stops when the recorder reports exhaustion, zero remaining, or cumulative usage at the cap', async (t) => {
  const exhaustedResults = [
    { tracked: true, exhausted: true },
    { tracked: false, exhausted: true },
    { tracked: true, remaining_seconds: 0 },
    { tracked: true, used_seconds: 3600 },
  ];
  for (const result of exhaustedResults) {
    await t.test(JSON.stringify(result), async () => {
      const stops = [];
      const quota = createFreeStreamQuota({
        consumeSeconds: async () => result,
        stop: async (reason) => stops.push(reason),
      });
      await quota.addSeconds(1);
      assert.deepEqual(stops, ['Free lifetime streaming quota exhausted']);
      assert.equal(quota.stopped, true);
    });
  }
});

test('does not infer exhaustion from incomplete recorder results', async () => {
  const stops = [];
  const quota = createFreeStreamQuota({ consumeSeconds: async () => ({ tracked: true }), stop: async (reason) => stops.push(reason) });
  await quota.addSeconds(1);
  assert.deepEqual(stops, []);
  assert.equal(quota.stopped, false);
});

test('fails closed and stops when a free usage write is not tracked', async () => {
  const stops = [];
  const quota = createFreeStreamQuota({ consumeSeconds: async () => ({ tracked: false, exhausted: false }), stop: async (reason) => stops.push(reason) });
  await quota.addSeconds(1);
  assert.deepEqual(stops, ['Free quota accounting unavailable']);
  assert.equal(quota.stopped, true);
});