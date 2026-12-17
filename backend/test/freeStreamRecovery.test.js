import assert from 'node:assert/strict';
import test from 'node:test';
import { discardFreeStreamStartJobs, reconcileFreeStreamRows, stopFreeStreamRow } from '../freeStreamRecovery.js';
import { clearFreeStreamManualStop, clearStreamManualStop, freeStreamManualStopKey, isFreeStreamManuallyStopped, isStreamManuallyStopped, markFreeStreamManuallyStopped, markStreamManuallyStopped } from '../freeStreamStopIntent.js';

class Query {
  constructor(db, table, action, payload) { Object.assign(this, { db, table, action, payload, filters: [] }); }
  select() { return this; }
  is(key, value) { return this.eq(key, value); }
  in(key, values) { this.filters.push((row) => values.includes(row[key])); return this; }
  eq(key, value) { this.filters.push((row) => row[key] === value); return this; }
  async maybeSingle() { return this.execute(true); }
  async execute(single = false) {
    const rows = this.db[this.table].filter((row) => this.filters.every((filter) => filter(row)));
    if (this.action === 'update') {
      for (const row of rows) Object.assign(row, this.payload);
    }
    const data = rows.map((row) => ({ ...row }));
    return { data: single ? (data[0] || null) : data, error: null };
  }
  then(resolve, reject) { return this.execute().then(resolve, reject); }
}

function setup({ status = 'live', tier = 'free', heartbeatAgeMs = 60_000 } = {}) {
  const now = Date.now();
  const stream = { id: 's1', user_id: 'u1', status, ffmpeg_pid: 123, worker_node_id: 'old', last_heartbeat: new Date(now - heartbeatAgeMs).toISOString(), updated_at: new Date(now - heartbeatAgeMs).toISOString() };
  const profile = { id: 'u1', plan_tier: tier };
  const database = {
    streams: [stream], profiles: [profile],
    from(table) { return { select: () => new Query(this, table, 'select'), update: (patch) => new Query(this, table, 'update', patch) }; },
  };
  const job = { id: 'stream-start-s1', name: 'start-stream', data: { streamId: 's1' }, state: 'waiting', removed: false, async getState() { return this.state; }, async remove() { this.removed = true; }, async discard() { this.discarded = true; } };
  const queue = { jobs: [job], async getJobs(states) { return this.jobs.filter((item) => states.includes(item.state) && !item.removed); } };
  return { stream, database, queue, job };
}

test('stale Free rows are stopped and their queued start jobs are removed', async () => {
  const { stream, database, queue, job } = setup();
  await reconcileFreeStreamRows({ database, queue, now: new Date().toISOString(), logger: { warn() {} } });
  assert.equal(stream.status, 'stopped');
  assert.equal(stream.ffmpeg_pid, null);
  assert.equal(stream.worker_node_id, null);
  assert.equal(job.removed, true);
});

test('paid and fresh rows are not modified or have jobs discarded', async () => {
  for (const options of [{ tier: 'pro', paid: true }, { heartbeatAgeMs: 1000 }]) {
    const { stream, database, queue, job } = setup(options);
    if (options.paid) Object.assign(database.profiles[0], { subscription_status: 'active', expires_at: new Date(Date.now() + 60_000).toISOString() });
    const before = { ...stream };
    await reconcileFreeStreamRows({ database, queue, logger: { warn() {} } });
    assert.deepEqual(stream, before);
    assert.equal(job.removed, false);
  }
});

test('idle Free row without a process, pending start or quota breach stays idle', async () => {
  const { stream, database, queue } = setup({ status: 'idle', heartbeatAgeMs: 60_000 });
  stream.ffmpeg_pid = null;
  queue.jobs[0].removed = true;
  await reconcileFreeStreamRows({ database, queue, logger: { warn() {} } });
  assert.equal(stream.status, 'idle');
  assert.equal(stream.ffmpeg_pid, null);
});

test('failed-job cleanup does not stop an idle row', async () => {
  const { stream, database } = setup({ status: 'idle' });
  stream.ffmpeg_pid = null;
  assert.equal(await stopFreeStreamRow({ database, row: stream }), false);
  assert.equal(stream.status, 'idle');
});

test('STOP row finalization refuses idle Free rows but accepts stopping rows', async () => {
  const { stream, database } = setup({ status: 'idle' });
  stream.ffmpeg_pid = null;
  assert.equal(await stopFreeStreamRow({ database, row: stream }), false);
  assert.equal(stream.status, 'idle');
  stream.status = 'stopping';
  assert.equal(await stopFreeStreamRow({ database, row: stream }), true);
  assert.equal(stream.status, 'stopped');
  assert.equal(stream.ffmpeg_pid, null);
});

test('active Free start jobs are marked unrecoverable, not removed while active', async () => {
  const { queue, job } = setup();
  job.state = 'active';
  await discardFreeStreamStartJobs(queue, 's1', { warn() {} });
  assert.equal(job.discarded, true);
  assert.equal(job.removed, false);
});

test('STOP reconciliation stops Free rows even when the local worker has no controller', async () => {
  const { stream, database, queue } = setup({ status: 'stopping' });
  let localStopCalls = 0;
  await reconcileFreeStreamRows({
    database,
    queue,
    activeStreams: new Map(),
    stopLocalStream: async () => { localStopCalls++; return true; },
    logger: { warn() {} },
  });
  assert.equal(localStopCalls, 0);
  assert.equal(stream.status, 'stopped');
  assert.equal(stream.ffmpeg_pid, null);
});

