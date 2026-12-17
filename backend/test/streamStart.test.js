import assert from 'node:assert/strict';
import test from 'node:test';
import { enqueueStreamStart } from '../streamStart.js';
import { reconcileUserStreamsForStart } from '../streamOwnership.js';

class FakeRedis {
  constructor() {
    this.entries = new Map();
    this.now = 1_000;
  }

  expireEntries() {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= this.now) this.entries.delete(key);
    }
  }

  async set(key, value, mode, ttlMs, nx) {
    this.expireEntries();
    if (mode === 'EX' && nx === undefined) {
      this.entries.set(key, { value, expiresAt: this.now + Number(ttlMs) * 1000 });
      return 'OK';
    }
    if (mode !== 'PX' || nx !== 'NX') throw new Error('Unexpected SET arguments');
    if (this.entries.has(key)) return null;
    this.entries.set(key, { value, expiresAt: this.now + Number(ttlMs) });
    return 'OK';
  }

  async get(key) {
    this.expireEntries();
    return this.entries.get(key)?.value ?? null;
  }

  async del(...keys) {
    let deleted = 0;
    for (const key of keys) deleted += Number(this.entries.delete(key));
    return deleted;
  }

  async eval(script, keyCount, key, token, ttlMs) {
    this.expireEntries();
    if (keyCount !== 1) throw new Error('Unexpected EVAL key count');
    const entry = this.entries.get(key);
    if (!entry || entry.value !== token) return 0;
    if (script.includes('PEXPIRE')) {
      entry.expiresAt = this.now + Number(ttlMs);
      return 1;
    }
    if (script.includes('DEL')) {
      this.entries.delete(key);
      return 1;
    }
    throw new Error('Unexpected Lua command');
  }
}

class FakeJob {
  constructor(id, data, state = 'waiting') {
    this.id = id;
    this.name = 'start-stream';
    this.data = data;
    this.state = state;
    this.removed = false;
  }
  async getState() { return this.state; }
  async updateData(data) { this.data = data; }
  async remove() { this.removed = true; }
}

class FakeQueue {
  constructor(jobs = []) {
    this.jobs = new Map(jobs.map((job) => [job.id, job]));
    this.addCount = 0;
  }
  async getJob(id) { return this.jobs.get(id) || null; }
  async getJobs(states) { return [...this.jobs.values()].filter((job) => states.includes(job.state) && !job.removed); }
  async add(name, data, options) {
    this.addCount++;
    const job = new FakeJob(options.jobId, data, 'waiting');
    job.name = name;
    this.jobs.set(job.id, job);
    return job;
  }
}

class Query {
  constructor(db, action, payload) {
    this.db = db;
    this.action = action;
    this.payload = payload;
    this.filters = [];
  }
  select() { return this; }
  eq(column, value) { this.filters.push((row) => row[column] === value); return this; }
  neq(column, value) { this.filters.push((row) => row[column] !== value); return this; }
  is(column, value) { this.filters.push((row) => row[column] === value); return this; }
  in(column, values) { this.filters.push((row) => values.includes(row[column])); return this; }
  async then(resolve, reject) {
    try {
      const rows = this.db.rows.filter((row) => this.filters.every((filter) => filter(row)));
      if (this.action === 'select') resolve({ data: rows.map((row) => ({ ...row })), error: null });
      else {
        for (const row of rows) Object.assign(row, this.payload);
        resolve({ data: rows.map((row) => ({ id: row.id })), error: null });
      }
    } catch (error) { reject(error); }
  }
  async maybeSingle() {
    const rows = this.db.rows.filter((row) => this.filters.every((filter) => filter(row)));
    if (this.action === 'select') return { data: rows[0] ? { ...rows[0] } : null, error: null };
    if (rows[0]) Object.assign(rows[0], this.payload);
    return { data: rows[0] ? { id: rows[0].id } : null, error: null };
  }
}

class FakeDatabase {
  constructor(rows) { this.rows = rows; this.deletedIds = []; }
  from(table) {
    assert.equal(table, 'streams');
    return {
      select: () => new Query(this, 'select'),
      update: (payload) => new Query(this, 'update', payload),
      delete: () => new Query(this, 'delete'),
    };
  }
}

