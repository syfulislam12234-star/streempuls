import assert from 'node:assert/strict';
import test from 'node:test';
import { getActivePaidPlanLock, isPaidPlanTier } from '../subscriptionPlanLock.js';

const now = Date.parse('2026-11-12T12:00:00.000Z');
const future = '2026-12-12T12:00:00.000Z';

test('retains the paid entitlement when a profile temporarily falls back to free', () => {
  const lock = getActivePaidPlanLock({
    subscription_tier: 'free',
    subscription_status: 'active',
    expires_at: '2026-11-15T12:00:00.000Z',
    paid_plan_tier: 'pro',
    paid_plan_expires_at: future,
  }, now);

  assert.deepEqual(lock, { tier: 'pro', expiresAt: Date.parse(future) });
});

test('recognizes active paid subscriptions created before entitlement retention', () => {
  const lock = getActivePaidPlanLock({
    plan_tier: 'business',
    subscription_status: 'paid',
    expires_at: future,
  }, now);

  assert.deepEqual(lock, { tier: 'business', expiresAt: Date.parse(future) });
});

test('does not lock expired or unpaid plans', () => {
  assert.equal(getActivePaidPlanLock({
    subscription_tier: 'basic', subscription_status: 'active', expires_at: '2026-11-12T11:59:59.999Z',
  }, now), null);
  assert.equal(getActivePaidPlanLock({
    subscription_tier: 'pro', subscription_status: 'unpaid', expires_at: future,
  }, now), null);
  assert.equal(isPaidPlanTier('pro'), true);
  assert.equal(isPaidPlanTier('free'), false);
});
