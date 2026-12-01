import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { enqueueStreamStart } from '../streamStart.js';
import {
  buildStreamInsertPayload,
  ensureStreamRecord,
  getRunningStreamSynchronizationState,
  StreamPersistenceError,
} from '../streamPersistence.js';

const sampleStream = (overrides = {}) => ({
  id: '550e8400-e29b-41d4-a716-446655440000',
  user_id: '550e8400-e29b-41d4-a716-446655440001',
  title: 'Private broadcast',
  description: 'description',
  video_url: 'https://storage.example/video.mp4',
  stream_key: 'private-test-key',
  rtmp_server_url: 'rtmp://a.rtmp.youtube.com/live2',
  status: 'idle',
  direct_copy_mode: true,
  is_looping: true,
  orientation: 'vertical',
  category: 'Music',
  visibility: 'scheduled',
  scheduled_for: '2030-01-01T00:00:00.000Z',
  normalized: true,
  normalization_status: 'ready',
  normalized_object_key: 'normalized/user/video.mp4',
  normalization_error: null,
  destinations: [{
    id: 'client-id-is-not-a-db-column',
    platform: 'custom',
    label: 'Backup',
    rtmpServerUrl: 'rtmps://backup.example/app',
    streamKey: 'backup-private-key',
    isEnabled: true,
  }],
  ...overrides,
});

const sampleOwner = (stream = sampleStream()) => ({
  id: stream.user_id || '550e8400-e29b-41d4-a716-446655440001',
  email: 'creator@example.test',
  full_name: 'Creator',
});

async function assertRejectsWithCode(operation, expectedCode) {
  let caught;
  try { await operation; } catch (error) { caught = error; }
  assert.ok(caught instanceof Error, `expected rejection with code ${expectedCode}, but the operation resolved`);
  assert.equal(caught.code, expectedCode, `unexpected rejection: ${caught.message}`);
  return caught;
}

class FakeQuery {
  constructor(db, table) {
    this.db = db;
    this.table = table;
    this.filters = [];
  }
  select(columns) { this.columns = columns; return this; }
  eq(column, value) { this.filters.push([column, value]); return this; }
  is(column, value) { this.filters.push([column, value]); return this; }
  async maybeSingle() {
    const lookupError = this.db.lookupErrors?.[this.table];
    if (lookupError) return { data: null, error: lookupError };
    if (this.action === 'update') {
      if (this.db.streamUpdateError) return { data: null, error: this.db.streamUpdateError };
      const row = this.db[this.table].find((item) => this.filters.every(([key, value]) => item[key] === value));
      if (!row) return { data: null, error: null };
      Object.assign(row, this.payload);
      return { data: { ...row }, error: null };
    }
    const row = this.db[this.table].find((item) => this.filters.every(([key, value]) => item[key] === value));
    return { data: row ? { ...row } : null, error: null };
  }
  update(payload) { this.action = 'update'; this.payload = payload; return this; }
  delete() { this.action = 'delete'; return this; }
  async then(resolve, reject) {
    try {
      if (this.action === 'update') {
        if (this.db.streamUpdateError) return resolve({ data: null, error: this.db.streamUpdateError });
        const rows = this.db[this.table].filter((item) => this.filters.every(([key, value]) => item[key] === value));
        rows.forEach((row) => Object.assign(row, this.payload));
        return resolve({ data: null, error: null });
      }
      if (this.action === 'delete') {
        if (this.db.destinationDeleteError) return resolve({ data: null, error: this.db.destinationDeleteError });
        this.db[this.table] = this.db[this.table].filter((item) => !this.filters.every(([key, value]) => item[key] === value));
        return resolve({ data: null, error: null });
      }
      const rows = this.db[this.table].filter((item) => this.filters.every(([key, value]) => item[key] === value));
      resolve({ data: rows.map((row) => ({ ...row })), error: null });
    } catch (error) { reject(error); }
  }
}

