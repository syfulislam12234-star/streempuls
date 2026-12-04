import assert from 'node:assert/strict';
import test from 'node:test';
import { createFreeQuotaEnforcer, createFreeQuotaStartAuthorizer, createQuotaFlushStopCallback, inspectFreeQuotaAtWorkerEntry, reconcileExhaustedFreeStreams } from '../freeQuotaEnforcer.js';

function fakeClock() {
  let now = 10_000;
  const timers = new Set();
  return {
    timers,
    now: () => now,
    advance(ms) { now += ms; for (const timer of [...timers]) timer.callback(); },
    schedule(callback, ms) {
      const timer = { callback, ms, unrefCalled: false, unref() { this.unrefCalled = true; } };
      timers.add(timer);
      return timer;
    },
    cancel(timer) { timers.delete(timer); },
  };
}

test('quota flush stop is fire-and-forget so stop can await the flush chain without deadlocking', async () => {
  let flushPromise;
  let stopCalls = 0;
  let stopPending = false;
  const consumeSeconds = async () => ({ exhausted: true });
  const stop = async () => { stopCalls++; await flushPromise; };
  flushPromise = (async () => {
    const result = await consumeSeconds();
    if (result.exhausted) {
      const stopForQuota = createQuotaFlushStopCallback({
        stop,
        setStopPending: (value) => { stopPending = value; },
      });
      stopForQuota('Free lifetime streaming quota exhausted');
    }
  })();
  await Promise.race([flushPromise, new Promise((_, reject) => setTimeout(() => reject(new Error('flush deadlocked')), 100))]);
  await Promise.resolve();
  assert.equal(stopCalls, 1);
  assert.equal(stopPending, true);
});

test('Free usage at 3540 seconds triggers one exhaustion RPC and one stop at 60 simulated seconds', async () => {
  const clock = fakeClock();
  let rpcCalls = 0;
  let stopCalls = 0;
  let stoppedReason;
  const enforcer = createFreeQuotaEnforcer({
    streamId: 'free-stream', userId: 'free-user', usedAtStart: 3540, startedAt: clock.now(),
    clock: clock.now, schedule: clock.schedule, cancel: clock.cancel,
    rpc: async (name, args) => { rpcCalls++; assert.equal(name, 'consume_free_stream_seconds'); assert.deepEqual(args, { p_user_id: 'free-user', p_seconds: 3600, p_max_seconds: 3600 }); return { data: { tracked: true, exhausted: true } }; },
    stop: async (reason) => { stopCalls++; stoppedReason = reason; },
    logger: { error() {} },
  });
  assert.equal([...clock.timers][0].unrefCalled, true);
  const timer = [...clock.timers][0];
  clock.advance(59_000);
  assert.equal(stopCalls, 0);
  clock.advance(1_000);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(clock.timers.has(timer), false);
  assert.equal(rpcCalls, 1);
  assert.equal(stopCalls, 1);
  assert.equal(stoppedReason, 'Free lifetime streaming quota exhausted');
  enforcer.tick();
  assert.equal(stopCalls, 1);
});

test('paid profiles with exhausted Free lifetime usage are never reconciled for stopping', async () => {
  for (const tier of ['basic', 'pro', 'weekly', 'business']) {
    let stops = 0;
    const activeStreams = new Map([['paid-stream', {}]]);
    const count = await reconcileExhaustedFreeStreams({
      rows: [{ id: 'paid-stream', user_id: 'paid-user', status: 'live' }],
      loadProfile: async () => ({ id: 'paid-user', role: 'user', plan_tier: tier, subscription_tier: tier, subscription_status: 'active', expires_at: '2099-01-01', free_seconds_used: 9420 }),
      activeStreams,
      stop: async () => { stops++; },
    });
    assert.equal(count, 0);
    assert.equal(stops, 0);
  }
});

test('expired paid plan falls back to Free and is reconciled when lifetime usage is exhausted', async () => {
  let stopped = false;
  const controller = {};
  const count = await reconcileExhaustedFreeStreams({
    rows: [{ id: 'expired-stream', user_id: 'expired-user', status: 'active' }],
    loadProfile: async () => ({ role: 'user', plan_tier: 'free', subscription_tier: 'free', subscription_status: 'expired', paid_plan_tier: 'basic', expires_at: '2000-01-01', free_seconds_used: 3600, free_plan_claimed: true }),
    activeStreams: new Map([['expired-stream', controller]]),
    stop: async (id, current, reason) => { stopped = id === 'expired-stream' && current === controller && reason === 'Free lifetime streaming quota exhausted'; },
  });
  assert.equal(count, 1);
  assert.equal(stopped, true);
});

test('active admin accounts are excluded from exhausted Free quota reconciliation', async () => {
  let stops = 0;
  await reconcileExhaustedFreeStreams({
    rows: [{ id: 'admin-stream', user_id: 'admin', status: 'live' }],
    loadProfile: async () => ({ role: 'admin', plan_tier: 'free', free_seconds_used: 9000, free_plan_claimed: true }),
    activeStreams: new Map([['admin-stream', {}]]),
    stop: async () => { stops++; },
  });
  assert.equal(stops, 0);
});

test('hard-limit timer cancels itself when the controller is no longer active', () => {
  const clock = fakeClock();
  let active = true;
  const enforcer = createFreeQuotaEnforcer({
    streamId: 'inactive-stream', userId: 'user', usedAtStart: 3599,
    startedAt: clock.now(), clock: clock.now, schedule: clock.schedule, cancel: clock.cancel,
    isActive: () => active,
    rpc: async () => { throw new Error('should not account inactive controller'); },
    stop: async () => { throw new Error('should not stop inactive controller'); },
    logger: { error() {} },
  });
  active = false;
  enforcer.tick();
  assert.equal(clock.timers.size, 0);
});

test('Free quota start authorization blocks exhausted/unclaimed profiles but permits admins and paid tiers', async () => {
  const exhausted = await createFreeQuotaStartAuthorizer({
    getProfile: async () => ({ role: 'user', plan_tier: 'free', subscription_tier: 'free', free_plan_claimed: true, free_seconds_used: 3600 }),
  })();
  assert.equal(exhausted.allowed, false);
  assert.equal(inspectFreeQuotaAtWorkerEntry({ role: 'user', plan_tier: 'free', free_plan_claimed: true, free_seconds_used: 3600 }).allowed, false);
  assert.deepEqual(await createFreeQuotaStartAuthorizer({ isAdmin: true, getProfile: async () => null })(), { allowed: true });
  const paid = await createFreeQuotaStartAuthorizer({
    getProfile: async () => ({ role: 'user', plan_tier: 'basic', subscription_tier: 'basic', subscription_status: 'active', expires_at: '2099-01-01', free_seconds_used: 9420 }),
  })();
  assert.equal(paid.allowed, true);
  assert.equal(paid.freePlan, undefined);
});