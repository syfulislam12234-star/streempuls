import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import bcrypt from 'bcryptjs';
import { createUser, getUserByEmail, listUsers, updateUser } from '../dataStore.js';
import { authenticateBearerToken, createStoredUser, getStoredUserByEmail, getStoredUserById, createStreamAuthMiddleware, saveUser, verifyStoredPassword } from '../streamAccess.js';

class ProfilesDb {
  constructor(rows = []) { this.rows = rows; this.calls = []; }
  from(table) {
    assert.equal(table, 'profiles');
    const db = this;
    return {
      select() { this.action = 'select'; return this; },
      insert(values) { this.action = 'insert'; this.values = values; return this; },
      update(values) { this.action = 'update'; this.values = values; return this; },
      eq(field, value) { (this.filters ||= []).push([field, value]); return this; },
      matches(row) { return (this.filters || []).every(([field, value]) => row[field] === value); },
      maybeSingle() {
        const matches = db.rows.filter((row) => this.matches(row));
        if (this.action === 'insert') {
          return Promise.resolve().then(() => {
            if (db.rows.some((row) => row.email === this.values.email)) return { data: null, error: { code: '23505' } };
            db.rows.push({ ...this.values });
            return { data: { ...this.values }, error: null };
          });
        }
        if (this.action === 'update') {
          return Promise.resolve().then(() => {
            const row = db.rows.filter((candidate) => this.matches(candidate))[0];
            if (row) Object.assign(row, this.values);
            return { data: row ? { ...row } : null, error: null };
          });
        }
        return { data: matches[0] ? { ...matches[0] } : null, error: null };
      },
      async execute() { return this.maybeSingle(); },
      async single() { return this.maybeSingle(); },
      then(resolve, reject) {
        db.calls.push({ table, action: this.action || 'select', filters: this.filters || [], values: this.values });
        return Promise.resolve().then(async () => {
          const matches = db.rows.filter((row) => this.matches(row));
          if (this.action === 'update') {
            const row = matches[0];
            if (row) Object.assign(row, this.values);
            return { data: row ? [{ ...row }] : [], error: null };
          }
          return { data: matches.map((row) => ({ ...row })), error: null };
        }).then(resolve, reject);
      },
    };
  }
}

test('JSON user registration/login storage and bcrypt/scrypt verification remain supported', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'user-json-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'users.json');
  const bcryptHash = await bcrypt.hash('strong-password', 4);
  const user = { id: 'json-1', email: 'user@example.test', password_hash: bcryptHash, auth_token_hash: 'token-hash' };
  assert.equal((await createUser(null, dir, file, user, 'json')).id, user.id);
  assert.equal((await getUserByEmail(null, file, user.email, 'json')).id, user.id);
  assert.equal(await verifyStoredPassword(user, 'strong-password', { mode: 'json' }), 'valid');
  assert.equal(await verifyStoredPassword(user, 'wrong-password', { mode: 'json' }), 'invalid');
  const salt = 'legacy-salt';
  const scryptHash = crypto.scryptSync('legacy-password', salt, 64).toString('hex');
  assert.equal(await verifyStoredPassword({ password_hash: scryptHash, password_salt: salt }, 'legacy-password', { mode: 'json' }), 'valid');
  assert.equal(authenticateBearerToken('Bearer token', [{ auth_token_hash: crypto.createHash('sha256').update('token').digest('hex'), id: 'ok' }]).id, 'ok');
});

test('Supabase user CRUD uses profiles rows, hashed credentials, and never accesses users.json sentinel', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'user-supabase-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sentinel = path.join(dir, 'users.json');
  fs.writeFileSync(sentinel, 'untouched sentinel');
  const passwordHash = await bcrypt.hash('strong-password', 4);
  const db = new ProfilesDb();
  const user = { id: 'supabase-1', email: 'user@example.test', password_hash: passwordHash, auth_token_hash: 'token', updated_at: 'v1' };
  const created = await createUser(db, dir, sentinel, user, 'supabase');
  assert.equal(created.id, user.id);
  assert.equal((await getUserByEmail(db, sentinel, user.email, 'supabase')).id, user.id);
  assert.equal((await listUsers(db, sentinel, 'supabase')).length, 1);
  assert.equal(await verifyStoredPassword(db.rows[0], 'strong-password', { mode: 'supabase' }), 'valid');
  assert.equal(await createStoredUser(user, db, 'supabase'), null);
  const [replicaA, replicaB] = await Promise.all([
    updateUser(db, dir, sentinel, user.id, { full_name: 'Replica A' }, {
    mode: 'supabase', expectedUpdatedAt: 'v1',
    }),
    updateUser(db, dir, sentinel, user.id, { full_name: 'Replica B' }, {
    mode: 'supabase', expectedUpdatedAt: 'v1',
    }),
  ]);
  assert.equal([replicaA, replicaB].filter(Boolean).length, 1);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'untouched sentinel');
});

test('Supabase login requires password reset for legacy, plaintext, or explicitly flagged profiles', async () => {
  assert.equal(await verifyStoredPassword({ password: 'plaintext' }, 'plaintext', { mode: 'supabase' }), 'reset-required');
  assert.equal(await verifyStoredPassword({ password_hash: null }, 'whatever', { mode: 'supabase' }), 'reset-required');
  assert.equal(await verifyStoredPassword({ password_hash: 'not-a-hash', needs_password_reset: true }, 'whatever', { mode: 'supabase' }), 'reset-required');
});

test('legacy users.json accessors fail closed in Supabase mode', async () => {
  const access = await import('../streamAccess.js');
  await assert.rejects(access.readUsers(), /users\.json is unavailable/);
  assert.throws(() => access.writeUsers([]), /users\.json is unavailable/);
});

test('Supabase user lookup, auth, and profile access do not touch the users.json sentinel', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'user-sentinel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sentinel = path.join(dir, 'users.json');
  const sentinelContents = 'must remain untouched';
  fs.writeFileSync(sentinel, sentinelContents);
  const db = new ProfilesDb([{ id: 'profile-sentinel', email: 'sentinel@example.test' }]);

  assert.equal((await getStoredUserByEmail('sentinel@example.test', db, 'supabase', sentinel)).id, 'profile-sentinel');
  assert.equal((await getStoredUserById('profile-sentinel', db, 'supabase', sentinel)).id, 'profile-sentinel');
  assert.deepEqual(await listUsers(db, sentinel, 'supabase'), db.rows);

  const middleware = createStreamAuthMiddleware(
    () => assert.fail('legacy user lookup must not run'),
    { useSupabaseAuth: true, getSupabaseProfile: async () => db.rows[0] },
  );
  const request = { get: (name) => name === 'authorization' ? 'Bearer verified-session' : undefined };
  await new Promise((resolve, reject) => middleware(request, { status() { return this; }, json() {} }, (error) => error ? reject(error) : resolve()));
  assert.equal(request.streamUser.id, 'profile-sentinel');
  assert.equal(fs.readFileSync(sentinel, 'utf8'), sentinelContents);
});

test('two API replicas updating a profile with the same version have one winner', async () => {
  const db = new ProfilesDb([{ id: 'race', version: 7, full_name: 'Original' }]);
  const [left, right] = await Promise.all([
    updateUser(db, '', '', 'race', { full_name: 'Left' }, { mode: 'supabase', expectedVersion: 7 }),
    updateUser(db, '', '', 'race', { full_name: 'Right' }, { mode: 'supabase', expectedVersion: 7 }),
  ]);
  assert.equal([left, right].filter(Boolean).length, 1);
  assert.equal(db.rows[0].version, 8);
});