class FakeInsert {
  constructor(db, table, payload) {
    this.db = db;
    this.table = table;
    this.payload = payload;
  }
  select() { return this; }
  async maybeSingle() { return this.execute(); }
  async execute() {
    if (this.table === 'profiles') {
      if (this.db.profileUnknownColumn && Object.hasOwn(this.payload, 'subscription_tier')) {
        return { data: null, error: { code: 'PGRST204' } };
      }
      if (this.db.profileInsertError) return { data: null, error: this.db.profileInsertError };
      this.db.profiles.push({ ...this.payload });
      return { data: { id: this.payload.id, email: this.payload.email }, error: null };
    }
    if (this.table === 'streams') {
      if (this.db.concurrentStreamInsert) {
        this.db.streams.push({ ...this.payload });
        return { data: null, error: { code: '23505' } };
      }
      if (this.db.insertError) return { data: null, error: this.db.insertError };
      this.db.streams.push({ ...this.payload });
      return { data: null, error: null };
    }
    if (this.table === 'stream_destinations') {
      if (this.db.concurrentDestinationInsert) {
        this.db.stream_destinations.push(...this.payload.map((row) => ({ ...row })));
        return { data: null, error: { code: '23505' } };
      }
      if (this.db.destinationInsertError) return { data: null, error: this.db.destinationInsertError };
      this.db.stream_destinations.push(...this.payload.map((row) => ({ ...row })));
      return { data: null, error: null };
    }
    throw new Error('Unexpected profile insert');
  }
  then(resolve, reject) { return this.execute().then(resolve, reject); }
}

// Upsert semantics: update an existing row matched by `id`, otherwise insert.
// Mirrors the real Supabase client so the concurrent-writer path can be exercised.
class FakeUpsert {
  constructor(db, table, payload) {
    this.db = db;
    this.table = table;
    this.payload = payload;
  }
  async execute() {
    if (this.table === 'streams') {
      if (this.db.insertError) return { data: null, error: this.db.insertError };
      if (this.db.concurrentStreamInsert) {
        // Simulate another writer winning the insert race: the row now exists
        // and our upsert reports a unique-violation so the confirm-retry path runs.
        const existing = this.db.streams.find((row) => row.id === this.payload.id);
        if (!existing) this.db.streams.push({ ...this.payload });
        return { data: null, error: { code: '23505' } };
      }
      const existing = this.db.streams.find((row) => row.id === this.payload.id);
      if (existing) return { data: null, error: { code: '23505' } };
      this.db.streams.push({ ...this.payload });
      return { data: null, error: null };
    }
    const insert = new FakeInsert(this.db, this.table, this.payload);
    return insert.execute();
  }
  then(resolve, reject) { return this.execute().then(resolve, reject); }
}

class FakeDatabase {
  constructor() {
    this.streams = [];
    this.profiles = [];
    this.stream_destinations = [];
    this.insertError = null;
    this.concurrentStreamInsert = false;
    this.profileInsertError = null;
    this.profileUnknownColumn = false;
    this.destinationInsertError = null;
    this.destinationDeleteError = null;
    this.streamUpdateError = null;
    this.concurrentDestinationInsert = false;
    this.authUser = null;
    this.auth = { admin: { getUserById: async (id) => ({
      data: { user: this.authUser?.id === id ? this.authUser : null },
      error: null,
    }) } };
    this.rejectNonUuidProfileIds = false;
    this.lookupErrors = {};
  }
  from(table) {
    assert.ok(['streams', 'profiles', 'stream_destinations'].includes(table));
    return {
      select: () => {
        const query = new FakeQuery(this, table);
        const originalMaybeSingle = query.maybeSingle.bind(query);
        query.maybeSingle = async () => {
          if (table === 'profiles' && this.rejectNonUuidProfileIds
            && query.filters.some(([column, value]) => column === 'id' && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))) {
            return { data: null, error: { code: '22P02' } };
          }
          return originalMaybeSingle();
        };
        return query;
      },
      insert: (payload) => new FakeInsert(this, table, payload),
      upsert: (payload) => new FakeUpsert(this, table, payload),
      update: (payload) => new FakeQuery(this, table).update(payload),
      delete: () => new FakeQuery(this, table).delete(),
    };
  }
}

