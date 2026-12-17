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
  ], redis, { queue: { getJobs: async () => [] } }), [old]);
});

test('startup reset preserves stale transition when the queue contains its start job', async () => {
  const redis = { ping: async () => 'PONG', get: async () => null };
  const queue = { getJobs: async () => [{ name: 'start-stream', data: { streamId: 'old' } }] };
  assert.deepEqual(await selectStaleStreamsForReset([old], redis, { queue }), []);
});

test('startup reset preserves rows that have a PID or recent heartbeat', async () => {
  const redis = { ping: async () => 'PONG', get: async () => null };
  const queue = { getJobs: async () => [] };
  assert.deepEqual(await selectStaleStreamsForReset([
    { ...old, id: 'pid', ffmpeg_pid: 123 },
    { ...old, id: 'heartbeat', last_heartbeat: new Date().toISOString() },
  ], redis, { queue }), []);
});

test('startup reset fails closed when Redis is unavailable', async () => {
  const queue = { getJobs: async () => [] };
  assert.deepEqual(await selectStaleStreamsForReset([old], { ping: async () => { throw Error(); }, get: async () => null }, { queue }), []);
  assert.deepEqual(await selectStaleStreamsForReset([old], { ping: async () => 'PONG', get: async () => { throw Error(); } }, { queue }), []);
});

test('Redis lease lookup checks are bounded by the timeout', async () => {
  assert.deepEqual(await selectStaleStreamsForReset([old], {
    ping: async () => 'PONG',
    get: () => new Promise(() => {}),
  }, { queue: { getJobs: async () => [] }, timeoutMs: 10 }), []);
});