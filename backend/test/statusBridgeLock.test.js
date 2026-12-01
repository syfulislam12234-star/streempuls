import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldPersistStatusEvent } from '../statusBridgeWrite.js';

test('status bridge broadcasts locally before checking the persistent-write lock', async () => {
  const source = await import('node:fs/promises').then((fs) => fs.readFile(new URL('../server.js', import.meta.url), 'utf8'));
  const broadcastAt = source.indexOf('broadcastStreamTelemetry(payload.streamId, payload);');
  const lockAt = source.indexOf('shouldPersistStatusEvent(redisClient, payload.streamId, eventTs)');
  const persistAt = source.indexOf('writeStreams(streams);', lockAt);
  assert.ok(broadcastAt >= 0 && broadcastAt < lockAt);
  assert.ok(lockAt < persistAt);
});

test('lock acquired permits persistent status write', async () => {
  assert.equal(await shouldPersistStatusEvent({ set: async () => 'OK' }, 's1', 123), true);
});

test('lock held by another instance skips persistent status write', async () => {
  assert.equal(await shouldPersistStatusEvent({ set: async () => null }, 's1', 123), false);
});

test('lock error fails open and permits persistent status write', async () => {
  assert.equal(await shouldPersistStatusEvent({ set: async () => { throw new Error('offline'); } }, 's1', 123), true);
});

test('missing timestamp persists without requiring a Redis lock', async () => {
  let called = false;
  assert.equal(await shouldPersistStatusEvent({ set: async () => { called = true; } }, 's1', 0), true);
  assert.equal(called, false);
});