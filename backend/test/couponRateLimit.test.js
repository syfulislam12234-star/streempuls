import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import express from 'express';
import test from 'node:test';
import { createCouponRateLimiter } from '../couponRateLimit.js';

async function startTestServer(t, middleware) {
  const app = express();
  app.set('trust proxy', false);
  app.post('/api/coupons/validate', middleware, (_req, res) => res.status(200).json({ success: true }));
  const server = createServer(app);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/api/coupons/validate`;
}

test('coupon rate limit returns 429 after ten requests in one minute', async (t) => {
  const endpoint = await startTestServer(t, createCouponRateLimiter());
  const responses = [];
  for (let request = 0; request < 11; request += 1) {
    responses.push(await fetch(endpoint, { method: 'POST' }));
  }

  assert.deepEqual(responses.slice(0, 10).map((response) => response.status), Array(10).fill(200));
  assert.equal(responses[10].status, 429);
  assert.equal((await responses[10].json()).error, 'Too many coupon attempts. Please try again in a minute.');
});