function startRequestOptions({
  redis, queue, stream, database, userId, planMaxStreams, maxHeight, maxBitrateKbps,
  markStarting = async (value) => { value.status = 'starting'; },
  ensureStreamRecord = async () => {},
  authorizeFreeQuota,
  tier = 'free',
}) {
  const preparedStream = {
    normalized: true,
    normalization_status: 'ready',
    normalized_object_key: `processed/${stream.id}.mp4`,
    preprocess_profile: 'youtube-stream-copy-v1',
    ...stream,
  };
  return {
    redis,
    queue,
    database,
    userId,
    planMaxStreams,
    maxHeight,
    maxBitrateKbps,
    streamId: preparedStream.id,
    getStream: async () => preparedStream,
    getSubscriptionTier: async () => tier,
    markStarting,
    authorizeStream: async () => true,
    authorizeFreeQuota,
    ensureStreamRecord,
  };
}

test('refuses to enqueue an upload until its source is marked ready', async () => {
  const redis = new FakeRedis();
  const queue = new FakeQueue();
  const stream = {
    id: 'not-ready', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value',
    normalized: false, normalization_status: 'processing', normalized_object_key: null,
  };

  const result = await enqueueStreamStart(startRequestOptions({ redis, queue, stream }));
  assert.deepEqual(result, { kind: 'video-not-ready', normalizationStatus: 'processing' });
  assert.equal(queue.addCount, 0);
});

test('enqueues a direct-ready source without requiring upload preprocessing', async () => {
  const redis = new FakeRedis();
  const queue = new FakeQueue();
  const stream = {
    id: 'direct-ready', status: 'idle', video_url: 'https://storage.example/media/clip.mp4', stream_key: 'key-value',
    normalized: true, normalization_status: 'ready', normalized_object_key: 'media/clip.mp4',
    preprocess_profile: 'direct-stream-copy-v1',
  };

  const result = await enqueueStreamStart(startRequestOptions({ redis, queue, stream }));

  assert.equal(result.kind, 'started');
  const job = queue.jobs.get(result.jobId);
  assert.equal(job.data.videoUrl, stream.video_url);
  assert.equal(job.data.normalizedObjectKey, stream.normalized_object_key);
  assert.equal(job.data.preprocessProfile, 'direct-stream-copy-v1');
});

test('enqueues server-selected plan limits and ignores request-body-shaped values', async () => {
  const redis = new FakeRedis();
  const queue = new FakeQueue();
  const stream = {
    id: 'plan-limited', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value',
    maxHeight: 9999, maxBitrateKbps: 99999,
    normalized: true,
    normalization_status: 'ready',
    normalized_object_key: 'processed/clip.mp4',
    preprocess_profile: 'youtube-stream-copy-v1',
  };

  const options = startRequestOptions({
    redis, queue, stream, maxHeight: 720, maxBitrateKbps: 4000,
  });
  options.body = { maxHeight: 4320, maxBitrateKbps: 50000 };

  const result = await enqueueStreamStart(options);

  assert.equal(result.kind, 'started');
  const job = queue.jobs.get(result.jobId);
  assert.equal(job.data.maxHeight, 720);
  assert.equal(job.data.maxBitrateKbps, 4000);
  assert.equal(job.data.normalized, true);
  assert.equal(job.data.normalizationStatus, 'ready');
  assert.equal(job.data.normalizedObjectKey, 'processed/clip.mp4');
  assert.equal(job.data.preprocessProfile, 'youtube-stream-copy-v1');
});

