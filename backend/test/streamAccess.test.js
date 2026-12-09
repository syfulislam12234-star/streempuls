import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import {
  authenticateBearerToken,
  canAccessStream,
  createStreamAuthMiddleware,
  getAccessibleStreams,
  getAuthorizedStream,
  isStreamAdmin,
  upsertUserToSupabase,
} from '../streamAccess.js';

const token = 'unit-test-session-token';
const owner = {
  id: 'owner-1',
  role: 'user',
  auth_token_hash: createHash('sha256').update(token).digest('hex'),
};
const other = {
  id: 'other-1',
  role: 'user',
  auth_token_hash: createHash('sha256').update('other-session').digest('hex'),
};
const admin = {
  id: 'admin-1',
  role: 'admin',
  auth_token_hash: createHash('sha256').update('admin-session').digest('hex'),
};
const ownerStream = { id: 's1', user_id: owner.id, stream_key: 'owner-key' };
const otherStream = { id: 's2', user_id: other.id, stream_key: 'other-key' };
const legacyStream = { id: 'legacy', stream_key: 'legacy-key' };

test('unauthenticated stream requests are rejected with 401', () => {
  const middleware = createStreamAuthMiddleware(() => [owner]);
  let responseStatus;
  let responseBody;
  let nextCalled = false;
  middleware({ get: () => undefined }, {
    status(status) { responseStatus = status; return this; },
    json(body) { responseBody = body; return this; },
  }, () => { nextCalled = true; });

  assert.equal(responseStatus, 401);
  assert.equal(responseBody.success, false);
  assert.equal(nextCalled, false);
});

test('invalid Bearer tokens are rejected even when x-user-id is supplied', () => {
  assert.equal(authenticateBearerToken('Bearer invalid-token', [owner]), null);
  const middleware = createStreamAuthMiddleware(() => [owner]);
  let responseStatus;
  middleware({ get: (name) => name === 'authorization' ? 'Bearer invalid-token' : owner.id }, {
    status(status) { responseStatus = status; return this; },
    json() { return this; },
  }, () => assert.fail('invalid token must not pass authentication'));
  assert.equal(responseStatus, 401);
});

test('a valid owner token authenticates and can access only its stream', () => {
  assert.equal(authenticateBearerToken(`Bearer ${token}`, [owner]), owner);
  assert.equal(canAccessStream(owner, ownerStream), true);
  assert.equal(canAccessStream(owner, otherStream), false);
  assert.equal(getAuthorizedStream(owner, [otherStream], otherStream.id), null);
});

test('stream list filtering prevents unrelated stream keys from being returned', () => {
  const visible = getAccessibleStreams(owner, [ownerStream, otherStream, legacyStream]);
  assert.deepEqual(visible, [ownerStream]);
  assert.equal(JSON.stringify(visible).includes('other-key'), false);
  assert.equal(JSON.stringify(visible).includes('legacy-key'), false);
});

test('verified admins can access all streams, including ownerless legacy records', () => {
  assert.equal(isStreamAdmin(admin), true);
  assert.equal(canAccessStream(admin, ownerStream), true);
  assert.equal(canAccessStream(admin, otherStream), true);
  assert.equal(canAccessStream(admin, legacyStream), true);
  assert.deepEqual(getAccessibleStreams(admin, [ownerStream, otherStream, legacyStream]), [ownerStream, otherStream, legacyStream]);
});

test('a caller-supplied admin role without a valid token does not authorize access', () => {
  const forgedAdmin = { id: 'attacker', role: 'admin' };
  assert.equal(authenticateBearerToken(undefined, [forgedAdmin]), null);
  assert.equal(canAccessStream(null, otherStream), false);
});

test('new custom-auth users are upserted into public.profiles with conflict handling by id', async () => {
  let insertedTable;
  let insertedUser;
  let options;
  const database = {
    from(table) {
      insertedTable = table;
      return {
        async upsert(user, upsertOptions) {
          insertedUser = user;
          options = upsertOptions;
          return { error: null };
        },
      };
    },
  };
  const user = {
    id: 'new-user',
    email: 'new@example.test',
    role: 'user',
    subscription_tier: 'business',
    subscription_status: 'unpaid',
    channel_limit: 4,
    created_at: '2026-01-02T03:04:05.000Z',
    password_hash: 'one-way-password-hash',
    password_salt: 'salt',
    auth_token_hash: 'one-way-token-hash',
  };

  await upsertUserToSupabase(user, database);

  assert.equal(insertedTable, 'profiles');
  assert.equal(insertedUser.id, user.id);
  assert.equal(insertedUser.email, user.email);
  assert.equal(insertedUser.created_at, user.created_at);
  assert.equal(insertedUser.subscription_status, 'unpaid');
  assert.equal(insertedUser.channel_limit, 4);
  assert.equal(insertedUser.max_bitrate_kbps, 8000);
  assert.equal(insertedUser.full_name, 'new');
  assert.equal(insertedUser.password_hash, user.password_hash);
  assert.equal(insertedUser.auth_token_hash, user.auth_token_hash);
  assert.deepEqual(options, { onConflict: 'id' });
});

