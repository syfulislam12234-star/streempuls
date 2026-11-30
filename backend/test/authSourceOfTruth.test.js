import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createStreamAuthMiddleware } from '../streamAccess.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const serverSource = fs.readFileSync(path.join(projectRoot, 'backend/server.js'), 'utf8');
const typescriptServerSource = fs.readFileSync(path.join(projectRoot, 'server.ts'), 'utf8');

function tokenHash(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

test('storage and notification routes use Supabase-backed stream authentication', () => {
  for (const route of [
    '/api/storage/presigned-upload',
    '/api/storage/multipart/initiate',
    '/api/storage/multipart/presign-part',
    '/api/storage/multipart/complete',
    '/api/storage/multipart/abort',
    '/api/storage/confirm-upload',
    '/api/uploads',
    '/api/storage/preview-url',
    '/api/notifications',
    '/api/notifications/:id/read',
  ]) {
    assert.match(serverSource, new RegExp(`app\\.(?:get|post)\\('${route.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}', requireStreamAuthentication`));
  }
  assert.doesNotMatch(serverSource, /function getAuthenticatedUser/);
  assert.doesNotMatch(serverSource, /app\.get\('\/api\/users'/);
});

test('payment screenshot upload authenticates Bearer token before parsing multipart content', () => {
  const routeStart = serverSource.indexOf("app.post('/api/upload/payment-screenshot'");
  const routeEnd = serverSource.indexOf("app.post('/api/auth/register'", routeStart);
  const route = serverSource.slice(routeStart, routeEnd);
  assert.match(route, /app\.post\('\/api\/upload\/payment-screenshot',\s*requireStreamAuthentication,\s*\(req, res\)\s*=>\s*\{[\s\S]*?screenshotUpload\.single\('screenshot'\)/);
  assert.match(serverSource, /allowedHeaders:\s*\[[^\]]*'Authorization'/);
});

test('subscription mutations require authentication and do not write users.json', () => {
  const selectPlan = serverSource.slice(serverSource.indexOf("app.post('/api/subscription/select-plan'"), serverSource.indexOf("app.post('/api/subscription/checkout'"));
  const checkout = serverSource.slice(serverSource.indexOf("app.post('/api/subscription/checkout'"), serverSource.indexOf("// Every stream route"));
  assert.match(selectPlan, /requireStreamAuthentication/);
  assert.match(selectPlan, /const profile = req\.streamUser/);
  assert.match(selectPlan, /!isStreamAdmin\(req\.streamUser\) && requestedTier === 'free'/);
  assert.match(selectPlan, /Free plan is no longer available\. Please choose a paid plan\./);
  assert.doesNotMatch(selectPlan, /userId && userId !== req\.streamUser\.id/);
  assert.match(checkout, /requireStreamAuthentication/);
  assert.doesNotMatch(selectPlan, /readUsers\(|writeUsers\(/);
  assert.doesNotMatch(checkout, /readUsers\(|writeUsers\(/);
});

test('one-click renewal is authenticated, owner-scoped, and persists the 30-day extension to Supabase', () => {
  const routeStart = serverSource.indexOf("app.post('/api/subscription/renew'");
  const routeEnd = serverSource.indexOf("app.get('/api/subscription/manual-payments/me'", routeStart);
  const renewal = serverSource.slice(routeStart, routeEnd);
  assert.match(renewal, /requireStreamAuthentication/);
  assert.match(renewal, /userId !== user\.id/);
  assert.match(renewal, /isPaidPlanTier\(tier\)/);
  assert.match(renewal, /Math\.max\(now, Number\.isFinite\(currentExpiry\) \? currentExpiry : now\)/);
  assert.match(renewal, /\.from\('profiles'\)[\s\S]*?\.update\(\{ expires_at: expiresAt, subscription_status: 'active'/);
  assert.match(renewal, /amountBdt: 0,[\s\S]*?discountBdt: 0,[\s\S]*?creditsUsed: 0,[\s\S]*?message:/);
});

test('TypeScript server entrypoint registers the authenticated Supabase renewal route', () => {
  const routeStart = typescriptServerSource.indexOf("app.post('/api/subscription/renew'");
  const routeEnd = typescriptServerSource.indexOf("app.get('/api/subscription/manual-payments/me'", routeStart);
  const renewal = typescriptServerSource.slice(routeStart, routeEnd);
  assert.match(renewal, /requireSupabaseUser/);
  assert.match(renewal, /userId !== profile\.id/);
  assert.match(renewal, /VALID_SUBSCRIPTION_TIERS\.includes\(tier\)/);
  assert.match(renewal, /Math\.max\(now, currentExpiry \?\? now\)/);
  assert.match(renewal, /\.from\('profiles'\)[\s\S]*?\.update\(\{ expires_at: expiresAt, subscription_status: 'active'/);
  assert.match(renewal, /amountBdt: 0,[\s\S]*?discountBdt: 0,[\s\S]*?creditsUsed: 0,[\s\S]*?message:/);
});

test('authentication rate limiting and plaintext-password removal are wired', () => {
  assert.match(serverSource, /app\.set\('trust proxy', 1\)/);
  assert.match(serverSource, /windowMs: 15 \* 60 \* 1000/);
  assert.match(serverSource, /limit: 10/);
  assert.match(serverSource, /Too many attempts\. Please try again later\./);
  assert.match(serverSource, /app\.post\('\/api\/auth\/login', authRateLimit/);
  assert.match(serverSource, /app\.post\('\/api\/auth\/register', authRateLimit/);
  assert.doesNotMatch(serverSource, /typeof user\.password === 'string'/);
});

test('public platform settings include legal notices regardless of contact-link activation', () => {
  const queryStart = serverSource.indexOf('async function fetchActivePlatformSettings()');
  const queryEnd = serverSource.indexOf('// The checkout', queryStart);
  const querySource = serverSource.slice(queryStart, queryEnd);

  assert.match(querySource, /terms_notice,aup_notice,privacy_notice,tutorials_content/);
  assert.doesNotMatch(querySource, /\.eq\('is_active', true\)/);
  assert.match(querySource, /terms_notice: typeof data\.terms_notice === 'string'/);
  assert.match(querySource, /aup_notice: typeof data\.aup_notice === 'string'/);
  assert.match(querySource, /privacy_notice: typeof data\.privacy_notice === 'string'/);
});

test('stream auth middleware rejects missing tokens and resolves verified profiles', async () => {
  const token = 'auth-source-test-token';
  const user = { id: 'profile-1', email: 'profile@example.test', auth_token_hash: tokenHash(token) };
  const middleware = createStreamAuthMiddleware(() => [user]);
  const missingResponse = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; } };
  middleware({ get: () => undefined }, missingResponse, () => assert.fail('missing auth must not continue'));
  assert.equal(missingResponse.statusCode, 401);

  const request = { get: (name) => name === 'authorization' ? `Bearer ${token}` : undefined };
  const response = { status() { return this; }, json() {} };
  await new Promise((resolve, reject) => middleware(request, response, (error) => error ? reject(error) : resolve()));
  assert.equal(request.streamUser, user);
});

test('stream auth middleware resolves a configured Supabase Auth session to its profile', async () => {
  const profile = { id: 'supabase-user-id', email: 'profile@example.test', role: 'user' };
  const middleware = createStreamAuthMiddleware(
    () => assert.fail('legacy user lookup must not run for a Supabase session'),
    {
      useSupabaseAuth: true,
      getSupabaseProfile: async (authorization) => authorization === 'Bearer supabase-jwt' ? profile : null,
    },
  );
  const request = { get: (name) => name === 'authorization' ? 'Bearer supabase-jwt' : undefined };
  const response = { status() { return this; }, json() {} };
  await new Promise((resolve, reject) => middleware(request, response, (error) => error ? reject(error) : resolve()));
  assert.equal(request.streamUser, profile);
});