test('stale transitional Free rows are recovered only without PID, active job, or Redis lease', async () => {
  for (const blocked of ['pid', 'job', 'lease']) {
    const { stream: baseStream, database } = setup({ status: 'starting', heartbeatAgeMs: 60_000 });
    const stream = {
      ...baseStream,
      status: 'starting',
      ffmpeg_pid: blocked === 'pid' ? 123 : null,
      worker_node_id: blocked === 'lease' ? 'old-worker' : null,
      updated_at: new Date(Date.now() - 60_000).toISOString(),
    };
    database.streams[0] = stream;
    const queue = {
      jobs: blocked === 'job' ? [{ name: 'start-stream', data: { streamId: stream.id, userId: 'u1' }, state: 'waiting' }] : [],
      async getJobs() { return this.jobs; },
    };
    const redis = { async ping() { return 'PONG'; }, async get() { return blocked === 'lease' ? 'worker-token' : null; } };
    await reconcileFreeStreamRows({ database, queue, redis, logger: { warn() {} } });
    assert.equal(stream.status, 'starting', `row with ${blocked} must not be recovered`);
  }

  const { stream: baseStream, database } = setup({ status: 'stopping', heartbeatAgeMs: 60_000 });
  const stream = {
    ...baseStream,
    status: 'stopping',
    ffmpeg_pid: null,
    worker_node_id: null,
    updated_at: new Date(Date.now() - 60_000).toISOString(),
  };
  database.streams[0] = stream;
  const queue = { async getJobs() { return []; } };
  const redis = { async ping() { return 'PONG'; }, async get() { return null; } };
  await reconcileFreeStreamRows({ database, queue, redis, logger: { warn() {} } });
  assert.equal(stream.status, 'stopped');
  assert.match(stream.last_error, /stale stopping state/i);
});

test('retains usage history because reconciliation only updates stream rows', async () => {
  const { database, queue } = setup();
  let ledgerRead = false;
  database.from = (table) => {
    assert.notEqual(table, 'free_stream_usage_events');
    return { select: () => new Query(database, table, 'select'), update: (patch) => new Query(database, table, 'update', patch) };
  };
  await reconcileFreeStreamRows({ database, queue, logger: { warn() {} } });
  assert.equal(ledgerRead, false);
});

test('Free manual stop intent persists in Redis until an explicit authorized start clears it', async () => {
  const values = new Map();
  const redis = {
    async get(key) { return values.get(key) ?? null; },
    async set(key, value) { values.set(key, value); },
    async del(key) { values.delete(key); },
  };
  assert.equal(await isFreeStreamManuallyStopped(redis, 's1'), false);
  await markFreeStreamManuallyStopped(redis, 's1');
  assert.equal(values.get(freeStreamManualStopKey('s1')), '1');
  assert.equal(await isFreeStreamManuallyStopped(redis, 's1'), true);
  await clearFreeStreamManualStop(redis, 's1');
  assert.equal(await isFreeStreamManuallyStopped(redis, 's1'), false);
});

test('unexpected Free stream failures remain eligible for quota-checked recovery, but manual stop blocks retry', async () => {
  const source = await import('node:fs/promises').then((fs) => fs.readFile(new URL('../worker.js', import.meta.url), 'utf8'));
  const freeRecovery = source.slice(source.indexOf('if (isFreePlan) {', source.indexOf('async function handleProcessCrash')), source.indexOf('if (reconnectAttempts < MAX_RESTART_RETRIES)', source.indexOf('async function handleProcessCrash')));
  assert.match(freeRecovery, /isFreeStreamManuallyStopped\(redisClient, streamId\)/);
  assert.match(freeRecovery, /inspectFreeQuotaAtWorkerEntry/);
  const retryPath = source.slice(source.indexOf('if (isFreePlan) {', source.indexOf('async function handleProcessCrash')));
  assert.match(retryPath, /restart: async \(\) =>/);
  assert.match(retryPath, /if \(await isFreeStreamManuallyStopped\(redisClient, streamId\)\)/);
  assert.match(retryPath, /if \(!retryQuota\.free \|\| retryQuota\.exhausted\)/);
});

test('paid manual stop intent uses the shared key and explicit start clears it', async () => {
  const values = new Map();
  const redis = {
    async get(key) { return values.get(key)?.value ?? null; },
    async set(key, value, mode, seconds) { values.set(key, { value, mode, seconds }); },
    async del(key) { values.delete(key); return 1; },
  };
  await markStreamManuallyStopped(redis, 'paid-1');
  assert.deepEqual(values.get(freeStreamManualStopKey('paid-1')), { value: '1', mode: 'EX', seconds: 604800 });
  assert.equal(await isStreamManuallyStopped(redis, 'paid-1'), true);
  await clearStreamManualStop(redis, 'paid-1');
  assert.equal(await isFreeStreamManuallyStopped(redis, 'paid-1'), false);
  assert.equal(typeof clearFreeStreamManualStop, 'function');
  assert.equal(typeof markFreeStreamManuallyStopped, 'function');
});

test('manual stop helper records intent and discards queued start jobs', async () => {
  const source = await import('node:fs/promises').then((fs) => fs.readFile(new URL('../server.js', import.meta.url), 'utf8'));
  const helperStart = source.indexOf('async function recordManualStop(streamId)');
  const helperEnd = source.indexOf('\n}', helperStart) + 2;
  const helper = source.slice(helperStart, helperEnd);
  assert.match(helper, /markStreamManuallyStopped\(redisClient, streamId\)/);
  assert.match(helper, /discardFreeStreamStartJobs\(streamQueue, streamId\)/);
  assert.match(source, /app\.post\('\/api\/streams\/:id\/stop'[\s\S]*?await recordManualStop\(req\.params\.id\)/);
  assert.match(source, /app\.post\('\/api\/streams\/:id\/force-stop'[\s\S]*?await recordManualStop\(streamId\)/);
});