test('user upsert rejects incomplete identity and credential payloads before database access', async () => {
  let databaseCalled = false;
  const database = {
    from() {
      databaseCalled = true;
      throw new Error('database must not be called for invalid payload');
    },
  };

  await assert.rejects(
    upsertUserToSupabase({ id: 'new-user', email: 'new@example.test' }, database),
    /required fields are missing \(password_hash, auth_token_hash\)/,
  );
  assert.equal(databaseCalled, false);
});

test('profile upsert excludes fields outside the public.profiles schema', async () => {
  let insertedUser;
  const database = {
    from() {
      return { async upsert(user) { insertedUser = user; return { error: null }; } };
    },
  };

  await upsertUserToSupabase({
    id: 'new-user',
    email: 'new@example.test',
    password_hash: 'hash',
    auth_token_hash: 'token-hash',
    password: 'must-not-be-persisted',
    clientOnly: true,
  }, database);

  assert.equal(insertedUser.id, 'new-user');
  assert.equal(insertedUser.email, 'new@example.test');
  assert.equal(insertedUser.password_hash, 'hash');
  assert.equal(insertedUser.auth_token_hash, 'token-hash');
  assert.equal(Object.hasOwn(insertedUser, 'password'), false);
  assert.equal(Object.hasOwn(insertedUser, 'clientOnly'), false);
});

test('profile upsert falls back to the weekly plan bitrate and a safe default for unknown tiers', async () => {
  const saved = [];
  const database = {
    from() {
      return { async upsert(user) { saved.push(user); return { error: null }; } };
    },
  };
  const credentials = { id: 'new-user', email: 'new@example.test', password_hash: 'hash', auth_token_hash: 'token-hash' };

  await upsertUserToSupabase({ ...credentials, subscription_tier: 'weekly' }, database);
  await upsertUserToSupabase({ ...credentials, id: 'other-user', subscription_tier: 'unknown' }, database);

  assert.equal(saved[0].max_bitrate_kbps, 6000);
  assert.equal(saved[1].max_bitrate_kbps, 4000);
});

test('enterprise profiles schema includes custom-auth credentials and legacy migration', () => {
  const schema = fs.readFileSync(new URL('../../supabase_enterprise_schema.sql', import.meta.url), 'utf8');
  const profilesTable = schema.match(/CREATE TABLE IF NOT EXISTS public\.profiles\s*\(([\s\S]*?)\n\);/i)?.[1];
  assert.ok(profilesTable, 'migration must create public.profiles');
  for (const column of [
    'id', 'email', 'full_name', 'created_at', 'updated_at', 'role',
    'subscription_tier', 'subscription_status', 'channel_limit',
    'password_hash', 'password_salt', 'auth_token_hash',
  ]) {
    assert.match(profilesTable, new RegExp(`^\\s*${column}\\s`, 'im'), `profiles table must define ${column}`);
  }
  assert.match(schema, /ADD COLUMN IF NOT EXISTS referred_by_code VARCHAR\(30\)/i);
  assert.match(schema, /INSERT INTO public\.profiles[\s\S]*FROM public\.users[\s\S]*ON CONFLICT DO NOTHING/i);
});

test('Supabase user sync failures are not swallowed', async () => {
  const supabaseError = {
    code: '23503',
    message: 'insert or update violates foreign key constraint',
    details: 'Key is not present in referenced table.',
    hint: 'Check the users foreign keys.',
  };
  const database = {
    from() {
      return { async upsert() { return { error: supabaseError }; } };
    },
  };
  const validUser = {
    id: 'new-user',
    email: 'new@example.test',
    password_hash: 'hash',
    password_salt: 'salt',
    auth_token_hash: 'token-hash',
  };

  const originalError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try {
    await assert.rejects(
      upsertUserToSupabase(validUser, database),
      /Unable to save the account profile to Supabase/,
    );
  } finally {
    console.error = originalError;
  }
  assert.equal(logged[0][0], '[Supabase] Failed to persist user profile; exact Supabase error object follows:');
  assert.equal(logged[1][0], supabaseError, 'log the original Supabase error object, not a reduced copy');
});
