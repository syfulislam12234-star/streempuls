import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import express from 'express';
import { createStreamAuthMiddleware } from '../streamAccess.js';
import { isPaidPlanTier } from '../subscriptionPlanLock.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const serverSource = fs.readFileSync(path.join(projectRoot, 'backend/server.js'), 'utf8');
const routeStart = serverSource.indexOf("app.post('/api/subscription/renew'");
const routeEnd = serverSource.indexOf("app.post('/api/subscription/manual-payment'", routeStart);
const route = serverSource.slice(routeStart, routeEnd);
const middlewarePattern = /app\.post\('\/api\/subscription\/renew',\s*requireStreamAuthentication,\s*async \(req, res, next\) => \{/;
const handlerStart = route.search(middlewarePattern);
const handlerBodyStart = handlerStart + route.match(middlewarePattern)[0].length;
const handlerEnd = route.lastIndexOf('\n});');
const renewalHandlerSource = route.slice(handlerBodyStart, handlerEnd);

function createRenewalTestServer({ configured = true, tier = 'basic' } = {}) {
  const profile = {
    id: 'authenticated-profile',
    subscription_tier: tier,
    current_period_end: '2027-04-15T00:00:00.000Z',
    expires_at: '2027-04-15T00:00:00.000Z',
    reward_credits_bdt: 725,
    auth_token_hash: crypto.createHash('sha256').update('renewal-test-token').digest('hex'),
  };
  const payments = [{ id: 'existing-payment', status: 'pending', amount: 1234 }];
  const initialProfile = structuredClone(profile);
  const initialPayments = structuredClone(payments);
  const app = express();
  app.use(express.json());
  const requireStreamAuthentication = createStreamAuthMiddleware(() => [profile]);
  const isPaidPlanTier = (value) => ['basic', 'pro', 'business'].includes(String(value || '').toLowerCase());
  const getProfileBillingTier = (value) => String(value?.subscription_tier || '').toLowerCase();
  const SUPABASE_ADMIN_CONFIGURED = configured;
  const registerRenewalRoute = new Function(
    'requireStreamAuthentication', 'SUPABASE_ADMIN_CONFIGURED', 'isPaidPlanTier', 'getProfileBillingTier',
    `return (async (req, res, next) => {${renewalHandlerSource}\n});`,
  )(requireStreamAuthentication, SUPABASE_ADMIN_CONFIGURED, isPaidPlanTier, getProfileBillingTier);
  app.post('/api/subscription/renew', requireStreamAuthentication, registerRenewalRoute);
  const server = app.listen(0, '127.0.0.1');

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', () => {
      const address = server.address();
      resolve({
        profile,
        payments,
        initialProfile,
        initialPayments,
        close: () => new Promise((done, fail) => server.close((error) => error ? fail(error) : done())),
        post: (body, token = 'renewal-test-token') => fetch(`http://127.0.0.1:${address.port}/api/subscription/renew`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify(body || {}),
        }),
      });
    });
  });
}

async function withServer(options, callback) {
  const server = await createRenewalTestServer(options);
  try {
    await callback(server);
  } finally {
    await server.close();
  }
}

test('renewal route is registered exactly once, authenticated, and before the API 404 handler', () => {
  assert.notEqual(routeStart, -1, 'renewal route must exist');
  assert.equal(serverSource.indexOf("app.post('/api/subscription/renew'", routeStart + 1), -1);
  assert.match(route, /^app\.post\('\/api\/subscription\/renew',\s*requireStreamAuthentication,/);
  const final404 = serverSource.indexOf("app.use('/api', (req, res) =>");
  assert.notEqual(final404, -1, 'final API 404 handler must exist');
  assert.ok(routeStart < final404);
});

test('registered renewal endpoint returns HTTP 401 without authentication', async () => {
  await withServer({}, async ({ post }) => {
    const response = await post({}, null);
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error, 'Authentication required.');
  });
});

test('registered renewal endpoint returns HTTP 403 when userId differs from authenticated profile', async () => {
  await withServer({}, async ({ post }) => {
    const response = await post({ userId: 'some-other-user' });
    assert.equal(response.status, 403);
  });
});

test('registered renewal endpoint returns HTTP 503 when Supabase is unavailable', async () => {
  await withServer({ configured: false }, async ({ post }) => {
    const response = await post({});
    assert.equal(response.status, 503);
  });
});

test('registered renewal endpoint returns HTTP 409 for each paid tier without mutating profile, payments, or credits', async () => {
  for (const tier of ['basic', 'pro', 'business']) {
    assert.equal(isPaidPlanTier(tier), true);
    await withServer({ tier }, async ({ post, profile, payments, initialProfile, initialPayments }) => {
      const response = await post({ userId: profile.id });
      assert.equal(response.status, 409, `${tier} should require payment approval`);
      const body = await response.json();
      assert.equal(body.renewal.planTier, tier);
      assert.equal(body.renewal.expiresAt, initialProfile.current_period_end);
      assert.equal(body.renewal.paymentRequired, true);
      assert.equal(body.renewal.approvalRequired, true);
      assert.deepEqual(profile, initialProfile, 'profile expiry and referral credits must remain unchanged');
      assert.deepEqual(payments, initialPayments, 'payment records must remain unchanged');
    });
  }
});

test('renewal handler has no payment, expiry, or referral-credit write path', () => {
  assert.doesNotMatch(route, /\.from\(['"](?:profiles|payments)['"]\)/);
  assert.doesNotMatch(route, /reward_credits|creditsUsed|useReferralCredits/);
  assert.doesNotMatch(route, /(?:expires_at|paid_plan_expires_at|current_period_end)\s*=/);
  assert.doesNotMatch(route, /\.update\(|\.insert\(|\.upsert\(/);
});