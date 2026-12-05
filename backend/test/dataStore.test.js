import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {
  getPaymentSettings, getPublicPaymentSettings, getSiteContent, listNotifications, markNotificationRead,
  updatePaymentSettings, updateSiteContent, createAsset, listAssets, getAsset, patchAsset, deleteAsset,
} from '../dataStore.js';

function fakeDatabase(rows = []) {
  const calls = [];
  const db = { calls, from(table) {
    let filters = [];
    let upserted = null;
    const query = {
      select: () => query,
      update: (values) => { calls.push({ table, values }); return query; },
      upsert: (values, options) => { calls.push({ table, values, options }); upserted = values; return query; },
      eq: (field, value) => { filters.push([field, value]); return query; },
      order: () => query,
      maybeSingle: async () => ({ data: rows.find((row) => filters.every(([field, value]) => row[field] === value)) || null, error: null }),
      single: async () => ({ data: upserted, error: null }),
      then(resolve) { resolve({ data: rows.filter((row) => filters.every(([field, value]) => row[field] === value)), error: null }); },
    };
    query.select = () => query;
    return query;
  } };
  return db;
}

test('JSON store reads settings and scopes/marks notifications', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'data-store-'));
  const notifications = path.join(dir, 'notifications.json');
  const payment = path.join(dir, 'payment_settings.json');
  const site = path.join(dir, 'site_content.json');
  await fs.writeFile(notifications, JSON.stringify([{ id: 'n1', user_id: 'u1', is_read: false, created_at: '2026-01-01' }]));
  await fs.writeFile(payment, JSON.stringify({ bkash_personal: 'custom' }));
  await fs.writeFile(site, JSON.stringify({ id: 'site', tier_limits: { free: { maxStreams: 2 } } }));
  const db = fakeDatabase();
  assert.equal((await listNotifications(db, notifications, 'u1', 'json')).length, 1);
  assert.equal((await markNotificationRead(db, dir, notifications, 'n1', 'u1', 'json')).is_read, true);
  assert.equal((await getPaymentSettings(db, payment, { bkash_personal: 'default' }, 'json')).bkash_personal, 'custom');
  assert.equal((await getPublicPaymentSettings(db, payment, {}, 'json')).bkash_personal, 'custom');
  assert.deepEqual((await getSiteContent(db, site, {}, 'json')).tier_limits.free, { maxStreams: 2 });
  assert.equal((await updatePaymentSettings(db, dir, payment, { nagad_personal: 'json-update' }, {}, 'json')).nagad_personal, 'json-update');
  assert.equal((await updateSiteContent(db, dir, site, { version: '2.5' }, {}, 'json')).version, '2.5');
  assert.equal(db.calls.length, 0);
  await fs.rm(dir, { recursive: true, force: true });
});

