import assert from 'node:assert/strict';
import test from 'node:test';
import { hasUploadStreamReference } from '../uploadStreamReferences.js';

const asset = { url: 'https://media.test/video', source_url: 'https://media.test/source', normalized_object_key: 'processed/video' };

test('Supabase mode checks persisted stream references without reading the JSON store', async () => {
  let selected;
  const database = { from(table) {
    assert.equal(table, 'streams');
    return { select(columns) {
      selected = columns;
      return Promise.resolve({ data: [{ video_url: asset.url, normalized_object_key: null }], error: null });
    } };
  } };
  const referenced = await hasUploadStreamReference({
    mode: 'supabase', database, streamsFile: 'unused',
    readStreams: () => { throw new Error('JSON reads are unavailable'); }, asset,
  });
  assert.equal(referenced, true);
  assert.equal(selected, 'video_url,normalized_object_key');
});

test('JSON mode keeps using its stream catalog and checks every supported reference', async () => {
  for (const stream of [
    { video_url: asset.source_url },
    { normalized_object_key: asset.normalized_object_key },
  ]) {
    assert.equal(await hasUploadStreamReference({
      mode: 'json', database: null, streamsFile: 'streams.json',
      readStreams: () => [stream], asset,
    }), true);
  }
});

test('Supabase lookup errors reject rather than allowing a referenced upload to be deleted', async () => {
  await assert.rejects(hasUploadStreamReference({
    mode: 'supabase',
    database: { from: () => ({ select: async () => ({ data: null, error: new Error('database unavailable') }) }) },
    readStreams: () => [], asset,
  }), /database unavailable/);
});
