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

test('blocks unclaimed profiles and permanently exhausted Free quotas', () => {
  assert.equal(evaluateFreePlanQuota({ free_plan_claimed: false, free_seconds_used: 0 }).allowed, false);
  assert.deepEqual(evaluateFreePlanQuota({ free_plan_claimed: true, free_seconds_used: 3600 }), {
    allowed: false,
    claimed: true,
    usedSeconds: 3600,
    maxSeconds: 3600,
    remainingSeconds: 0,
  });
});

test('caps invalid or overreported lifetime usage to the configured maximum', () => {
  const quota = evaluateFreePlanQuota({ free_plan_claimed: true, free_seconds_used: 50_000 });
  assert.equal(quota.allowed, false);
  assert.equal(quota.usedSeconds, 3600);
  assert.equal(quota.remainingSeconds, 0);
});