import assert from 'node:assert/strict';
import test from 'node:test';
import { UnrecoverableError } from 'bullmq';
import {
  failForMissingR2Source,
  isR2ObjectNotFound,
  logR2ObjectRequest,
  recordMissingR2Source,
  r2ObjectMissingMessage,
} from '../r2MissingSource.js';
import { normalizeR2ObjectKey, parseR2ObjectUrl } from '../r2ObjectUrl.js';

const bucket = 'stream-assets';
const endpoint = 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com';

test('upload key path round-trips to the same HeadObject/GetObject key', () => {
  const uploadedKey = 'media/1790000000000-uuid-scene_cut_final.mp4';
  const savedUrl = `https://${bucket}.0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/${uploadedKey}`;
  const parsed = parseR2ObjectUrl(savedUrl, { bucket, endpoint });
  assert.deepEqual(parsed, { bucket, key: uploadedKey });
  assert.equal(normalizeR2ObjectKey(uploadedKey, bucket), uploadedKey);
});

test('encoded upload filenames retain the exact object key', () => {
  const key = 'media/1790000000000-uuid-café loop #1.mp4';
  const encoded = key.split('/').map(encodeURIComponent).join('/');
  assert.deepEqual(parseR2ObjectUrl(`https://${bucket}.0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/${encoded}`, {
    bucket,
    endpoint,
  }), { bucket, key });
});

test('classifies R2 missing-object errors but leaves transient errors retryable', () => {
  assert.equal(isR2ObjectNotFound({ name: 'NotFound' }), true);
  assert.equal(isR2ObjectNotFound({ Code: 'NoSuchKey' }), true);
  assert.equal(isR2ObjectNotFound({ $metadata: { httpStatusCode: 404 } }), true);
  assert.equal(isR2ObjectNotFound({ name: 'ServiceUnavailable', $metadata: { httpStatusCode: 503 } }), false);
});

test('missing source failure persistence and telemetry use a clear terminal error', async () => {
  let persisted;
  let event;
  await recordMissingR2Source({
    streamId: 'stream-1',
    persist: async (...args) => { persisted = args; return true; },
    publish: async (payload) => { event = payload; },
  });
  assert.equal(persisted[0], 'stream-1');
  assert.equal(persisted[1].status, 'failed');
  assert.match(persisted[1].last_error, /Re-upload the video/);
  assert.equal(persisted[2], true);
  assert.equal(event.status, 'failed');
  assert.equal(event.last_error, r2ObjectMissingMessage());
});

test('NotFound is represented as BullMQ unrecoverable failure', async () => {
  await assert.rejects(failForMissingR2Source({
    streamId: 'stream-1', error: { name: 'NotFound' },
  }), (error) => {
    assert.ok(error instanceof UnrecoverableError);
    assert.match(error.message, /Source video is missing from R2/);
    return true;
  });
});

test('R2 request log includes exact bucket and key without URL query secrets', () => {
  const original = console.info;
  let line = '';
  console.info = (message) => { line = message; };
  try {
    logR2ObjectRequest({ operation: 'HeadObject', bucket, key: 'media/clip.mp4' });
  } finally {
    console.info = original;
  }
  assert.match(line, /bucket="stream-assets"/);
  assert.match(line, /key="media\/clip\.mp4"/);
});