test('parent insert contains only base streams columns and persists destinations relationally', async () => {
  const database = new FakeDatabase();
  const stream = sampleStream();
  const payload = buildStreamInsertPayload(stream);
  assert.equal(Object.hasOwn(payload, 'destinations'), false);
  assert.equal(Object.hasOwn(payload, 'orientation'), false);
  for (const column of ['title', 'description', 'category', 'visibility', 'scheduled_for', 'orientation', 'audience', 'thumbnail_url']) {
    assert.equal(Object.hasOwn(payload, column), false, `${column} is local presentation metadata, not a persisted streams column`);
  }
  assert.equal(Object.hasOwn(payload, 'youtube_broadcast_id'), false);
  assert.equal(Object.hasOwn(payload, 'youtube_live_stream_id'), false);
  assert.equal(Object.hasOwn(payload, 'id'), true);

  assert.equal(await ensureStreamRecord(database, stream, sampleOwner(stream)), true);
  assert.equal(database.profiles.length, 1);
  assert.equal(database.streams.length, 1);
  assert.equal(Object.hasOwn(database.streams[0], 'destinations'), false);
  assert.deepEqual(database.stream_destinations, [{
    stream_id: stream.id,
    platform: 'custom',
    destination_label: 'Backup',
    rtmp_server_url: 'rtmps://backup.example/app',
    stream_key: 'backup-private-key',
    is_enabled: true,
  }]);
});

test('enterprise schema declares every worker stream column and service-role access', () => {
  const schema = fs.readFileSync(new URL('../../supabase_enterprise_schema.sql', import.meta.url), 'utf8');
  const createStreams = schema.match(/CREATE TABLE IF NOT EXISTS public\.streams\s*\(([\s\S]*?)\n\);/i)?.[1];
  assert.ok(createStreams, 'the migration must create public.streams before dependent tables');
  const alterStreams = schema.match(/ALTER TABLE public\.streams\s+([\s\S]*?);/i)?.[1];
  assert.ok(alterStreams, 'existing streams tables must have a compatibility migration');

  for (const column of Object.keys(buildStreamInsertPayload(sampleStream()))) {
    assert.match(createStreams, new RegExp(`^\\s*${column}\\s`, 'im'), `streams schema must define ${column}`);
  }
  for (const column of ['normalized', 'normalization_status', 'normalized_object_key', 'normalization_error']) {
    assert.match(alterStreams, new RegExp(`ADD COLUMN IF NOT EXISTS ${column}\\b`, 'i'), `existing streams tables must upgrade ${column}`);
  }
  for (const column of ['title', 'description', 'category', 'visibility', 'scheduled_for', 'orientation', 'audience', 'thumbnail_url']) {
    assert.doesNotMatch(createStreams, new RegExp(`^\\s*${column}\\s`, 'im'), `new streams tables must omit ${column}`);
    assert.match(alterStreams, new RegExp(`DROP COLUMN IF EXISTS ${column}\\b`, 'i'), `existing streams tables must drop ${column}`);
  }
  assert.doesNotMatch(createStreams, /youtube_(?:broadcast_id|live_stream_id)/i, 'new schemas do not store YouTube Data API IDs');
  assert.doesNotMatch(alterStreams, /youtube_(?:broadcast_id|live_stream_id)/i, 'upgrade queries do not expect YouTube Data API IDs');
  assert.match(schema, /ALTER TABLE public\.streams\s+[\s\S]*ADD COLUMN IF NOT EXISTS ffmpeg_pid/i);
  assert.match(schema, /ALTER TABLE public\.streams ENABLE ROW LEVEL SECURITY/i);
  assert.match(schema, /GRANT ALL ON TABLE public\.streams, public\.stream_destinations TO service_role/i);

  const legacySchemas = [
    fs.readFileSync(new URL('../../src/data/supabase_schema.sql', import.meta.url), 'utf8'),
    fs.readFileSync(new URL('../../src/data/rawSql.ts', import.meta.url), 'utf8'),
  ];
  for (const legacySchema of legacySchemas) {
    const streamTable = legacySchema.match(/CREATE TABLE IF NOT EXISTS public\.streams\s*\(([\s\S]*?)\n\s*\);/i)?.[1];
    assert.ok(streamTable, 'every checked-in schema template must define public.streams');
    assert.doesNotMatch(streamTable, /^\s*(?:title|description|category|visibility|scheduled_for|orientation|audience|thumbnail_url)\s/im);
  }

  const schemaModel = fs.readFileSync(new URL('../../src/data/schemaData.ts', import.meta.url), 'utf8');
  const streamsModel = schemaModel.match(/name: 'streams',[\s\S]*?columns: \[([\s\S]*?)\n    \]/)?.[1];
  assert.ok(streamsModel, 'schema browser must define a streams model');
  assert.doesNotMatch(streamsModel, /name: '(?:title|description|category|visibility|scheduled_for|orientation|audience|thumbnail_url)'/);
});

