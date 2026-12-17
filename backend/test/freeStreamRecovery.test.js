import assert from 'node:assert/strict';
import test from 'node:test';
import { discardFreeStreamStartJobs, reconcileFreeStreamRows, stopFreeStreamRow } from '../freeStreamRecovery.js';
import { clearFreeStreamManualStop, freeStreamManualStopKey, isFreeStreamManuallyStopped, markFreeStreamManuallyStopped } from '../freeStreamStopIntent.js';

class Query {
  constructor(db, table, action, payload) { Object.assign(this, { db, table, action, payload, filters: [] }); }
  select() { return this; }
  eq(key, value) { this.filters.push((row) => row[key] === value); return this; }
  is(key, value) { return this.eq(key, value); }
  in(key, values) { this.filters.push((row) => values.includes(row[key])); return this; }
  async maybeSingle() { return this.execute(true); }
  async execute(single = false) {
    const rows = this.db[this.table].filter((row) => this.filters.every((filter) => filter(row)));
    if (this.action === 'update') for (const row of rows) Object.assign(row, this.payload);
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
    streams: [stream], profiles: [profile], free_stream_usage_events: [],
    from(table) { return { select: () => new Query(this, table, 'select'), update: (patch) => new Query(this, table, 'update', patch) }; },
  };
  const job = { id: 'stream-start-s1', name: 'start-stream', data: { streamId: 's1', userId: 'u1', manualStartRequestedAt: new Date().toISOString() }, state: 'waiting', removed: false, async getState() { return this.state; }, async remove() { this.removed = true; }, async discard() { this.discarded = true; } };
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

test('starting Free rows with a live start job are not reclaimed during media preparation', async () => {
  const { stream, database, queue, job } = setup({ status: 'starting', heartbeatAgeMs: 60_000 });
  stream.ffmpeg_pid = null;
  stream.worker_node_id = 'startup-token';
  job.data.manualStartRequestedAt = new Date().toISOString();
  await reconcileFreeStreamRows({ database, queue, redis: { async get() { return null; } }, logger: { warn() {} } });
  assert.equal(stream.status, 'starting');
  assert.equal(stream.worker_node_id, 'startup-token');
  assert.equal(job.removed, false);
});

test('fresh active Free startup is preserved despite stale heartbeat and an older stop marker', async () => {
  const { stream, database, queue, job } = setup({ status: 'starting', heartbeatAgeMs: 60_000 });
  stream.ffmpeg_pid = null;
  job.state = 'active';
  job.data.manualStartRequestedAt = new Date().toISOString();
  const redis = { async get(key) { return key.endsWith(':at') ? new Date(Date.now() - 60_000).toISOString() : '1'; } };
  await reconcileFreeStreamRows({ database, queue, redis, logger: { warn() {} } });
  assert.equal(stream.status, 'starting');
  assert.equal(job.removed, false);
});

test('pending local Free start is protected from stale-heartbeat cleanup during long R2 preparation', async () => {
  const { stream, database, queue, job } = setup({ status: 'starting', heartbeatAgeMs: 60_000 });
  stream.ffmpeg_pid = null;
  queue.jobs[0].removed = true;
  const pendingStreamStarts = new Map([['s1', { abortController: { abort() {} } }]]);
  await reconcileFreeStreamRows({ database, queue, pendingStreamStarts, redis: { async get() { return null; } }, logger: { warn() {} } });
  assert.equal(stream.status, 'starting');
  assert.equal(job.removed, true);
});

test('recovery revalidates a stale row after async profile lookup before aborting a fresh startup', async () => {
  const { stream, database, queue, job } = setup({ status: 'starting', heartbeatAgeMs: 60_000 });
  stream.ffmpeg_pid = null;
  job.state = 'completed';
  job.removed = true;
  let aborts = 0;
  const pendingStreamStarts = new Map();
  const originalFrom = database.from.bind(database);
  database.from = (table) => {
    const queries = originalFrom(table);
    if (table === 'profiles') {
      const originalSelect = queries.select;
      queries.select = (...args) => {
        const query = originalSelect(...args);
        const originalMaybeSingle = query.maybeSingle.bind(query);
        query.maybeSingle = async () => {
          const result = await originalMaybeSingle();
          // A new worker claims the previously observed stale row while the
          // recovery profile lookup is awaiting I/O.
          Object.assign(stream, {
            worker_node_id: 'fresh-start-token',
            last_heartbeat: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          });
          pendingStreamStarts.set('s1', { abortController: { abort() { aborts++; } } });
          return result;
        };
        return query;
      };
    }
    return queries;
  };

  await reconcileFreeStreamRows({ database, queue, pendingStreamStarts, redis: { async get() { return null; } }, logger: { warn() {} } });

  assert.equal(aborts, 0);
  assert.equal(stream.status, 'starting');
  assert.equal(stream.worker_node_id, 'fresh-start-token');
});

test('active Free reconnect backoff is not reclaimed while its worker job is alive', async () => {
  const { stream, database, queue, job } = setup({ status: 'reconnecting', heartbeatAgeMs: 60_000 });
  job.state = 'completed';
  const activeStreams = new Map([['s1', { cancelRestart() {} }]]);
  await reconcileFreeStreamRows({ database, queue, activeStreams, logger: { warn() {} } });
  assert.equal(stream.status, 'reconnecting');
  assert.equal(stream.worker_node_id, 'old');
  assert.equal(job.removed, false);
});

test('starting Free rows with old updated_at and missing heartbeat are still reclaimed', async () => {
  const { stream, database, queue, job } = setup({ status: 'starting', heartbeatAgeMs: 60_000 });
  stream.last_heartbeat = null;
  stream.ffmpeg_pid = null;
  job.removed = true;
  await reconcileFreeStreamRows({ database, queue, redis: { async get() { return null; } }, logger: { warn() {} } });
  assert.equal(stream.status, 'stopped');
});

test('stale orphaned starting rows without a job or pending start are reclaimed when no Redis lease exists', async () => {
  const { stream, database, queue, job } = setup({ status: 'starting', heartbeatAgeMs: 60_000 });
  stream.ffmpeg_pid = null;
  job.removed = true;
  const redis = { async get() { return null; } };
  await reconcileFreeStreamRows({ database, queue, redis, logger: { warn() {} } });
  assert.equal(stream.status, 'stopped');
  assert.equal(stream.worker_node_id, null);
});

test('stale starting rows are preserved while a Redis lease is held or lease lookup fails', async () => {
  for (const redis of [
    { async get() { return 'current-owner-token'; } },
    { async get() { throw new Error('Redis unavailable'); } },
  ]) {
    const { stream, database, queue, job } = setup({ status: 'starting', heartbeatAgeMs: 60_000 });
    stream.ffmpeg_pid = null;
    job.removed = true;
    const before = { ...stream };
    await reconcileFreeStreamRows({ database, queue, redis, logger: { warn() {} } });
    assert.deepEqual(stream, before);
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

test('confirmed Free stop finalization publishes status to both Redis telemetry channels', async () => {
  const { stream, database } = setup({ status: 'stopping' });
  const published = [];
  const redis = { async publish(channel, message) { published.push([channel, JSON.parse(message)]); } };
  const now = new Date().toISOString();
  assert.equal(await stopFreeStreamRow({ database, row: stream, redis, now }), true);
  assert.deepEqual(published.map(([channel]) => channel).sort(), [
    'stream-telemetry-events',
    'stream:telemetry:s1',
  ]);
  assert.ok(published.every(([, event]) => event.streamId === 's1'
    && event.status === 'stopped' && event.timestamp === now));
});

test('active Free start jobs remain owned and are never marked unrecoverable', async () => {
  const { queue, job } = setup();
  job.state = 'active';
  const warnings = [];
  await discardFreeStreamStartJobs(queue, 's1', { warn(...args) { warnings.push(args); } });
  assert.equal(job.discarded, undefined);
  assert.equal(job.removed, false);
  assert.equal(warnings.length, 0);
});

test('active spawned Free start is preserved while status is starting and FFmpeg PID is present', async () => {
  const { stream, database, queue, job } = setup({ status: 'starting', heartbeatAgeMs: 60_000 });
  stream.ffmpeg_pid = 4321;
  stream.updated_at = new Date(Date.now() - 60_000).toISOString();
  job.state = 'active';
  const activeStreams = new Map([['s1', { pid: 4321, cancelRestart() {} }]]);
  const warnings = [];
  await reconcileFreeStreamRows({
    database,
    queue,
    activeStreams,
    pendingStreamStarts: new Map([['s1', { abortController: { abort() {} } }]]),
    redis: { async get() { return null; } },
    logger: { warn(...args) { warnings.push(args); } },
  });
  assert.equal(stream.status, 'starting');
  assert.equal(stream.ffmpeg_pid, 4321);
  assert.equal(job.discarded, undefined);
  assert.equal(job.removed, false);
  assert.equal(warnings.some((args) => String(args[0]).includes('marked unrecoverable')), false);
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

test('Free manual stop intent persists in Redis until explicit start clears it', async () => {
  const values = new Map();
  const redis = { async get(key) { return values.get(key) ?? null; }, async set(key, value) { values.set(key, value); }, async del(key) { values.delete(key); } };
  await markFreeStreamManuallyStopped(redis, 's1');
  assert.equal(values.get(freeStreamManualStopKey('s1')), '1');
  assert.equal(await isFreeStreamManuallyStopped(redis, 's1'), true);
  await clearFreeStreamManualStop(redis, 's1');
  assert.equal(await isFreeStreamManuallyStopped(redis, 's1'), false);
});

test('a fresh explicit start supersedes an older manual-stop marker without deleting it', async () => {
  const values = new Map();
  const redis = { async get(key) { return values.get(key) ?? null; }, async set(key, value) { values.set(key, value); }, async del(key) { values.delete(key); } };
  const stoppedAt = new Date(Date.now() - 60_000).toISOString();
  const startedAt = new Date().toISOString();
  values.set(freeStreamManualStopKey('s1'), '1');
  values.set(`${freeStreamManualStopKey('s1')}:at`, stoppedAt);

  assert.equal(await isFreeStreamManuallyStopped(redis, 's1', startedAt), false);
  assert.equal(await isFreeStreamManuallyStopped(redis, 's1'), true, 'legacy callers still see the durable marker');
  assert.equal(values.get(freeStreamManualStopKey('s1')), '1', 'a fresh start does not erase a concurrent later STOP');
});

test('a STOP newer than the start request still cancels that start', async () => {
  const values = new Map();
  const redis = { async get(key) { return values.get(key) ?? null; } };
  values.set(freeStreamManualStopKey('s1'), '1');
  values.set(`${freeStreamManualStopKey('s1')}:at`, new Date().toISOString());
  assert.equal(await isFreeStreamManuallyStopped(redis, 's1', new Date(Date.now() - 60_000).toISOString()), true);
});

test('a fresh explicit start supersedes a legacy stop marker with no timestamp', async () => {
  const values = new Map([[freeStreamManualStopKey('s1'), '1']]);
  const redis = { async get(key) { return values.get(key) ?? null; } };
  assert.equal(await isFreeStreamManuallyStopped(redis, 's1', new Date().toISOString()), false);
  assert.equal(await isFreeStreamManuallyStopped(redis, 's1'), true);
});

test('manual stop writes its timestamp before publishing the durable marker', async () => {
  const writes = [];
  const redis = {
    async set(key, value) { writes.push([key, value]); },
  };
  await markFreeStreamManuallyStopped(redis, 's1');
  assert.equal(writes.length, 2);
  assert.equal(writes[0][0], `${freeStreamManualStopKey('s1')}:at`);
  assert.equal(Number.isFinite(Date.parse(writes[0][1])), true);
  assert.deepEqual(writes[1], [freeStreamManualStopKey('s1'), '1']);
});

test('recovery checks manual stop intent before cancelling or reconciling queued streams', async () => {
  const { stream, database, queue, job } = setup({ status: 'starting' });
  const values = new Map([[freeStreamManualStopKey('s1'), '1']]);
  const redis = { async get(key) { return values.get(key) ?? null; } };
  let aborts = 0;
  const pendingStreamStarts = new Map([['s1', { abortController: { abort() { aborts++; } } }]]);
  await reconcileFreeStreamRows({ database, queue, redis, pendingStreamStarts, logger: { warn() {} } });
  assert.equal(aborts, 0);
  assert.equal(stream.status, 'starting');
  assert.equal(job.removed, true);
});

test('recovery does not discard a queued start because of an older STOP marker', async () => {
  const { stream, database, queue, job } = setup({ status: 'starting' });
  stream.ffmpeg_pid = null;
  const startedAt = new Date().toISOString();
  job.data.manualStartRequestedAt = startedAt;
  const values = new Map([
    [freeStreamManualStopKey('s1'), '1'],
    [`${freeStreamManualStopKey('s1')}:at`, new Date(Date.now() - 60_000).toISOString()],
  ]);
  queue.jobs[0].removed = true;
  const redis = { async get(key) { return values.get(key) ?? null; } };
  await reconcileFreeStreamRows({ database, queue, redis, workerBootedAtMs: Date.now() - 5_000, logger: { warn() {} } });
  assert.equal(job.removed, true);
  assert.equal(stream.status, 'starting');
});

test('manual stop intent does not prevent finalizing a Free row already stopping', async () => {
  const { stream, database, queue, job } = setup({ status: 'stopping' });
  const values = new Map([[freeStreamManualStopKey('s1'), '1']]);
  const redis = { async get(key) { return values.get(key) ?? null; } };
  await reconcileFreeStreamRows({ database, queue, redis, logger: { warn() {} } });
  assert.equal(stream.status, 'stopped');
  assert.equal(stream.ffmpeg_pid, null);
  assert.equal(stream.worker_node_id, null);
  assert.equal(job.removed, true);
});

test('a queued paid start with stop intent is discarded before worker lease acquisition', async () => {
  const fs = await import('node:fs/promises');
  const source = await fs.readFile(new URL('../worker.js', import.meta.url), 'utf8');
  const handlerStart = source.indexOf("if (job.name === 'start-stream')");
  const leaseAt = source.indexOf('const result = await runWithStreamLease({', handlerStart);
  const handler = source.slice(handlerStart, leaseAt);
  const intentCheck = handler.indexOf('isStreamManuallyStopped(redisClient, streamId, job.data.manualStartRequestedAt)');
  assert.ok(intentCheck >= 0);
  assert.ok(intentCheck < handler.length);
});

test('an older terminal-row snapshot cannot cancel a fresh explicit start', async () => {
  const { stream, database, queue, job } = setup({ status: 'stopped', heartbeatAgeMs: 60_000 });
  stream.ffmpeg_pid = null;
  stream.worker_node_id = null;
  job.data.manualStartRequestedAt = new Date().toISOString();
  job.data.userId = 'u1';
  let stopCalls = 0;
  const activeStreams = new Map();
  await reconcileFreeStreamRows({
    database,
    queue,
    activeStreams,
    workerBootedAtMs: Date.now() - 5_000,
    logger: { warn() {} },
    stopLocalStream: async () => { stopCalls++; return true; },
  });
  assert.equal(stream.status, 'stopped');
  assert.equal(job.removed, false);
  assert.equal(stopCalls, 0);
});

test('worker passes the explicit start timestamp to stop-intent checks throughout startup', async () => {
  const fs = await import('node:fs/promises');
  const source = await fs.readFile(new URL('../worker.js', import.meta.url), 'utf8');
  const launch = source.slice(source.indexOf('async function launchFfmpegStream'), source.indexOf('// 3.', source.indexOf('async function launchFfmpegStream')));
  assert.match(launch, /isStreamManuallyStopped\(redisClient, streamId, job\.data\.manualStartRequestedAt\)/);
  assert.match(source.slice(source.indexOf('async \(job\) => {', source.indexOf('export const streamWorker'))),
    /isStreamManuallyStopped\(redisClient, streamId, job\.data\.manualStartRequestedAt\)/);
});

test('recovery preserves an active paid stream with stop intent rather than claiming or reconciling it', async () => {
  const { stream, database, queue } = setup({ status: 'live', tier: 'pro' });
  const values = new Map([[freeStreamManualStopKey('s1'), '1']]);
  const redis = { async get(key) { return values.get(key) ?? null; } };
  await reconcileFreeStreamRows({ database, queue, redis, logger: { warn() {} } });
  assert.equal(stream.status, 'live');
  assert.equal(stream.worker_node_id, 'old');
});

test('early start cancellation awaits persisted intent before stopping its controller', async () => {
  const fs = await import('node:fs/promises');
  const source = await fs.readFile(new URL('../worker.js', import.meta.url), 'utf8');
  const handler = source.slice(source.indexOf("const handleAbort = () => {"), source.indexOf("const updateOwnedStream", source.indexOf("const handleAbort = () => {")));
  assert.match(handler, /await markStreamManuallyStopped\(redisClient, streamId\)/);
  assert.ok(handler.indexOf('await markStreamManuallyStopped') < handler.indexOf("streamController.stop('Start cancelled before broadcast')"));
  const retry = source.slice(source.indexOf('async function handleProcessCrash'));
  assert.match(retry, /isStreamManuallyStopped\(redisClient, streamId, job\.data\.manualStartRequestedAt\)/);
});

test('worker honors persisted stopping state during startup, reconnect, and heartbeat', async () => {
  const fs = await import('node:fs/promises');
  const source = await fs.readFile(new URL('../worker.js', import.meta.url), 'utf8');
  const startupStart = source.indexOf('async function startFfmpegProcess()');
  const startup = source.slice(startupStart, source.indexOf('Autonomous Auto-Recovery', startupStart));
  assert.ok((startup.match(/stopIfDatabaseRequested\(\)/g) || []).length >= 2);
  assert.match(source, /async function stopIfDatabaseRequested\(\)[\s\S]*?\['stopping', 'stopped', 'idle', 'failed'\]/);
  assert.match(source, /\['stopping', 'stopped', 'idle', 'failed'\]\.includes\(String\(currentStream\?\.status/);
});

test('Free crash recovery checks manual stop intent and quota before retry', async () => {
  const fs = await import('node:fs/promises');
  const source = await fs.readFile(new URL('../worker.js', import.meta.url), 'utf8');
  const crash = source.slice(source.indexOf('async function handleProcessCrash'));
  assert.match(crash, /isStreamManuallyStopped\(redisClient, streamId, job\.data\.manualStartRequestedAt\)/);
  assert.match(crash, /inspectFreeQuotaAtWorkerEntry/);
  assert.match(crash, /restart: async \(\) =>/);
  assert.match(crash, /if \(!retryQuota\.free \|\| retryQuota\.exhausted \|\| retryQuota\.trialExpired\)/);
});

test('live Free row with active local FFmpeg controller is not reclaimed by stale heartbeat', async () => {
  const { stream, database, queue, job } = setup({ status: 'live', heartbeatAgeMs: 60_000 });
  job.state = 'active';
  const activeStreams = new Map([['s1', { pid: 123, cancelRestart() {} }]]);
  await reconcileFreeStreamRows({
    database,
    queue,
    activeStreams,
    redis: { async get() { return null; } },
    logger: { warn() {} },
  });
  assert.equal(stream.status, 'live');
  assert.equal(stream.ffmpeg_pid, 123);
  assert.equal(job.removed, false);
  assert.equal(job.discarded, undefined);
});

test('live Free row at 3600 seconds stops its active local FFmpeg controller', async () => {
  const { stream, database, queue, job } = setup({ status: 'live', heartbeatAgeMs: 60_000 });
  database.free_stream_usage_events = [{ user_id: 'u1', seconds_used: 3600, recorded_at: new Date().toISOString() }];
  job.state = 'active';
  let stoppedReason = null;
  const controller = {
    pid: 123,
    cancelRestart() {},
    async stop(reason) { stoppedReason = reason; return true; },
  };
  const activeStreams = new Map([['s1', controller]]);
  await reconcileFreeStreamRows({
    database,
    queue,
    activeStreams,
    redis: { async get() { return null; } },
    logger: { warn() {} },
  });
  assert.equal(controller.isIntentionalStop, true);
  assert.equal(stoppedReason, 'Free lifetime streaming quota exhausted');
  assert.equal(job.removed, false);
});