test('enqueues a Free stream when the quota is unused even if the claim marker is false', async () => {
  const redis = new FakeRedis();
  const queue = new FakeQueue();
  const stream = { id: 'free-unused', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value', user_id: 'owner' };
  const result = await enqueueStreamStart(startRequestOptions({
    redis,
    queue,
    stream,
    authorizeFreeQuota: async () => ({
      allowed: true,
      claimed: false,
      usedSeconds: 0,
      maxSeconds: 3600,
      remainingSeconds: 3600,
      freePlan: true,
    }),
  }));

  assert.equal(result.kind, 'started');
  const job = queue.jobs.get(result.jobId);
  assert.equal(job.data.freePlan, true);
  assert.equal(job.data.freeSecondsRemaining, 3600);
  assert.equal(job.data.freeMaxSeconds, 3600);
  assert.equal(Number.isFinite(Date.parse(job.data.manualStartRequestedAt)), true);
});

test('a start request preserves its timestamp in the queued job and clears the old stop marker', async () => {
  const redis = new FakeRedis();
  const queue = new FakeQueue();
  const stream = { id: 'fresh-start', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value', user_id: 'owner' };
  const result = await enqueueStreamStart(startRequestOptions({ redis, queue, stream }));
  assert.equal(result.kind, 'started');
  const job = queue.jobs.get(result.jobId);
  assert.equal(Number.isFinite(Date.parse(job.data.manualStartRequestedAt)), true);
  assert.equal(await redis.get('stream:free:manual-stop:fresh-start'), null);
});

test('a fresh API request refreshes the explicit-start timestamp on an existing waiting job', async () => {
  const redis = new FakeRedis();
  const priorTimestamp = new Date(Date.now() - 60_000).toISOString();
  const job = new FakeJob('stream-start-existing', { streamId: 'existing-start', manualStartRequestedAt: priorTimestamp });
  const queue = new FakeQueue([job]);
  const stream = { id: 'existing-start', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value', user_id: 'owner' };
  const result = await enqueueStreamStart(startRequestOptions({ redis, queue, stream }));
  assert.equal(result.kind, 'already-queued');
  assert.ok(Date.parse(job.data.manualStartRequestedAt) > Date.parse(priorTimestamp));
});

test('refuses a Free stream only when the quota authorizer reports exhausted usage', async () => {
  const redis = new FakeRedis();
  const queue = new FakeQueue();
  const stream = { id: 'free-used-up', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value', user_id: 'owner' };
  const result = await enqueueStreamStart(startRequestOptions({
    redis,
    queue,
    stream,
    authorizeFreeQuota: async () => ({ allowed: false, usedSeconds: 3600, maxSeconds: 3600 }),
  }));

  assert.deepEqual(result, { kind: 'free-quota-exhausted', usedSeconds: 3600, maxSeconds: 3600 });
  assert.equal(queue.addCount, 0);
});

test('does not create a job when the live Free profile reports 3600 seconds used', async () => {
  const queue = new FakeQueue();
  let startingCalled = false;
  const stream = { id: 'free-live-db-exhausted', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key', user_id: 'owner' };
  const result = await enqueueStreamStart(startRequestOptions({
    redis: new FakeRedis(), queue, stream,
    markStarting: async () => { startingCalled = true; },
    authorizeFreeQuota: async () => ({ allowed: false, usedSeconds: 3600, maxSeconds: 3600 }),
  }));

  assert.deepEqual(result, { kind: 'free-quota-exhausted', usedSeconds: 3600, maxSeconds: 3600 });
  assert.equal(queue.addCount, 0);
  assert.equal(startingCalled, false);
});

test('refreshes Free quota authorization for every start attempt', async () => {
  const queue = new FakeQueue();
  let authorizationReads = 0;
  const stream = { id: 'fresh-quota', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key', user_id: 'owner' };
  const result = await enqueueStreamStart(startRequestOptions({
    redis: new FakeRedis(), queue, stream,
    authorizeFreeQuota: async () => {
      authorizationReads++;
      return { allowed: false, usedSeconds: 3600, maxSeconds: 3600 };
    },
  }));

  assert.equal(authorizationReads, 1);
  assert.equal(result.kind, 'free-quota-exhausted');
  assert.equal(queue.addCount, 0);
});

test('does not apply the Free quota rejection to paid plan users', async () => {
  const queue = new FakeQueue();
  const stream = { id: 'paid-plan', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key', user_id: 'owner' };
  const result = await enqueueStreamStart(startRequestOptions({
    redis: new FakeRedis(), queue, stream,
    authorizeFreeQuota: async () => ({ allowed: true }),
  }));

  assert.equal(result.kind, 'started');
  assert.equal(queue.addCount, 1);
});

test('a paid tier refresh bypasses a stale exhausted Free quota result', async () => {
  const queue = new FakeQueue();
  const stream = { id: 'paid-stale-free', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key', user_id: 'owner' };
  const options = startRequestOptions({ redis: new FakeRedis(), queue, stream,
    authorizeFreeQuota: async () => ({ allowed: false, usedSeconds: 3600, maxSeconds: 3600 }) });
  options.getSubscriptionTier = async () => 'pro';
  const result = await enqueueStreamStart(options);
  assert.equal(result.kind, 'started');
  assert.equal(queue.addCount, 1);
});

test('clears terminal (failed/stopped) records for the user before starting', async () => {
  const now = Date.now();
  const database = new FakeDatabase([
    { id: 'stale-failed', user_id: 'owner', status: 'failed', last_heartbeat: new Date(now - 60_000).toISOString() },
    { id: 'stale-stopped', user_id: 'owner', status: 'stopped', last_heartbeat: new Date(now - 60_000).toISOString() },
    { id: 'target', user_id: 'owner', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value', last_heartbeat: null },
  ]);

  const redis = new FakeRedis();
  const queue = new FakeQueue();
  const stream = { id: 'target', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value', user_id: 'owner' };

  const result = await enqueueStreamStart(startRequestOptions({
    redis, queue, stream, database, userId: 'owner', planMaxStreams: 1,
  }));

  assert.equal(result.kind, 'started');
  assert.equal(queue.addCount, 1);
});

test('reclaims stale active records for other streams of the same user', async () => {
  const now = Date.now();
  const database = new FakeDatabase([
    { id: 'other-live', user_id: 'owner', status: 'live', worker_node_id: 'old-token', last_heartbeat: new Date(now - 60_000).toISOString() },
    { id: 'target', user_id: 'owner', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value', last_heartbeat: null },
  ]);

  const redis = new FakeRedis();
  const queue = new FakeQueue();
  const stream = { id: 'target', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value', user_id: 'owner' };

  const result = await enqueueStreamStart(startRequestOptions({
    redis, queue, stream, database, userId: 'owner', planMaxStreams: 1,
  }));

  assert.equal(result.kind, 'started');
  const other = database.rows.find((r) => r.id === 'other-live');
  assert.equal(other.status, 'idle');
  assert.equal(other.worker_node_id, null);
  assert.equal(queue.addCount, 1);
});

test('preserves fresh active streams of other users', async () => {
  const now = Date.now();
  const database = new FakeDatabase([
    { id: 'other-user-live', user_id: 'other', status: 'live', worker_node_id: 'other-token', last_heartbeat: new Date(now - 1_000).toISOString() },
    { id: 'target', user_id: 'owner', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value', last_heartbeat: null },
  ]);

  const redis = new FakeRedis();
  const queue = new FakeQueue();
  const stream = { id: 'target', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value', user_id: 'owner' };

  const result = await enqueueStreamStart(startRequestOptions({
    redis, queue, stream, database, userId: 'owner', planMaxStreams: 1,
  }));

  assert.equal(result.kind, 'started');
  const other = database.rows.find((r) => r.id === 'other-user-live');
  assert.equal(other.status, 'live');
  assert.equal(other.worker_node_id, 'other-token');
});

test('enforces Free plan max 1 active stream - rejects when an active stream is running', async () => {
  const now = Date.now();
  const database = new FakeDatabase([
    { id: 'existing-active', user_id: 'owner', status: 'active', worker_node_id: 'token-a', last_heartbeat: new Date(now - 1_000).toISOString() },
    { id: 'target', user_id: 'owner', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value', last_heartbeat: null },
  ]);

  const redis = new FakeRedis();
  const queue = new FakeQueue();
  const stream = { id: 'target', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value', user_id: 'owner' };

  const result = await enqueueStreamStart(startRequestOptions({
    redis, queue, stream, database, userId: 'owner', planMaxStreams: 1,
  }));

  assert.equal(result.kind, 'plan-limit-exceeded');
  assert.equal(result.activeCount, 1);
  assert.equal(result.planMaxStreams, 1);
  assert.equal(queue.addCount, 0);
});

test('allows start when other streams are idle or stopped', async () => {
  const now = Date.now();
  const database = new FakeDatabase([
    { id: 'idle-other', user_id: 'owner', status: 'idle', last_heartbeat: new Date(now - 1_000).toISOString() },
    { id: 'stopped-other', user_id: 'owner', status: 'stopped', last_heartbeat: new Date(now - 1_000).toISOString() },
    { id: 'target', user_id: 'owner', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value', last_heartbeat: null },
  ]);

  const redis = new FakeRedis();
  const queue = new FakeQueue();
  const stream = { id: 'target', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value', user_id: 'owner' };

  const result = await enqueueStreamStart(startRequestOptions({
    redis, queue, stream, database, userId: 'owner', planMaxStreams: 1,
  }));

  assert.equal(result.kind, 'started');
  assert.equal(queue.addCount, 1);
});

test('allows start when at limit but the active stream is the one being restarted', async () => {
  const now = Date.now();
  const database = new FakeDatabase([
    { id: 'target', user_id: 'owner', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value', last_heartbeat: null },
  ]);

  const redis = new FakeRedis();
  const queue = new FakeQueue();
  const stream = { id: 'target', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value', user_id: 'owner' };

  const result = await enqueueStreamStart(startRequestOptions({
    redis, queue, stream, database, userId: 'owner', planMaxStreams: 1,
  }));

  assert.equal(result.kind, 'started');
  assert.equal(queue.addCount, 1);
});

test('skips plan limit when planMaxStreams is not provided (backward compatible)', async () => {
  const redis = new FakeRedis();
  const queue = new FakeQueue();
  const stream = { id: 'stream-no-limit', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value', user_id: 'owner' };

  const result = await enqueueStreamStart(startRequestOptions({
    redis, queue, stream,
  }));

  assert.equal(result.kind, 'started');
  assert.equal(queue.addCount, 1);
});

test('does not ensure or synchronize a stream after the already-running check', async () => {
  const redis = new FakeRedis();
  const queue = new FakeQueue();
  const stream = { id: 'already-live', status: 'live', video_url: '/uploads/clip.mp4', stream_key: 'key-value', user_id: 'owner' };
  let ensureCount = 0;

  const result = await enqueueStreamStart(startRequestOptions({
    redis,
    queue,
    stream,
    ensureStreamRecord: async () => { ensureCount++; },
  }));

  assert.deepEqual(result, { kind: 'already-running', status: 'live' });
  assert.equal(ensureCount, 0);
  assert.equal(queue.addCount, 0);
});

test('paid start fails closed when it cannot confirm the stale-row compare-and-set', async () => {
  const now = Date.now();
  const row = { id: 'paid-stale-start', user_id: 'owner', status: 'live', worker_node_id: 'old-token', ffmpeg_pid: 55,
    last_heartbeat: new Date(now - 60_000).toISOString(), updated_at: new Date(now - 60_000).toISOString() };
  const database = new FakeDatabase([row]);
  const stream = { ...row, video_url: '/uploads/clip.mp4', stream_key: 'key' };
  const from = database.from.bind(database);
  database.from = (table) => {
    const queries = from(table);
    const update = queries.update;
    queries.update = (payload) => {
      const query = update(payload);
      const maybeSingle = query.maybeSingle.bind(query);
      query.maybeSingle = async () => {
        const result = await maybeSingle();
        return result.data ? { data: { ...stream }, error: null } : result;
      };
      return query;
    };
    return queries;
  };
  const options = startRequestOptions({ redis: new FakeRedis(), queue: new FakeQueue(),
    stream, database, tier: 'pro' });

  const result = await enqueueStreamStart(options);
  assert.equal(result.kind, 'already-running');
  assert.equal(row.status, 'live');
  assert.equal(row.ffmpeg_pid, 55);
  assert.equal(row.worker_node_id, 'old-token');
});

test('paid start preserves a healthy active row and a stale row with a live lease', async () => {
  for (const { heartbeatAge, lease } of [{ heartbeatAge: 1_000, lease: false }, { heartbeatAge: 60_000, lease: true }]) {
    const now = Date.now();
    const row = { id: `paid-protected-${heartbeatAge}-${lease}`, user_id: 'owner', status: 'active', worker_node_id: 'owner-token', ffmpeg_pid: 55,
      last_heartbeat: new Date(now - heartbeatAge).toISOString(), updated_at: new Date(now - heartbeatAge).toISOString() };
    const database = new FakeDatabase([row]);
    const redis = new FakeRedis();
    if (lease) redis.entries.set(`streempulse:active-stream:${row.id}`, { value: row.worker_node_id, expiresAt: redis.now + 30_000 });
    const options = startRequestOptions({ redis, queue: new FakeQueue(),
      stream: { ...row, video_url: '/uploads/clip.mp4', stream_key: 'key' }, database, tier: 'pro' });
    assert.deepEqual(await enqueueStreamStart(options), { kind: 'already-running', status: 'active' });
    assert.equal(row.status, 'active');
    assert.equal(row.worker_node_id, 'owner-token');
  }
});

test('still deduplicates concurrent start requests with new options present', async () => {
  const redis = new FakeRedis();
  const queue = new FakeQueue();
  const stream = { id: 'stream-dedup', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value', user_id: 'owner' };
  const options = startRequestOptions({ redis, queue, stream, database: null, userId: null, planMaxStreams: null });

  const results = await Promise.all([
    enqueueStreamStart(options),
    enqueueStreamStart(options),
  ]);

  assert.equal(queue.addCount, 1);
  assert.equal([...results].filter((r) => r.kind === 'started').length, 1);
  assert.ok(results.some((r) => ['request-in-progress', 'already-running'].includes(r.kind)));
});