test('backend stream queries only select columns declared by the current schema', () => {
  const schema = fs.readFileSync(new URL('../../supabase_enterprise_schema.sql', import.meta.url), 'utf8');
  const createStreams = schema.match(/CREATE TABLE IF NOT EXISTS public\.streams\s*\(([\s\S]*?)\n\);/i)?.[1] || '';
  const schemaColumns = new Set([
    'fencing_generation', // Added by supabase_stream_fencing_phase1.sql, not the base schema.
    ...[...createStreams.matchAll(/^\s*([a-z_][a-z\d_]*)\s+/gim)].map((match) => match[1]),
    ...[...schema.matchAll(/ADD COLUMN IF NOT EXISTS\s+([a-z_][a-z\d_]*)/gim)].map((match) => match[1]),
  ]);
  const fencingMigration = fs.readFileSync(new URL('../../supabase_stream_fencing_phase1.sql', import.meta.url), 'utf8');
  assert.match(fencingMigration, /ADD COLUMN IF NOT EXISTS fencing_generation BIGINT NOT NULL DEFAULT 0/i);
  const queryFiles = [
    '../server.js',
    '../streamPersistence.js',
    '../streamStart.js',
    '../streamOwnership.js',
    '../streamChannelLimit.js',
    '../worker.js',
  ];
  const runtimeSources = queryFiles.map((file) => fs.readFileSync(new URL(file, import.meta.url), 'utf8'));

  assert.doesNotMatch(runtimeSources.join('\n'), /youtube_(?:broadcast_id|live_stream_id)|youtubeAccessToken|youtube_oauth_tokens/i);

  for (const [fileIndex, source] of runtimeSources.entries()) {
    const streamQueries = source.matchAll(/\.from\(['"]streams['"]\)(?:(?!\.from\(['"])[\s\S]){0,500}?\.select\(['"]([^'"]+)['"]/g);
    for (const query of streamQueries) {
      if (query[1] === '*') continue;
      for (const column of query[1].split(',').map((field) => field.trim())) {
        assert.ok(schemaColumns.has(column), `${queryFiles[fileIndex]} selects undeclared streams column ${column}`);
      }
    }
  }
  assert.doesNotMatch(runtimeSources[1], /(?:title|description|category|visibility|scheduled_for|orientation|audience|thumbnail_url)/i);

  const frontendTypes = fs.readFileSync(new URL('../../src/services/apiClient.ts', import.meta.url), 'utf8');
  const persistedType = frontendTypes.match(/export interface PersistedStreamRow\s*\{([\s\S]*?)\n\}/)?.[1];
  assert.ok(persistedType, 'frontend types must declare the Supabase persisted stream row');
  assert.doesNotMatch(persistedType, /\b(?:title|description|category|visibility|scheduled_for|orientation|audience|thumbnail_url)\b/);
});

