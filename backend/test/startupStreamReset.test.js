import assert from 'node:assert/strict';
import test from 'node:test';
import { getStreamLeaseKey } from '../streamLeaseRunner.js';
import { selectStaleStreamsForReset } from '../startupStreamReset.js';

const old = { id: 'old', status: 'starting', updated_at: new Date(0).toISOString() };

test('startup reset selects stale rows only when no Redis lease exists', async () => {
  const redis = {
    ping: async () => 'PONG',
    get: async (key) => key === getStreamLeaseKey('leased') ? 'worker' : null,
  };
  assert.deepEqual(await selectStaleStreamsForReset([
    old,
    { id: 'leased', status: 'stopping', updated_at: old.updated_at },
    { id: 'fresh', status: 'starting', updated_at: new Date().toISOString() },
  ], redis), [old]);
});

test('startup reset fails closed when Redis is unavailable', async () => {
  assert.deepEqual(await selectStaleStreamsForReset([old], { ping: async () => { throw Error(); }, get: async () => null }), []);
  assert.deepEqual(await selectStaleStreamsForReset([old], { ping: async () => 'PONG', get: async () => { throw Error(); } }), []);
});

test('Redis lease lookup checks are bounded by the timeout', async () => {
  assert.deepEqual(await selectStaleStreamsForReset([old], {
    ping: async () => 'PONG',
    get: () => new Promise(() => {}),
  }, { timeoutMs: 10 }), []);
});