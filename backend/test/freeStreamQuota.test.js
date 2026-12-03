import assert from 'node:assert/strict';
import test from 'node:test';
import { createFreeStreamQuota, isFreeQuotaExhausted } from '../freeStreamQuota.js';

test('recognizes an exhausted live profile before a worker starts FFmpeg', () => {
  assert.equal(isFreeQuotaExhausted({ free_seconds_used: 3599 }), false);
  assert.equal(isFreeQuotaExhausted({ free_seconds_used: 3600 }), true);
  assert.equal(isFreeQuotaExhausted({ free_seconds_used: 5000 }), true);
});

test('stops a live Free stream when cumulative lifetime usage reaches 3600 seconds', async () => {
  let used = 3598;
  const stops = [];
  const quota = createFreeStreamQuota({
    maxSeconds: 3600,
    consumeSeconds: async (seconds) => {
      used = Math.min(3600, used + seconds);
      return { tracked: true, used_seconds: used, exhausted: used >= 3600 };
    },
    stop: async (reason) => stops.push(reason),
  });

  await quota.addSeconds(1);
  assert.equal(used, 3599);
  assert.deepEqual(stops, []);
  await quota.addSeconds(1);
  assert.equal(used, 3600);
  assert.deepEqual(stops, ['Free lifetime streaming quota exhausted']);
  await quota.addSeconds(5);
  assert.equal(used, 3600);
  assert.equal(stops.length, 1);
});

test('drains seconds added while the database usage update is in flight', async () => {
  const calls = [];
  const stops = [];
  let releaseFirst;
  const firstUpdate = new Promise((resolve) => { releaseFirst = resolve; });
  const quota = createFreeStreamQuota({
    maxSeconds: 3600,
    consumeSeconds: async (seconds) => {
      calls.push(seconds);
      if (calls.length === 1) await firstUpdate;
      const used = 3598 + calls.reduce((total, amount) => total + amount, 0);
      return { tracked: true, used_seconds: used, exhausted: used >= 3600 };
    },
    stop: async (reason) => stops.push(reason),
  });

  const first = quota.addSeconds(1);
  await Promise.resolve();
  const second = quota.addSeconds(1);
  releaseFirst();
  await Promise.all([first, second]);

  assert.deepEqual(calls, [1, 1]);
  assert.deepEqual(stops, ['Free lifetime streaming quota exhausted']);
});