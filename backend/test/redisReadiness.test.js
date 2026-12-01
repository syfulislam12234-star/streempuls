import assert from 'node:assert/strict';
import test from 'node:test';
import { isRedisReady } from '../redisReadiness.js';

test('Redis readiness requires PONG', async () => {
  assert.equal(await isRedisReady({ ping: async () => 'PONG' }), true);
  assert.equal(await isRedisReady({ ping: async () => 'NOPE' }), false);
});

test('Redis readiness fails closed on errors, missing Redis, and timeout', async () => {
  assert.equal(await isRedisReady(null), false);
  assert.equal(await isRedisReady({ ping: async () => { throw new Error('offline'); } }), false);
  assert.equal(await isRedisReady({ ping: () => new Promise(() => {}) }, 10), false);
});