import assert from 'node:assert/strict';
import test from 'node:test';
import { requestStreamStop } from '../streamStopRequest.js';

test('stop intent is persisted before queue cleanup and worker notification', async () => {
  const steps = [];
  await requestStreamStop({
    redis: {},
    streamId: 'stop-order',
    markStopped: async (_redis, id) => { steps.push(`intent:${id}`); },
    discardJobs: async (id) => { steps.push(`discard:${id}`); },
    publishStop: async (id) => { steps.push(`publish:${id}`); },
  });

  assert.deepEqual(steps, ['intent:stop-order', 'discard:stop-order', 'publish:stop-order']);
});

test('a failed durable stop marker prevents queue cleanup and success notification', async () => {
  const steps = [];
  await assert.rejects(requestStreamStop({
    redis: {},
    streamId: 'marker-failure',
    markStopped: async () => { steps.push('intent'); throw new Error('Redis unavailable'); },
    discardJobs: async () => { steps.push('discard'); },
    publishStop: async () => { steps.push('publish'); },
  }), /Redis unavailable/);
  assert.deepEqual(steps, ['intent']);
});

test('queue cleanup failure is returned but stop delivery still proceeds under durable intent', async () => {
  const steps = [];
  const result = await requestStreamStop({
    redis: {},
    streamId: 'queue-failure',
    markStopped: async () => { steps.push('intent'); },
    discardJobs: async () => { steps.push('discard'); throw new Error('queue unavailable'); },
    publishStop: async () => { steps.push('publish'); },
  });
  assert.deepEqual(steps, ['intent', 'discard', 'publish']);
  assert.match(result.discardError.message, /queue unavailable/);
});

test('failed worker notification rejects instead of confirming an undelivered stop', async () => {
  const steps = [];
  await assert.rejects(requestStreamStop({
    redis: {},
    streamId: 'publish-failure',
    markStopped: async () => { steps.push('intent'); },
    discardJobs: async () => { steps.push('discard'); },
    publishStop: async () => { steps.push('publish'); throw new Error('pubsub unavailable'); },
  }), /pubsub unavailable/);
  assert.deepEqual(steps, ['intent', 'discard', 'publish']);
});