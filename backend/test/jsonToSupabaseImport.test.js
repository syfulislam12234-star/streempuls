import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import bcrypt from 'bcryptjs';
import { importJsonData, safeUserRow } from '../scripts/importJsonToSupabase.js';

function memoryDb() {
  const tables = new Map();
  const calls = [];
  return {
    tables, calls,
    from(table) {
      return {
        async upsert(row, { onConflict }) {
          calls.push({ action: 'upsert', table, onConflict, row });
          const rows = tables.get(table) || [];
          const conflictKeys = onConflict.split(',').map((key) => key.trim());
          const index = rows.findIndex((existing) => conflictKeys.every((key) => existing[key] === row[key]));
          if (index < 0) rows.push({ ...row }); else rows[index] = { ...rows[index], ...row };
          tables.set(table, rows);
          return { error: null };
        },
        delete() {
          return {
            eq(field, value) {
              const rows = tables.get(table) || [];
              tables.set(table, rows.filter((row) => row[field] !== value));
              calls.push({ action: 'delete', table, field, value });
              return Promise.resolve({ error: null });
            },
          };
        },
        async insert(rows) {
          tables.set(table, [...(tables.get(table) || []), ...rows]);
          calls.push({ action: 'insert', table, rows });
          return { error: null };
        },
      };
    },
  };
}

async function writeStores(dir, { users, streams = [], assets = [], notifications = [], payment = {}, site = {} }) {
  const files = {
    users: users,
    streams,
    uploaded_assets: assets,
    notifications,
    payment_settings: payment,
    site_content: site,
  };
  await Promise.all(Object.entries(files).map(([name, value]) =>
    fs.writeFile(path.join(dir, `${name}.json`), JSON.stringify(value))));
}

test('JSON-to-Supabase importer dry-run plans rows without database mutations', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'json-import-dry-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await writeStores(dir, { users: [{ id: 'u1', email: 'u@example.test', password: 'private' }] });
  const db = memoryDb();
  const summary = await importJsonData({ database: db, dataDir: dir, dryRun: true, logger: { info() {}, warn() {} } });
  assert.equal(summary.imported.profiles, 1);
  assert.equal(summary.passwordResetRequired[0].id, 'u1');
  assert.equal(db.calls.length, 0);
  assert.equal(db.tables.size, 0);
  assert.equal(safeUserRow({ id: 'u', password: 'plaintext' }).password, undefined);
});

test('JSON-to-Supabase importer is idempotent and flags unhashed/plaintext users safely', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'json-import-live-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const validHash = await bcrypt.hash('correct horse', 4);
  await writeStores(dir, {
    users: [
      { id: 'hashed', email: 'hashed@example.test', password_hash: validHash, password: 'must-strip' },
      { id: 'plain', email: 'plain@example.test', password: 'do-not-import' },
      { id: 'missing', email: 'missing@example.test' },
    ],
    streams: [{ id: 's1', user_id: 'hashed', video_url: 'https://example.test/a.mp4', stream_key: 'secret', status: 'ready' }],
    assets: [{ key: 'asset-1', ownerUserId: 'hashed', fileName: 'a.mp4', status: 'confirmed', client_extra: 'kept-in-metadata' }],
    notifications: [{ id: 'legacy-notice', user_id: 'hashed', message: 'hello', is_read: false }],
    payment: { bkash_personal: '01700000000' },
    site: { support_whatsapp: '01800000000', terms_of_service: 'Terms' },
  });
  const db = memoryDb();
  const first = await importJsonData({ database: db, dataDir: dir, logger: { info() {}, warn() {} } });
  await importJsonData({ database: db, dataDir: dir, logger: { info() {}, warn() {} } });

  const importedUsers = db.tables.get('profiles');
  assert.equal(importedUsers.length, 3);
  assert.equal(importedUsers.find((row) => row.id === 'hashed').password_hash, validHash);
  assert.equal(Object.hasOwn(importedUsers[0], 'password'), false);
  for (const id of ['plain', 'missing']) {
    const user = importedUsers.find((row) => row.id === id);
    assert.equal(user.password_hash, null);
    assert.equal(user.needs_password_reset, true);
    assert.equal(Object.hasOwn(user, 'password'), false);
  }
  assert.deepEqual(first.passwordResetRequired.map((row) => row.id), ['plain', 'missing']);
  assert.equal(db.tables.get('streams').length, 1);
  assert.equal(db.tables.get('uploaded_assets').length, 1);
  assert.equal(db.tables.get('notifications').length, 1);
  assert.equal(db.tables.get('payment_gateway_settings').length, 1);
  assert.equal(db.tables.get('platform_settings').length, 1);
  assert.equal(db.tables.get('stream_destinations'), undefined);
});