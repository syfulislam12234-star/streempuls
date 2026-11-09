import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import express from 'express';
import test from 'node:test';
import { registerCouponValidationRoute } from '../couponRoute.js';

test('legacy POST /api/v1/promocodes/apply reaches the shared coupon route instead of returning 404', async (t) => {
  const app = express();
  app.use(express.json());
  registerCouponValidationRoute(app, {
    optionalStreamAuthentication: (_req, _res, next) => next(),
    couponRateLimit: (_req, _res, next) => next(),
    handler: (req, res) => {
      if (!req.body?.code) return res.status(400).json({ success: false, error: 'Invalid or unavailable coupon code.' });
      return res.status(200).json({ success: true });
    },
  });

  const server = createServer(app);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/promocodes/apply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });

  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, 'Invalid or unavailable coupon code.');
});