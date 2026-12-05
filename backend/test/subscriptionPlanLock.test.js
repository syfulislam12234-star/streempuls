import assert from 'node:assert/strict';
import test from 'node:test';
import { getActivePaidPlanLock, getSubscriptionPeriodEnd, isPaidPlanTier, isSubscriptionExpired } from '../subscriptionPlanLock.js';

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

test('recognizes the weekly plan as a paid seven-day entitlement', () => {
  const profile = {
    plan_tier: 'weekly',
    subscription_tier: 'weekly',
    subscription_status: 'active',
    expires_at: future,
  };
  assert.equal(isPaidPlanTier('weekly'), true);
  assert.deepEqual(getActivePaidPlanLock(profile, now), { tier: 'weekly', expiresAt: Date.parse(future) });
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

test('uses paid_plan_expires_at as the authoritative expiry when present', () => {
  const profile = {
    subscription_tier: 'pro',
    subscription_status: 'active',
    paid_plan_expires_at: '2026-11-12T11:59:59.999Z',
    expires_at: future,
  };

  assert.equal(getSubscriptionPeriodEnd(profile), Date.parse(profile.paid_plan_expires_at));
  assert.equal(isSubscriptionExpired(profile, now), true);
  assert.equal(getActivePaidPlanLock(profile, now), null);
});

test('accepts a Unix-seconds paid_plan_expires_at for an active plan', () => {
  const profile = {
    plan_tier: 'basic',
    subscription_status: 'paid',
    paid_plan_expires_at: Date.parse(future) / 1000,
  };

  assert.equal(isSubscriptionExpired(profile, now), false);
  assert.deepEqual(getActivePaidPlanLock(profile, now), {
    tier: 'basic',
    expiresAt: Date.parse(future),
  });
});
