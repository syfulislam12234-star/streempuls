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
  assert.equal(evaluateFreePlanQuota({ free_seconds_used: 50_000, free_stream_usage_events: [] }).allowed, false);
  assert.equal(evaluateFreePlanQuota({ free_plan_claimed: true, free_seconds_used: 3601 }).allowed, false);
});

test('enforces lifetime usage when an event ledger is present', () => {
  const quota = evaluateFreePlanQuota({ free_plan_claimed: true, free_seconds_used: 50_000, free_stream_usage_events: [{ seconds_used: 1800, recorded_at: new Date(Date.now() - 1000 * 86400).toISOString() }, { seconds_used: 1800, recorded_at: new Date().toISOString() }] });
  assert.equal(quota.allowed, false);
  assert.equal(quota.usedSeconds, 3600);
  assert.equal(quota.remainingSeconds, 0);
  assert.equal(evaluateFreePlanQuota({ free_seconds_used: 50_000, free_stream_usage_events: [] }).allowed, false);
});

test('never allows configuration or missing usage to increase the fixed 3600 second cap', () => {
  const extendedLimit = evaluateFreePlanQuota({ free_seconds_used: 3600, free_stream_usage_events: [{ seconds_used: 3600, recorded_at: new Date().toISOString() }] }, 7200);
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

test('historical recorded events continue counting toward lifetime quota', () => {
  const now = Date.now();
  const profile = { free_seconds_used: 3600, free_stream_usage_events: [
    { seconds_used: 3600, recorded_at: new Date(now - 73 * 60 * 60 * 1000).toISOString() },
  ] };
  assert.equal(evaluateFreePlanQuota(profile, 3600, now).allowed, false);
  assert.equal(evaluateFreePlanQuota({ ...profile, free_stream_usage_events: [
    { seconds_used: 3600, recorded_at: new Date(now - 71 * 60 * 60 * 1000).toISOString() },
  ] }, 3600, now).allowed, false);
});