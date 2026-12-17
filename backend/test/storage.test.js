import assert from 'node:assert/strict';
import test from 'node:test';
import { SupabaseStorageAdapter } from '../storage.js';

test('Supabase metadata lookup returns exact object size and version validators', async () => {
  const adapter = new SupabaseStorageAdapter('stream-assets');
  const calls = [];
  adapter.client = {
    storage: {
      from(bucket) {
        return {
          async list(directory, options) {
            calls.push({ bucket, directory, options });
            return {
              data: [
                { name: 'clip-other.mp4', metadata: { size: 12 } },
                {
                  name: 'clip.mp4',
                  metadata: { size: 987, eTag: '"source-version"' },
                  updated_at: '2026-01-02T03:04:05.000Z',
                },
              ],
              error: null,
            };
          },
        };
      },
    },
  };

  const result = await adapter.headObject('media/uploads/clip.mp4');

  assert.deepEqual(calls, [{
    bucket: 'stream-assets',
    directory: 'media/uploads',
    options: { limit: 100, search: 'clip.mp4' },
  }]);
  assert.equal(result.ContentLength, 987);
  assert.equal(result.ETag, '"source-version"');
  assert.equal(result.LastModified.toISOString(), '2026-01-02T03:04:05.000Z');
});

test('Supabase metadata lookup rejects missing objects instead of caching an unknown version', async () => {
  const adapter = new SupabaseStorageAdapter('stream-assets');
  adapter.client = {
    storage: {
      from() {
        return { async list() { return { data: [], error: null }; } };
      },
    },
  };

  await assert.rejects(adapter.headObject('missing.mp4'), { name: 'NotFound' });
});
