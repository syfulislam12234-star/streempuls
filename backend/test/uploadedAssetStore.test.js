import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createUploadedAssetStore } from '../uploadedAssetStore.js';
import { confirmVideoUpload } from '../videoAssetCatalog.js';
import { createAsset } from '../dataStore.js';

function fakeSupabase() {
  const rows = [];
  const database = {
    rows,
    from(table) {
      assert.equal(table, 'uploaded_assets');
      let action = 'select';
      let values = null;
      const filters = [];
      const query = {
        select() { return query; },
        insert(next) { action = 'insert'; values = next; return query; },
        update(next) { action = 'update'; values = next; return query; },
        delete() { action = 'delete'; return query; },
        eq(field, value) { filters.push([field, value]); return query; },
        async maybeSingle() { const result = await execute(); return { ...result, data: Array.isArray(result.data) ? result.data[0] || null : result.data }; },
        async single() { const result = await execute(); return { ...result, data: Array.isArray(result.data) ? result.data[0] || null : result.data }; },
        then(resolve, reject) { return execute().then(resolve, reject); },
      };
      async function execute() {
        const matches = (row) => filters.every(([field, value]) => row[field] === value);
        let matched = rows.filter(matches);
        if (action === 'insert') {
          const row = { ...values };
          rows.push(row);
          matched = [row];
        } else if (action === 'update') {
          for (const row of matched) Object.assign(row, values);
        } else if (action === 'delete') {
          const deleted = [...matched];
          for (const row of deleted) rows.splice(rows.indexOf(row), 1);
          matched = deleted;
        }
        const data = action === 'select' ? matched : (matched[0] || null);
        return { data, error: null };
      }
      return query;
    },
  };
  return database;
}

for (const mode of ['json', 'supabase']) {
  test(`upload initiation and confirmation use the ${mode} asset store`, async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), `asset-init-confirm-${mode}-`));
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
    const database = fakeSupabase();
    const store = createUploadedAssetStore({
      database,
      dataDir,
      filePath: path.join(dataDir, 'uploaded_assets.json'),
      mode,
    });
    const pending = {
      key: 'media/clip.mp4', ownerUserId: 'owner-a', fileName: 'clip.mp4',
      contentType: 'video/mp4', status: 'pending', createdAt: new Date().toISOString(),
    };

    await store.create(pending);
    if (mode === 'supabase') {
      assert.equal(database.rows[0].key, pending.key, 'the upload key is persisted as the Supabase lookup key');
      assert.equal(database.rows[0].owner_user_id, pending.ownerUserId, 'the authenticated owner is persisted on the Supabase row');
      assert.equal(database.rows[0].user_id, pending.ownerUserId);
      assert.equal(database.rows[0].mime_type, pending.contentType);
      assert.equal(database.rows[0].content_type, pending.contentType);
      assert.equal(database.rows[0].status, 'pending');
      assert.equal(typeof database.rows[0].metadata, 'object');
      assert.equal(database.rows[0].key, pending.key);
      assert.equal(database.rows[0].storage_key, pending.key);
    }
    const found = await store.get(pending.key, 'owner-a');
    assert.equal(found?.ownerUserId, 'owner-a');
    assert.equal(found?.status, 'pending');
    assert.equal(await store.get(pending.key, 'owner-b'), null);

    const confirmed = await store.patch(pending.key, 'owner-a', {
      status: 'confirmed', sizeBytes: 12, url: 'https://assets.example/clip.mp4',
    });
    assert.equal(confirmed?.status, 'confirmed');
    assert.equal(confirmed?.sizeBytes, 12);
    if (mode === 'supabase') {
      assert.equal(database.rows[0].file_size, 12);
      assert.equal(database.rows[0].size_bytes, 12);
      assert.equal(database.rows[0].url, 'https://assets.example/clip.mp4');
      assert.equal(database.rows[0].source_object_key, undefined);
      assert.equal(database.rows[0].storage_key, pending.key);
      assert.equal((await store.get(pending.key, 'owner-a')).sizeBytes, 12);
    }
    assert.equal((await store.list('owner-a')).length, 1);
    assert.equal((await store.list('owner-b')).length, 0);

    const toConfirm = {
      key: 'media/confirm.mp4', ownerUserId: 'owner-a', fileName: 'confirm.mp4',
      contentType: 'video/mp4', status: 'pending', createdAt: new Date().toISOString(),
    };
    await store.create(toConfirm);
    const confirmation = await confirmVideoUpload(dataDir, {
      sourceKey: toConfirm.key,
      ownerUserId: 'owner-a',
      sizeBytes: 12,
      contentType: 'video/mp4',
      sourceUrl: 'https://assets.example/confirm.mp4',
      storageProvider: 'test',
    }, { database, mode });
    assert.equal(confirmation.kind, 'ready');
    assert.equal(confirmation.asset.ownerUserId, 'owner-a');
    assert.equal(confirmation.asset.status, 'confirmed');
    assert.equal((await store.get(toConfirm.key, 'owner-a')).status, 'confirmed');
    assert.deepEqual(await confirmVideoUpload(dataDir, {
      sourceKey: toConfirm.key,
      ownerUserId: 'different-owner',
      sizeBytes: 12,
      contentType: 'video/mp4',
      sourceUrl: 'https://assets.example/confirm.mp4',
      storageProvider: 'test',
    }, { database, mode }), { kind: 'missing', asset: null });
    assert.deepEqual(await confirmVideoUpload(dataDir, {
      sourceKey: 'media/unknown.mp4',
      ownerUserId: 'owner-a',
      sizeBytes: 12,
      contentType: 'video/mp4',
      sourceUrl: 'https://assets.example/unknown.mp4',
      storageProvider: 'test',
    }, { database, mode }), { kind: 'missing', asset: null });
  });
}

test('unknown and wrong-owner upload keys resolve as missing', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'asset-missing-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const store = createUploadedAssetStore({
    database: fakeSupabase(), dataDir, filePath: path.join(dataDir, 'uploaded_assets.json'), mode: 'json',
  });
  await store.create({ key: 'media/private.mp4', ownerUserId: 'owner-a', status: 'pending' });
  assert.equal(await store.get('media/not-found.mp4', 'owner-a'), null);
  assert.equal(await store.get('media/private.mp4', 'owner-b'), null);
});

test('Supabase uploaded asset insert errors are propagated to upload initiation', async () => {
  const insertError = new Error('uploaded_assets insert denied');
  const database = { from(table) {
    assert.equal(table, 'uploaded_assets');
    return { insert() { return this; }, select() { return this; },
      async single() { return { data: null, error: insertError }; } };
  } };
  await assert.rejects(createAsset(database, '', '', {
    key: 'media/failed.mp4', ownerUserId: 'owner-a', fileName: 'failed.mp4', status: 'pending',
  }, 'supabase'), (error) => error === insertError);
});