import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateFreePlanQuota } from '../freePlanQuota.js';

test('a newly activated Free profile can stream up to the lifetime limit', () => {
  assert.deepEqual(evaluateFreePlanQuota({ free_plan_claimed: true, free_seconds_used: 3599 }), {
    allowed: true,
    claimed: true,
    usedSeconds: 3599,
    maxSeconds: 3600,
    remainingSeconds: 1,
  });
});

test('an unused or unclaimed quota with zero seconds does not block streaming', () => {
  for (const free_plan_claimed of [false, true, undefined]) {
    const quota = evaluateFreePlanQuota({ free_plan_claimed, free_seconds_used: 0 });
    assert.equal(quota.allowed, true);
    assert.equal(quota.usedSeconds, 0);
    assert.equal(quota.remainingSeconds, 3600);
  }
});

test('claim metadata does not block any profile below the lifetime usage limit', () => {
  for (const free_plan_claimed of [false, true, undefined]) {
    const quota = evaluateFreePlanQuota({ free_plan_claimed, free_seconds_used: 1200 });
    assert.equal(quota.allowed, true);
    assert.equal(quota.remainingSeconds, 2400);
  }
});

test('blocks only when lifetime Free usage reaches or exceeds the limit', () => {
  assert.deepEqual(evaluateFreePlanQuota({ free_plan_claimed: true, free_seconds_used: 3600 }), {
    allowed: false,
    claimed: true,
    usedSeconds: 3600,
    maxSeconds: 3600,
    remainingSeconds: 0,
  });
  assert.equal(evaluateFreePlanQuota({ free_plan_claimed: false, free_seconds_used: 3600 }).allowed, false);
  assert.equal(evaluateFreePlanQuota({ free_plan_claimed: true, free_seconds_used: 3601 }).allowed, false);
});

test('preserves overreported lifetime usage rather than hiding excess seconds', () => {
  const quota = evaluateFreePlanQuota({ free_plan_claimed: true, free_seconds_used: 50_000 });
  assert.equal(quota.allowed, false);
  assert.equal(quota.usedSeconds, 50_000);
  assert.equal(quota.remainingSeconds, 0);
});

test('never allows configuration or missing usage to increase the fixed 3600 second cap', () => {
  const extendedLimit = evaluateFreePlanQuota({ free_seconds_used: 3600 }, 7200);
  assert.equal(extendedLimit.allowed, false);
  assert.equal(extendedLimit.maxSeconds, 3600);
  assert.equal(extendedLimit.remainingSeconds, 0);
});

test('treats remaining quota at zero as exhausted even for usage above the cap', () => {
  const quota = evaluateFreePlanQuota({ free_seconds_used: 3601 });
  assert.equal(quota.allowed, false);
  assert.equal(quota.remainingSeconds, 0);
  assert.equal(quota.usedSeconds, 3601);
});