test('missing stream column errors report the exact column and redacted attempted query', async () => {
  const database = new FakeDatabase();
  database.insertError = {
    code: 'PGRST204',
    message: "Could not find the 'normalized_object_key' column of 'streams' in the schema cache",
  };
  const errors = [];
  const originalConsoleError = console.error;
  console.error = (...args) => errors.push(args);

  try {
    const error = await assertRejectsWithCode(
      ensureStreamRecord(database, sampleStream(), sampleOwner()),
      'STREAM_INSERT_FAILED',
    );

    assert.equal(error.missingColumn, 'normalized_object_key');
    assert.ok(error.checkedColumns.includes('normalized_object_key'));
    assert.match(error.attemptedQuery, /^UPSERT INTO public\.streams \(/);
    assert.match(error.attemptedQuery, /normalized_object_key/);
    assert.match(error.message, /Missing column: normalized_object_key/);
    assert.match(error.message, /Attempted query: UPSERT INTO public\.streams/);
    assert.doesNotMatch(error.attemptedQuery, /private-test-key|creator@example/);
    assert.equal(errors[0][0], '[Supabase Schema Error]');
    assert.equal(errors[0][1].missingColumn, 'normalized_object_key');
    assert.equal(errors[0][1].attemptedQuery, error.attemptedQuery);
  } finally {
    console.error = originalConsoleError;
  }
});

test('automatically provisions a conservative default profile for a verified local user', async () => {
  const database = new FakeDatabase();
  const stream = sampleStream();
  const owner = sampleOwner(stream);

  await ensureStreamRecord(database, stream, owner);

  assert.deepEqual(database.profiles[0], {
    id: owner.id,
    email: owner.email,
    full_name: owner.full_name,
    role: 'user',
    subscription_tier: 'free',
    subscription_status: 'unpaid',
    channel_limit: 1,
    video_limit: 1,
    duration_days: 3,
    hour_limit: 10,
    has_watermark: true,
    is_brand_free: false,
    price_bdt: 0,
  });
});

test('resolves an ID mismatch by exact authenticated email without overwriting the profile', async () => {
  const database = new FakeDatabase();
  const stream = sampleStream();
  const owner = sampleOwner(stream);
  const existingProfile = { id: 'canonical-profile-id', email: owner.email, role: 'user' };
  database.profiles.push(existingProfile);

  await ensureStreamRecord(database, stream, owner);

  assert.deepEqual(database.profiles, [existingProfile]);
  assert.equal(database.streams[0].user_id, existingProfile.id);
});

test('resolves non-UUID local IDs by exact email against a UUID profile schema', async () => {
  const database = new FakeDatabase();
  database.rejectNonUuidProfileIds = true;
  const stream = sampleStream({ user_id: 'local-user-id' });
  const owner = { id: 'local-user-id', email: 'creator@example.test', full_name: 'Creator' };
  const profile = { id: '550e8400-e29b-41d4-a716-446655440099', email: owner.email, role: 'user' };
  database.profiles.push(profile);

  await ensureStreamRecord(database, stream, owner);

  assert.equal(database.profiles.length, 1);
  assert.equal(database.streams[0].user_id, profile.id);
});

test('supports UUID/Auth-linked profile schema only for a matching existing Auth user', async () => {
  const database = new FakeDatabase();
  database.profileUnknownColumn = true;
  const stream = sampleStream();
  const owner = sampleOwner(stream);
  database.authUser = { id: owner.id, email: owner.email };

  await ensureStreamRecord(database, stream, owner);

  assert.deepEqual(database.profiles[0], {
    id: owner.id,
    email: owner.email,
    full_name: owner.full_name,
    role: 'user',
  });
});

test('does not create a new Supabase Auth identity when UUID schema profile is missing', async () => {
  const database = new FakeDatabase();
  database.profileUnknownColumn = true;
  const stream = sampleStream();

  await assertRejectsWithCode(ensureStreamRecord(database, stream, sampleOwner(stream)), 'SUPABASE_AUTH_USER_REQUIRED');
  assert.equal(database.profiles.length, 0);
  assert.equal(database.streams.length, 0);
});

test('preserves ignored disabled placeholder destinations without storing invalid rows', async () => {
  const database = new FakeDatabase();
  const stream = sampleStream({ destinations: [{ platform: 'custom', label: '', rtmpServerUrl: '', streamKey: '', isEnabled: false }] });

  assert.equal(await ensureStreamRecord(database, stream, sampleOwner(stream)), true);
  assert.deepEqual(database.stream_destinations, []);
});

test('rejects incomplete enabled destinations before profile or stream insert', async () => {
  const database = new FakeDatabase();
  const stream = sampleStream({ destinations: [{ platform: 'custom', label: '', rtmpServerUrl: '', streamKey: '', isEnabled: true }] });

  await assertRejectsWithCode(ensureStreamRecord(database, stream, sampleOwner(stream)), 'INVALID_DESTINATION');
  assert.equal(database.profiles.length, 0);
  assert.equal(database.streams.length, 0);
});

test('rejects a configuration sync for an actively owned existing stream', async () => {
  const database = new FakeDatabase();
  const stream = sampleStream({ destinations: [] });
  database.profiles.push({ id: stream.user_id, email: 'creator@example.test' });
  const existing = {
    id: stream.id,
    user_id: stream.user_id,
    video_url: stream.video_url,
    stream_key: stream.stream_key,
    rtmp_server_url: stream.rtmp_server_url,
    status: 'live',
    worker_node_id: 'current-owner',
    last_heartbeat: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  database.streams.push(existing);

  await assertRejectsWithCode(ensureStreamRecord(database, stream, sampleOwner(stream)), 'STREAM_ALREADY_ACTIVE');
  assert.deepEqual(database.streams, [existing]);
});

test('preserves matching existing relational destinations without duplicate writes', async () => {
  const database = new FakeDatabase();
  const stream = sampleStream();
  database.profiles.push({ id: stream.user_id, email: 'creator@example.test' });
  database.streams.push(buildStreamInsertPayload(stream));
  database.stream_destinations.push({
    stream_id: stream.id, platform: 'custom', destination_label: 'Backup',
    rtmp_server_url: 'rtmps://backup.example/app', stream_key: 'backup-private-key', is_enabled: true,
  });

  assert.equal(await ensureStreamRecord(database, stream, sampleOwner(stream)), false);
  assert.equal(database.stream_destinations.length, 1);
});

test('replaces changed existing destinations for the same stream owner', async () => {
  const database = new FakeDatabase();
  const stream = sampleStream();
  database.profiles.push({ id: stream.user_id, email: 'creator@example.test' });
  database.streams.push(buildStreamInsertPayload(stream));
  database.stream_destinations.push({
    stream_id: stream.id, platform: 'custom', destination_label: 'Old Backup',
    rtmp_server_url: 'rtmps://old.example/app', stream_key: 'old-key', is_enabled: true,
  });

  assert.equal(await ensureStreamRecord(database, stream, sampleOwner(stream)), false);
  assert.deepEqual(database.stream_destinations, [{
    stream_id: stream.id, platform: 'custom', destination_label: 'Backup',
    rtmp_server_url: 'rtmps://backup.example/app', stream_key: 'backup-private-key', is_enabled: true,
  }]);
});

test('updates changed source fields for the same owner without changing stream ownership', async () => {
  const database = new FakeDatabase();
  const stream = sampleStream({
    video_url: 'https://storage.example/updated-video.mp4',
    stream_key: 'updated-private-key',
    rtmp_server_url: 'rtmps://a.rtmp.youtube.com/live2',
    destinations: [],
    normalized: true,
    normalization_status: 'ready',
    normalized_object_key: 'processed/updated-video.mp4',
    preprocess_profile: 'youtube-stream-copy-v1',
  });
  database.profiles.push({ id: stream.user_id, email: 'creator@example.test' });
  const previous = buildStreamInsertPayload(sampleStream({ destinations: [] }));
  const previousUpdatedAt = previous.updated_at;
  database.streams.push({ ...previous, worker_node_id: null, fencing_generation: 0, status: 'idle', last_heartbeat: null, updated_at: '2026-01-01T00:00:00.000Z' });

  const queue = {
    async getJob() { return null; },
    async getJobs() { return []; },
    async add(_name, _data, options) { return { id: options.jobId }; },
  };
  const result = await enqueueStreamStart({
    redis: { async set() { return 'OK'; }, async eval() { return 1; } },
    queue,
    streamId: stream.id,
    getStream: async () => stream,
    getSubscriptionTier: async () => 'free',
    markStarting: async () => {},
    ensureStreamRecord: (current) => ensureStreamRecord(database, current, sampleOwner(current)),
  });
  assert.equal(result.kind, 'started');
  assert.equal(database.streams[0].user_id, stream.user_id);
  assert.equal(database.streams[0].video_url, stream.video_url);
  assert.equal(database.streams[0].stream_key, stream.stream_key);
  assert.equal(database.streams[0].rtmp_server_url, stream.rtmp_server_url);
  assert.notEqual(database.streams[0].updated_at, previousUpdatedAt);
});

test('rejects a configuration write when a stream claim races after the initial read', async () => {
  const database = new FakeDatabase();
  const stream = sampleStream({
    video_url: 'https://storage.example/replacement.mp4',
    destinations: [],
  });
  database.profiles.push({ id: stream.user_id, email: 'creator@example.test' });
  database.streams.push({
    ...buildStreamInsertPayload(sampleStream({ destinations: [] })),
    status: 'idle',
    worker_node_id: null,
    updated_at: 'before',
  });
  const originalFrom = database.from.bind(database);
  let injectOwner = true;
  database.from = (table) => {
    const relation = originalFrom(table);
    if (table !== 'streams' || !injectOwner) return relation;
    const originalUpdate = relation.update;
    relation.update = (payload) => {
      injectOwner = false;
      database.streams[0].status = 'starting';
      database.streams[0].worker_node_id = 'new-publisher';
      database.streams[0].updated_at = 'after';
      return originalUpdate(payload);
    };
    return relation;
  };

  await assertRejectsWithCode(
    ensureStreamRecord(database, stream, sampleOwner(stream)),
    'STREAM_CONFIGURATION_RACE',
  );
  assert.equal(database.streams[0].video_url, sampleStream().video_url);
  assert.equal(database.streams[0].worker_node_id, 'new-publisher');
  assert.equal(database.streams[0].updated_at, 'after');
});

test('rejects a stream row owned by a different profile without writing', async () => {
  const database = new FakeDatabase();
  const stream = sampleStream({ destinations: [] });
  database.profiles.push({ id: stream.user_id, email: 'creator@example.test' });
  const foreignRow = { ...buildStreamInsertPayload(stream), user_id: 'other-profile-id' };
  database.streams.push(foreignRow);

  await assertRejectsWithCode(ensureStreamRecord(database, stream, sampleOwner(stream)), 'STREAM_CONFIGURATION_MISMATCH');
  assert.deepEqual(database.streams, [foreignRow]);
  assert.equal(database.stream_destinations.length, 0);
});

test('does not synchronize a stream with a recent active heartbeat', async () => {
  const database = new FakeDatabase();
  const stream = sampleStream({ video_url: 'https://storage.example/new-video.mp4', destinations: [] });
  database.profiles.push({ id: stream.user_id, email: 'creator@example.test' });
  const activeRow = {
    ...buildStreamInsertPayload(sampleStream({ destinations: [] })),
    status: 'live',
    last_heartbeat: new Date().toISOString(),
  };
  database.streams.push(activeRow);

  await assertRejectsWithCode(ensureStreamRecord(database, stream, sampleOwner(stream)), 'STREAM_ALREADY_ACTIVE');
  assert.equal(database.streams[0].video_url, sampleStream().video_url);
  assert.equal(database.streams[0].status, 'live');
});

test('treats legacy active and stop-in-progress statuses as running during synchronization', async () => {
  for (const status of ['active', 'stopping']) {
    const database = new FakeDatabase();
    const stream = sampleStream({ video_url: `https://storage.example/${status}-replacement.mp4`, destinations: [] });
    database.profiles.push({ id: stream.user_id, email: 'creator@example.test' });
    database.streams.push({
      ...buildStreamInsertPayload(sampleStream({ destinations: [] })),
      status,
      last_heartbeat: new Date().toISOString(),
    });

    const error = await assertRejectsWithCode(
      ensureStreamRecord(database, stream, sampleOwner(stream)),
      'STREAM_ALREADY_ACTIVE',
    );
    assert.equal(error.requiresStop, true);
    assert.equal(error.streamStatus, status);
    assert.match(error.message, /stop it and wait.*Ready/i);
    assert.equal(database.streams[0].video_url, sampleStream().video_url);
  }
});

test('reports a fresh remote worker during the local stop-confirmation window', async () => {
  const database = new FakeDatabase();
  const stream = sampleStream({ destinations: [] });
  database.streams.push({
    ...buildStreamInsertPayload(stream),
    status: 'live',
    last_heartbeat: new Date().toISOString(),
  });

  assert.deepEqual(
    await getRunningStreamSynchronizationState(database, stream.id, stream.user_id),
    { status: 'live', lastHeartbeat: database.streams[0].last_heartbeat },
  );

  database.streams[0].last_heartbeat = new Date(Date.now() - 31_000).toISOString();
  assert.equal(await getRunningStreamSynchronizationState(database, stream.id, stream.user_id), null);
});

test('confirms a concurrent parent insert and then verifies relational destinations', async () => {
  const database = new FakeDatabase();
  database.concurrentStreamInsert = true;
  const stream = sampleStream();

  assert.equal(await ensureStreamRecord(database, stream, sampleOwner(stream)), false);
  assert.equal(database.streams.length, 1);
  assert.equal(database.stream_destinations.length, 1);
});

test('confirms a concurrent relational destination insert before reporting success', async () => {
  const database = new FakeDatabase();
  database.concurrentDestinationInsert = true;
  const originalFrom = database.from.bind(database);
  database.from = (table) => {
    const relation = originalFrom(table);
    if (table !== 'stream_destinations') return relation;
    const insert = relation.insert;
    relation.insert = (rows) => {
      database.stream_destinations.push(...rows.map((row) => ({ ...row })));
      const query = new FakeInsert(database, table, []);
      query.execute = async () => ({ data: null, error: { code: '23505' } });
      query.then = (resolve, reject) => query.execute().then(resolve, reject);
      return query;
    };
    return relation;
  };

  assert.equal(await ensureStreamRecord(database, sampleStream(), sampleOwner()), true);
  assert.equal(database.stream_destinations.length, 1);
});

test('fails if profile insert cannot be verified', async () => {
  const database = new FakeDatabase();
  database.profileInsertError = { code: '42501' };

  await assertRejectsWithCode(ensureStreamRecord(database, sampleStream(), sampleOwner()), 'PROFILE_PROVISION_FAILED');
  assert.equal(database.streams.length, 0);
});

test('maps database foreign-key errors to a safe profile failure', async () => {
  const database = new FakeDatabase();
  database.profileInsertError = { code: '23503', details: 'private FK detail' };

  const error = await assertRejectsWithCode(ensureStreamRecord(database, sampleStream(), sampleOwner()), 'PROFILE_NOT_FOUND');
  // 23503 is not a known schema/permission error, so its raw details are now
  // surfaced alongside the PROFILE_NOT_FOUND code.
  assert.match(error.message, /\[DB error 23503: .+ \| details: private FK detail \| hint: none\]$/);
  assert.match(error.message, /UUID\/Auth-linked schema requires a matching auth.users identity/);
});

test('rejects a missing authenticated owner without persistence', async () => {
  const database = new FakeDatabase();
  await assertRejectsWithCode(ensureStreamRecord(database, sampleStream(), null), 'PROFILE_IDENTITY_REQUIRED');
  assert.equal(database.profiles.length, 0);
  assert.equal(database.streams.length, 0);
});

test('destination persistence failure rejects start persistence instead of claiming success', async () => {
  const database = new FakeDatabase();
  database.destinationInsertError = { code: '42P01' };

  await assertRejectsWithCode(ensureStreamRecord(database, sampleStream(), sampleOwner()), 'DESTINATION_PERSISTENCE_FAILED');
});

test('missing streams table returns actionable schema migration guidance', async () => {
  const database = new FakeDatabase();
  database.lookupErrors.streams = { code: '42P01' };

  const error = await assertRejectsWithCode(
    ensureStreamRecord(database, sampleStream(), sampleOwner()),
    'STREAM_LOOKUP_FAILED',
  );
  assert.equal(error.databaseCode, '42P01');
  assert.match(error.message, /missing a required table.*supabase_enterprise_schema\.sql/i);
});

test('unclassified database errors surface the raw code, message, details and hint', async () => {
  const database = new FakeDatabase();
  database.insertError = {
    code: '23505',
    message: 'duplicate key value violates unique constraint',
    details: 'key (id)=(abc) already exists',
    hint: 'Consider a different key.',
  };
  const errors = [];
  const originalConsoleError = console.error;
  console.error = (...args) => errors.push(args);

  try {
    const error = await assertRejectsWithCode(
      ensureStreamRecord(database, sampleStream(), sampleOwner()),
      'STREAM_INSERT_FAILED',
    );

    assert.equal(error.code, 'STREAM_INSERT_FAILED');
    assert.equal(error.databaseCode, '23505');
    assert.match(error.message, /\[DB error 23505: .+ \| details: .+ \| hint: .+\]$/);
    assert.equal(errors[0][0], '[Supabase Unclassified Error]');
    assert.equal(errors[0][1].code, '23505');
    assert.equal(errors[0][1].message, 'duplicate key value violates unique constraint');
    assert.equal(errors[0][1].details, 'key (id)=(abc) already exists');
    assert.equal(errors[0][1].hint, 'Consider a different key.');
  } finally {
    console.error = originalConsoleError;
  }
});
test('RLS permission failures identify the required service-role configuration', async () => {
  const database = new FakeDatabase();
  database.profileInsertError = { code: '42501' };

  const error = await assertRejectsWithCode(
    ensureStreamRecord(database, sampleStream(), sampleOwner()),
    'PROFILE_PROVISION_FAILED',
  );
  assert.equal(error.databaseCode, '42501');
  assert.match(error.message, /service-role key.*FORCE RLS/i);
  assert.equal(database.streams.length, 0);
});
