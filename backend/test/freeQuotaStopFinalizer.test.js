import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { finalizeFreeQuotaStop, FREE_QUOTA_STOP_REASON, FREE_QUOTA_ACCOUNTING_ERROR, FREE_QUOTA_STOP_MESSAGE } from '../freeQuotaStopFinalizer.js';

test('quota exhaustion persists a stopped row, releases ownership, and publishes terminal status', async () => {
  const calls = [];
  const finalized = await finalizeFreeQuotaStop({
    streamId: 'free-stream',
    reason: FREE_QUOTA_STOP_REASON,
    now: '2026-12-17T12:00:00.000Z',
    updateOwnedStream: async (...args) => calls.push(['persist', ...args]),
    publishTelemetry: async (payload) => calls.push(['publish', payload]),
  });

  assert.equal(finalized, true);
  assert.deepEqual(calls[0], ['persist', {
    status: 'stopped', ffmpeg_pid: null, last_error: FREE_QUOTA_STOP_MESSAGE,
    updated_at: '2026-12-17T12:00:00.000Z', last_stopped_at: '2026-12-17T12:00:00.000Z',
  }, true]);
  assert.deepEqual(calls[1], ['publish', {
    streamId: 'free-stream', status: 'stopped', health_status: 'warning',
    last_error: FREE_QUOTA_STOP_MESSAGE, timestamp: '2026-12-17T12:00:00.000Z',
  }]);
});

test('quota accounting failures publish a failed state; unrelated stops are unchanged', async () => {
  const published = [];
  assert.equal(await finalizeFreeQuotaStop({
    streamId: 'free-stream', reason: FREE_QUOTA_ACCOUNTING_ERROR,
    updateOwnedStream: async () => {}, publishTelemetry: async (payload) => published.push(payload),
  }), true);
  assert.equal(published[0].status, 'failed');
  assert.equal(await finalizeFreeQuotaStop({
    streamId: 'paid-stream', reason: 'User requested stop',
    updateOwnedStream: async () => assert.fail('unrelated stop must not be finalized here'),
    publishTelemetry: async () => assert.fail('unrelated stop must not be published here'),
  }), false);
});

test('FFmpeg close path invokes quota finalization after an intentional stop', async () => {
  const source = await readFile(new URL('../worker.js', import.meta.url), 'utf8');
  const closeHandler = source.slice(source.indexOf("currentChild.once('close'"), source.indexOf("currentChild.once('close'") + 1800);
  assert.match(closeHandler, /if \(streamController\.isIntentionalStop \|\| isTerminated\)/);
  assert.match(closeHandler, /await finalizeFreeQuotaStop\(/);
});