test('Supabase store uses per-row notification updates and settings tables without JSON access', async () => {
  const db = fakeDatabase([
    { id: '11111111-1111-4111-8111-111111111111', user_id: 'u1', is_read: false, created_at: '2026-01-01' },
    { key: 'primary', bkash_personal: 'db' },
  ]);
  const rows = await listNotifications(db, 'C:\\must-not-read.json', 'u1', 'supabase');
  assert.equal(rows.length, 1);
  assert.equal((await markNotificationRead(db, '', '', rows[0].id, 'u1', 'supabase')).id, rows[0].id);
  const payment = await getPaymentSettings(db, '', { bkash_personal: 'default' }, 'supabase');
  assert.equal(payment.bkash_personal, 'db');
  assert.ok(db.calls.some((call) => call.table === 'notifications' && call.values.is_read === true));
  const siteDb = fakeDatabase([{ key: 'primary', site_content: { tier_limits: { pro: { maxStreams: 7 } } } }]);
  const site = await getSiteContent(siteDb, 'C:\\must-not-read.json', {}, 'supabase');
  assert.equal(site.tier_limits.pro.maxStreams, 7);
  const forbiddenPath = { [Symbol.toPrimitive]() { throw new Error('JSON file path was touched'); } };
  const forbiddenDb = fakeDatabase([
    { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', user_id: 'owner', legacy_id: 'legacy-notification-id', is_read: false, created_at: '2026-01-02' },
  ]);
  const legacyRows = await listNotifications(forbiddenDb, forbiddenPath, 'owner', 'supabase');
  assert.equal(legacyRows.length, 1);
  assert.equal((await markNotificationRead(forbiddenDb, forbiddenPath, forbiddenPath, 'legacy-notification-id', 'owner', 'supabase')).id,
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  assert.ok(forbiddenDb.calls.some(({ table }) => table === 'notifications'));
  assert.ok(forbiddenDb.calls.some(({ table, values }) => table === 'notifications' && values.is_read === true));
  const paymentDb = fakeDatabase([{ key: 'primary', bkash_personal: 'db-value', updated_at: '2026-01-03T00:00:00.000Z' }]);
  assert.equal((await getPaymentSettings(paymentDb, forbiddenPath, {}, 'supabase')).bkash_personal, 'db-value');
  assert.equal((await getPublicPaymentSettings(paymentDb, forbiddenPath, {}, 'supabase')).bkash_personal, 'db-value');
  assert.equal((await updatePaymentSettings(paymentDb, forbiddenPath, forbiddenPath, { nagad_personal: 'updated' }, {}, 'supabase')).bkash_personal, 'db-value');
  assert.ok(paymentDb.calls.some(({ table, options }) => table === 'payment_gateway_settings' && options.onConflict === 'key'));
  const siteData = { key: 'primary', site_content: { id: 'site_content', tier_limits: { free: { maxStreams: 9 } }, version: 'db' }, whatsapp_number: '555', updated_at: '2026-01-03T00:00:00.000Z' };
  const siteSettingsDb = fakeDatabase([siteData]);
  assert.equal((await getSiteContent(siteSettingsDb, forbiddenPath, { terms_of_service: 'fallback' }, 'supabase')).tier_limits.free.maxStreams, 9);
  await updateSiteContent(siteSettingsDb, forbiddenPath, forbiddenPath, { version: 'updated' }, {}, 'supabase');
  assert.ok(siteSettingsDb.calls.some(({ table, options }) => table === 'platform_settings' && options.onConflict === 'key'));
});

test('uploaded assets support JSON CRUD and Supabase per-row CRUD without JSON-path access', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'asset-store-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'uploaded_assets.json');
  const db = fakeDatabase();
  const asset = { key: 'media/json.mp4', ownerUserId: 'owner', fileName: 'json.mp4', status: 'pending' };
  await createAsset(db, dir, file, asset, 'json');
  assert.equal((await listAssets(db, file, 'owner', 'json')).length, 1);
  assert.equal((await patchAsset(db, dir, file, asset.key, 'owner', { status: 'confirmed' }, 'json')).status, 'confirmed');
  assert.equal(await deleteAsset(db, dir, file, asset.key, 'owner', 'json'), true);
  assert.deepEqual(await listAssets(db, file, 'owner', 'json'), []);

  const forbiddenPath = { [Symbol.toPrimitive]() { throw new Error('uploaded_assets.json accessed in Supabase mode'); } };
  const dbRows = [];
  const uploadedAssetColumns = new Set([
    'id', 'user_id', 'title', 'file_name', 'mime_type', 'file_size', 'duration_seconds', 'storage_provider',
    'storage_key', 'bucket_name', 'public_url', 'status', 'created_at', 'updated_at', 'key', 'owner_user_id',
    'content_type', 'size_bytes', 'file_size_mb', 'expected_size_bytes', 'expected_part_count', 'part_size_bytes',
    'multipart_upload_id', 'multipart_status', 'multipart_completed_at', 'url', 'source_url', 'source_object_key',
    'normalized', 'normalization_status', 'normalized_object_key', 'normalization_error', 'preprocess_profile',
    'preprocessing_started_at', 'preprocessing_encoding_started_at', 'preprocessing_ready_at', 'preprocessing_failed_at',
    'processed_at', 'deletion_started_at', 'deletion_error_at', 'status_before_deletion', 'resolution', 'codec',
    'title_suggestion', 'metadata', 'version',
  ]);
  const supabaseDb = {
    calls: [],
    from(table) {
      const query = { filters: [], values: null, action: 'select',
        select() { return this; },
        insert(values) { this.action = 'insert'; this.values = values; return this; },
        update(values) { this.action = 'update'; this.values = values; return this; },
        delete() { this.action = 'delete'; return this; },
        eq(field, value) { this.filters.push([field, value]); return this; },
        async maybeSingle() { return this.execute(); },
        async single() { return this.execute(); },
        then(resolve) {
          supabaseDb.calls.push({ table, action: this.action, values: this.values, filters: this.filters });
          const matches = (row) => this.filters.every(([field, value]) => row[field] === value);
          return Promise.resolve({ data: dbRows.filter(matches), error: null }).then(resolve);
        },
        async execute() {
          supabaseDb.calls.push({ table, action: this.action, values: this.values, filters: this.filters });
          if (this.values) {
            for (const column of Object.keys(this.values)) assert.ok(uploadedAssetColumns.has(column), `unknown uploaded_assets column ${column}`);
          }
          const matches = (row) => this.filters.every(([field, value]) => row[field] === value);
          let rows = dbRows.filter(matches);
          if (this.action === 'insert') {
            const row = { ...this.values }; dbRows.push(row); return { data: row, error: null };
          }
          if (this.action === 'update') {
            rows.forEach((row) => Object.assign(row, this.values));
          }
          if (this.action === 'delete') {
            rows.forEach((row) => dbRows.splice(dbRows.indexOf(row), 1));
          }
          return { data: rows[0] || null, error: null };
        },
      };
      return query;
    },
  };
  const stored = await createAsset(supabaseDb, forbiddenPath, forbiddenPath, {
    key: 'media/db.mp4', ownerUserId: 'owner', fileName: 'db.mp4', status: 'pending',
  }, 'supabase');
  assert.equal(stored.key, 'media/db.mp4');
  assert.equal((await listAssets(supabaseDb, forbiddenPath, 'owner', 'supabase')).length, 1);
  assert.equal((await getAsset(supabaseDb, forbiddenPath, 'media/db.mp4', 'owner', 'supabase')).status, 'pending');
  assert.equal((await patchAsset(supabaseDb, forbiddenPath, forbiddenPath, 'media/db.mp4', 'owner', { status: 'confirmed' }, 'supabase')).status, 'confirmed');
  assert.equal(await deleteAsset(supabaseDb, forbiddenPath, forbiddenPath, 'media/db.mp4', 'owner', 'supabase'), true);
  assert.ok(supabaseDb.calls.every((call) => call.table === 'uploaded_assets'));
  assert.ok(supabaseDb.calls.some((call) => call.action === 'insert'));
  assert.ok(supabaseDb.calls.some((call) => call.action === 'update'
    && call.filters.some(([field, value]) => field === 'key' && value === 'media/db.mp4')
    && call.filters.some(([field, value]) => field === 'owner_user_id' && value === 'owner')));
  assert.ok(supabaseDb.calls.some((call) => call.action === 'delete' && call.filters.some(([field, value]) => field === 'owner_user_id' && value === 'owner')));
});

test('Supabase asset reads/updates/deletes are owner-scoped and concurrent claims lose cleanly', async () => {
  const row = { key: 'media/race.mp4', owner_user_id: 'owner', status: 'pending', version: 1, metadata: {} };
  const calls = [];
  const db = { from(table) {
    let filters = []; let values; let action = 'select';
    const query = {
      select: () => query,
      update: (next) => { action = 'update'; values = next; return query; },
      delete: () => { action = 'delete'; return query; },
      eq: (field, value) => { filters.push([field, value]); return query; },
      maybeSingle: async () => {
        calls.push({ table, action, filters, values });
        const matches = filters.every(([field, value]) => row[field] === value);
        if (!matches) return { data: null, error: null };
        if (action === 'update') Object.assign(row, values);
        if (action === 'delete') return { data: { key: row.key }, error: null };
        return { data: { ...row }, error: null };
      },
      then(resolve) { calls.push({ table, action, filters, values }); return Promise.resolve({ data: [{ ...row }], error: null }).then(resolve); },
    };
    return query;
  } };
  const { claimAsset } = await import('../dataStore.js');
  const won = await claimAsset(db, '', row.key, 'owner', { status: 'confirmed' }, { status: 'pending' }, 'supabase');
  assert.equal(won.status, 'confirmed');
  const lost = await claimAsset(db, '', row.key, 'owner', { status: 'deleting' }, { status: 'pending' }, 'supabase');
  assert.equal(lost, null);
  assert.ok(calls.some(({ action, filters }) => action === 'update'
    && filters.some(([field, value]) => field === 'owner_user_id' && value === 'owner')
    && filters.some(([field, value]) => field === 'key' && value === row.key)
    && filters.some(([field, value]) => field === 'version' && value === 1)));
});