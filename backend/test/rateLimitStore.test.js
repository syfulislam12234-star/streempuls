import assert from 'node:assert/strict';
import test from 'node:test';
import { createRedisRateLimitStore } from '../rateLimitStore.js';

test('rate-limit Redis store sends raw commands through ioredis call', async () => {
  const calls = [];
  const store = createRedisRateLimitStore({
    call: async (...args) => { calls.push(args); return 'script-sha'; },
  }, 'rl:test:');
  assert.ok(store);
  await store.sendCommand({ command: ['SCRIPT', 'LOAD', 'return 1'] });
  assert.deepEqual(calls, [['SCRIPT', 'LOAD', 'return 1']]);
  assert.equal(store.prefix, 'rl:test:');
});

test('rate-limit store remains optional when no Redis client exists', () => {
  assert.equal(createRedisRateLimitStore(null, 'rl:test:'), undefined);
  assert.equal(createRedisRateLimitStore({}, 'rl:test:'), undefined);
});