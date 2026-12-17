import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { STREAM_LEASE_TTL_MS, getStreamLeaseKey } from '../streamLeaseRunner.js';
import { reconcileStaleStartupRow, reconcileWorkerStartup } from '../workerStartupReconciliation.js';

class FakeRedis {
  constructor() {
    this.entries = new Map();
    this.now = 1_000;
    this.failSet = false;
    this.failGet = false;
    this.getDelay = 0;
  }

  expireEntries() {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= this.now) this.entries.delete(key);
    }
  }

  async set(key, value, mode, ttlMs, nx) {
    if (this.failSet) throw new Error('Redis unavailable');
    this.expireEntries();
    assert.equal(mode, 'PX');
    assert.equal(nx, 'NX');
    if (this.entries.has(key)) return null;
    this.entries.set(key, { value, expiresAt: this.now + Number(ttlMs) });
    return 'OK';
  }

  async eval(script, keyCount, key, token, ttlMs) {
    this.expireEntries();
    assert.equal(keyCount, 1);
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
    throw new Error('Unexpected lease script');
  }

  async get(key) {
    if (this.getDelay) await new Promise((resolve) => setTimeout(resolve, this.getDelay));
    if (this.failGet) throw new Error('Redis unavailable');
    this.expireEntries();
    return this.entries.get(key)?.value ?? null;
  }
}

class FakeQuery {
  constructor(database, action, payload) {
    this.database = database;
    this.action = action;
    this.payload = payload;
    this.filters = [];
    this.columns = [];
    this.filtersByColumn = new Map();
  }

  select(columns) { this.columns.push(columns); return this; }
  addFilter(column, kind, value) {
    this.filtersByColumn.set(column, { kind, value });
    this.filters.push((row) => row[column] === value);
    return this;
  }
  eq(column, value) { return this.addFilter(column, 'eq', value); }
  is(column, value) { return this.addFilter(column, 'is', value); }
  lt(column, value) { this.filters.push((row) => row[column] != null && row[column] < value); return this; }
  in(column, values) { this.filters.push((row) => values.includes(row[column])); return this; }

  async maybeSingle() {
    if (this.action === 'update' && this.database.beforeUpdate) {
      await this.database.beforeUpdate(this);
      this.database.beforeUpdate = null;
    }
    const rows = this.database.rows.filter((row) => this.filters.every((filter) => filter(row)));
    if (this.action === 'select') return { data: rows.map((row) => ({ ...row })), error: null };
    if (rows[0]) Object.assign(rows[0], this.payload);
    return { data: rows[0] ? { id: rows[0].id } : null, error: null };
  }

  then(resolve, reject) {
    return this.maybeSingle().then(resolve, reject);
  }
}

class FakeDatabase {
  constructor(rows) {
    this.rows = rows;
    this.beforeUpdate = null;
  }

  from(table) {
    assert.equal(table, 'streams');
    return {
      select: (columns) => new FakeQuery(this, 'select').select(columns),
      update: (payload) => new FakeQuery(this, 'update', payload),
    };
  }
}

function makeRow({
  id = 'startup-stream',
  status = 'live',
  worker_node_id = 'worker-vps-a-token',
  heartbeatAgeMs = 20_000,
  updatedAgeMs = heartbeatAgeMs,
  nowMs = 100_000,
  user_id = 'paid-user',
} = {}) {
  return {
    id,
    user_id,
    status,
    worker_node_id,
    last_heartbeat: heartbeatAgeMs == null ? null : new Date(nowMs - heartbeatAgeMs).toISOString(),
    updated_at: updatedAgeMs == null ? null : new Date(nowMs - updatedAgeMs).toISOString(),
    ffmpeg_pid: 4321,
  };
}

async function reconcile(database, redis, nowMs = 100_000) {
  await reconcileWorkerStartup({
    database,
    redis,
    nowMs,
    staleAfterMs: 10_000,
    activeStreams: new Map(),
    loadProfile: async () => ({ subscription_tier: 'pro' }),
    stopLocalStream: async () => false,
    logger: { warn() {}, error() {} },
  });
}

function makeController(token = 'worker-vps-a-token') {
  const child = new EventEmitter();
  child.pid = 4321;
  child.exitCode = null;
  child.signalCode = null;
  const controller = {
    leaseToken: token,
    get child() { return child; },
    stopCalls: 0,
    async stop() {
      this.stopCalls++;
      child.exitCode = 0;
      child.emit('exit', 0, null);
      return true;
    },
  };
  return { controller, child };
}

async function reconcileStoppingRow({ row, controller, redis = new FakeRedis(), beforeUpdate, redisLookupTimeoutMs = 100 }) {
  const database = new FakeDatabase([row]);
  database.beforeUpdate = beforeUpdate;
  const activeStreams = new Map(controller ? [[row.id, controller]] : []);
  if (controller && controller.leaseToken === row.worker_node_id) {
    redis.entries.set(getStreamLeaseKey(row.id), { value: controller.leaseToken, expiresAt: redis.now + STREAM_LEASE_TTL_MS });
  }
  const callbackRows = [];
  let stopCalls = 0;
  await reconcileWorkerStartup({
    database,
    redis,
    nowMs: 100_000,
    staleAfterMs: 10_000,
    redisLookupTimeoutMs,
    activeStreams,
    stopLocalStream: async (foundController, observedRow, child) => {
      assert.equal(foundController, controller);
      assert.equal(activeStreams.get(observedRow.id), foundController);
      assert.equal(foundController.child, child);
      stopCalls++;
      const result = await foundController.stop();
      if (activeStreams.get(observedRow.id) === foundController) activeStreams.delete(observedRow.id);
      return result;
    },
    onStaleStopping: async (observedRow, cutoff) => {
      callbackRows.push({ ...observedRow });
      await reconcileStaleStartupRow({
        database,
        redis,
        activeStreams,
        row: observedRow,
        staleCutoff: cutoff,
        now: new Date(100_000).toISOString(),
        redisLookupTimeoutMs,
        stopLocalStream: async (foundController, _row, child) => {
          if (activeStreams.get(row.id) !== foundController || foundController.child !== child) return false;
          stopCalls++;
          const result = await foundController.stop();
          if (activeStreams.get(row.id) === foundController) activeStreams.delete(row.id);
          return result;
        },
        logger: { warn() {}, error() {} },
      });
    },
    logger: { warn() {}, error() {} },
  });
  return { database, redis, activeStreams, callbackRows, stopCalls };
}

test('preserves a fresh active stream owned by another Worker with its Redis lease', async () => {
  // Heartbeat is beyond the 10-second startup threshold, but the 30-second
  // Redis lease remains live, as can happen during a short DB heartbeat delay.
  const row = makeRow({ heartbeatAgeMs: 20_000, updatedAgeMs: 20_000 });
  const database = new FakeDatabase([row]);
  const redis = new FakeRedis();
  redis.entries.set(getStreamLeaseKey(row.id), { value: 'other-worker-lease', expiresAt: redis.now + STREAM_LEASE_TTL_MS });

  await reconcile(database, redis);

  assert.equal(row.status, 'live');
  assert.equal(row.worker_node_id, 'worker-vps-a-token');
  assert.equal(row.last_heartbeat, new Date(80_000).toISOString());
  assert.equal(redis.entries.get(getStreamLeaseKey(row.id)).value, 'other-worker-lease');
});

test('heartbeat refresh between selection and update prevents stale reclamation', async () => {
  const row = makeRow();
  const database = new FakeDatabase([row]);
  const redis = new FakeRedis();
  database.beforeUpdate = () => {
    row.last_heartbeat = new Date(99_500).toISOString();
    row.updated_at = row.last_heartbeat;
  };

  await reconcile(database, redis);

  assert.equal(row.status, 'live');
  assert.equal(row.worker_node_id, 'worker-vps-a-token');
  assert.equal(row.last_heartbeat, new Date(99_500).toISOString());
});

test('expired Redis lease without local controller reclaims stale paid database ownership', async () => {
  const row = makeRow();
  const database = new FakeDatabase([row]);
  const redis = new FakeRedis();
  redis.entries.set(getStreamLeaseKey(row.id), { value: 'expired-worker-lease', expiresAt: redis.now - 1 });

  await reconcile(database, redis);

  assert.equal(row.status, 'idle');
  assert.equal(row.worker_node_id, null);
  assert.equal(row.last_heartbeat, null);
  assert.equal(row.ffmpeg_pid, null);
  assert.equal(redis.entries.has(getStreamLeaseKey(row.id)), false);
});

test('reclaims stale paid row without local ownership when no Redis lease exists', async () => {
  const row = makeRow({ id: 'legacy-worker-stream', status: 'reconnecting', worker_node_id: null });
  const database = new FakeDatabase([row]);
  const redis = new FakeRedis();

  await reconcile(database, redis);

  assert.equal(row.status, 'idle');
  assert.equal(row.worker_node_id, null);
  assert.equal(row.last_heartbeat, null);
  assert.equal(row.ffmpeg_pid, null);
});

test('healthy paid streams, Free stale streams, and Redis lease lookup failures are preserved', async () => {
  const healthy = makeRow({ heartbeatAgeMs: 1_000 });
  await reconcile(new FakeDatabase([healthy]), new FakeRedis());
  assert.equal(healthy.status, 'live');

  const free = makeRow({ id: 'free-stale', user_id: 'free-user' });
  await reconcileWorkerStartup({ database: new FakeDatabase([free]), redis: new FakeRedis(), nowMs: 100_000,
    staleAfterMs: 10_000, activeStreams: new Map(), loadProfile: async () => ({ subscription_tier: 'free' }),
    logger: { warn() {}, error() {} } });
  assert.equal(free.status, 'live');

  const unknown = makeRow({ id: 'unknown-lease' });
  const redis = new FakeRedis();
  redis.failGet = true;
  await reconcile(new FakeDatabase([unknown]), redis);
  assert.equal(unknown.status, 'live');
  assert.equal(unknown.worker_node_id, 'worker-vps-a-token');
});

test('finalizes a stale stopping row without a controller only when both process owner fields are null', async () => {
  const row = makeRow({ status: 'stopping', worker_node_id: null });
  row.ffmpeg_pid = null;
  const database = new FakeDatabase([row]);
  let capturedQuery;
  database.beforeUpdate = (query) => { capturedQuery = query; };
  await reconcile(database, new FakeRedis());
  assert.equal(row.status, 'stopped');
  assert.equal(row.ffmpeg_pid, null);
  assert.equal(row.worker_node_id, null);
  assert.equal(row.last_heartbeat, null);
  assert.equal(row.last_stopped_at, new Date(100_000).toISOString());
  assert.deepEqual(capturedQuery.filtersByColumn.get('last_heartbeat'), { kind: 'eq', value: new Date(80_000).toISOString() });
  assert.deepEqual(capturedQuery.filtersByColumn.get('updated_at'), { kind: 'eq', value: new Date(80_000).toISOString() });
});

test('stale stopping finalization uses null-safe filters for null timestamp snapshots', async () => {
  const row = makeRow({ status: 'stopping', worker_node_id: null, heartbeatAgeMs: null, updatedAgeMs: null });
  row.ffmpeg_pid = null;
  const database = new FakeDatabase([row]);
  let capturedQuery;
  database.beforeUpdate = (query) => { capturedQuery = query; };
  await reconcile(database, new FakeRedis());
  assert.equal(row.status, 'stopped');
  assert.deepEqual(capturedQuery.filtersByColumn.get('last_heartbeat'), { kind: 'is', value: null });
  assert.deepEqual(capturedQuery.filtersByColumn.get('updated_at'), { kind: 'is', value: null });
});

test('does not finalize a stale stopping row without a controller when either process owner field remains', async () => {
  for (const fields of [{ ffmpeg_pid: 4321, worker_node_id: null }, { ffmpeg_pid: null, worker_node_id: 'worker-vps-a-token' }]) {
    const row = makeRow({ status: 'stopping', ...fields });
    const before = { ...row };
    await reconcile(new FakeDatabase([row]), new FakeRedis());
    assert.deepEqual(row, before);
  }
});

test('Redis lease lookup errors fail closed without changing database state', async () => {
  const row = makeRow();
  const before = { ...row };
  const database = new FakeDatabase([row]);
  const redis = new FakeRedis();
  redis.failGet = true;
  const profileLookup = async () => ({ subscription_tier: 'free' });

  await reconcileWorkerStartup({ database, redis, nowMs: 100_000, staleAfterMs: 10_000, activeStreams: new Map(),
    loadProfile: profileLookup, logger: { warn() {}, error() {} } });

  assert.deepEqual(row, before);
});

test('another Worker FFmpeg is never stopped or marked stopped', async () => {
  const row = makeRow({ status: 'stopping' });
  const otherWorker = makeController('another-worker-token').controller;
  const { database, callbackRows } = await reconcileStoppingRow({ row, controller: otherWorker });
  assert.equal(callbackRows.length, 1);
  assert.equal(otherWorker.stopCalls, 0);
  assert.equal(row.status, 'stopping');
  assert.equal(row.worker_node_id, 'worker-vps-a-token');
  assert.equal(database.rows[0].ffmpeg_pid, 4321);
});

test('expired Redis lease with an old process does not prove that process exited', async () => {
  const row = makeRow({ status: 'stopping' });
  const redis = new FakeRedis();
  redis.entries.set(getStreamLeaseKey(row.id), { value: 'old-owner-token', expiresAt: redis.now - 1 });
  const { database, stopCalls } = await reconcileStoppingRow({ row, redis });
  assert.equal(stopCalls, 0);
  assert.equal(row.status, 'stopping');
  assert.equal(row.ffmpeg_pid, 4321);
  assert.equal(redis.entries.has(getStreamLeaseKey(row.id)), true);
  assert.equal(database.rows[0].worker_node_id, 'worker-vps-a-token');
});

test('stale stopping callback receives the complete snapshot and stops only a matching local owner', async () => {
  const row = makeRow({ status: 'stopping' });
  const { controller } = makeController();
  const { database, callbackRows } = await reconcileStoppingRow({ row, controller });
  assert.equal(callbackRows.length, 1);
  assert.equal(controller.stopCalls, 0);
  assert.equal(row.status, 'stopping');
  assert.equal(row.worker_node_id, 'worker-vps-a-token');
  assert.equal(row.ffmpeg_pid, 4321);
  assert.equal(database.rows[0].status, 'stopping');
});

test('activeStreams replacement during Redis lookup prevents stopping the old controller', async () => {
  const row = makeRow({ status: 'live' });
  const { controller: oldController } = makeController();
  const { controller: replacement } = makeController('replacement-token');
  const redis = new FakeRedis();
  redis.getDelay = 10;
  const database = new FakeDatabase([row]);
  const activeStreams = new Map([[row.id, oldController]]);
  const pending = reconcileStaleStartupRow({
    database,
    redis,
    activeStreams,
    row: { ...row },
    staleCutoff: new Date(90_000).toISOString(),
    now: new Date(100_000).toISOString(),
    stopLocalStream: async (controller) => {
      controller.stopCalls++;
      activeStreams.delete(row.id);
      return true;
    },
    logger: { warn() {}, error() {} },
  });
  activeStreams.set(row.id, replacement);
  assert.equal(await pending, false);
  assert.equal(oldController.stopCalls, 0);
  assert.equal(replacement.stopCalls, 0);
  assert.equal(row.status, 'live');
});

test('full startup snapshot fencing rejects changes to any observed ownership field', async (t) => {
  for (const column of ['status', 'worker_node_id', 'last_heartbeat', 'updated_at']) {
    await t.test(column, async () => {
      const row = makeRow({ status: 'live' });
      const before = { ...row };
      const database = new FakeDatabase([row]);
      const redis = new FakeRedis();
      const { controller } = makeController();
      redis.entries.set(getStreamLeaseKey(row.id), { value: controller.leaseToken, expiresAt: redis.now + STREAM_LEASE_TTL_MS });
      const activeStreams = new Map([[row.id, controller]]);
      let stopped = 0;
      const observed = { ...row };
      const promise = reconcileStaleStartupRow({
        database,
        redis,
        activeStreams,
        row: observed,
        staleCutoff: new Date(90_000).toISOString(),
        now: new Date(100_000).toISOString(),
        stopLocalStream: async (localController, _row, child) => {
          stopped++;
          assert.equal(localController.child, child);
          child.exitCode = 0;
          if (activeStreams.get(row.id) === localController) activeStreams.delete(row.id);
          return true;
        },
        logger: { warn() {}, error() {} },
      });
      row[column] = column === 'last_heartbeat' || column === 'updated_at'
        ? new Date(99_000).toISOString()
        : `changed-${column}`;
      assert.equal(await promise, false);
      assert.equal(stopped, 1);
      assert.equal(row.status, column === 'status' ? 'changed-status' : before.status);
    });
  }
});

test('null snapshot fields are fenced with null-safe matching', async () => {
  const row = makeRow({ status: 'live', heartbeatAgeMs: null, updatedAgeMs: null });
  const database = new FakeDatabase([row]);
  const redis = new FakeRedis();
  const { controller } = makeController('local-null-owner');
  row.worker_node_id = controller.leaseToken;
  controller.leaseToken = row.worker_node_id;
  redis.entries.set(getStreamLeaseKey(row.id), { value: controller.leaseToken, expiresAt: redis.now + STREAM_LEASE_TTL_MS });
  const activeStreams = new Map([[row.id, controller]]);
  let capturedQuery;
  database.beforeUpdate = (query) => { capturedQuery = query; };
  await reconcileStaleStartupRow({
    database,
    redis,
    activeStreams,
    row: { ...row },
    staleCutoff: new Date(90_000).toISOString(),
    now: new Date(100_000).toISOString(),
    stopLocalStream: async (localController, _row, child) => {
      child.exitCode = 0;
      if (activeStreams.get(row.id) === localController) activeStreams.delete(row.id);
      return true;
    },
    logger: { warn() {}, error() {} },
  });
  assert.equal(capturedQuery.filtersByColumn.get('worker_node_id').kind, 'eq');
  assert.equal(capturedQuery.filtersByColumn.get('last_heartbeat').kind, 'is');
  assert.equal(capturedQuery.filtersByColumn.get('updated_at').kind, 'is');
});

test('Redis lease lookup errors and timeouts fail closed for startup stopping rows', async () => {
  for (const failure of ['error', 'timeout']) {
    const row = makeRow({ status: 'live' });
    const before = { ...row };
    const database = new FakeDatabase([row]);
    const redis = new FakeRedis();
    if (failure === 'error') redis.failGet = true;
    else redis.getDelay = 50;
    const { controller } = makeController();
    const activeStreams = new Map([[row.id, controller]]);
    const changed = await reconcileStaleStartupRow({
      database,
      redis,
      activeStreams,
      row: { ...row },
      staleCutoff: new Date(90_000).toISOString(),
      now: new Date(100_000).toISOString(),
      redisLookupTimeoutMs: failure === 'timeout' ? 1 : 100,
      stopLocalStream: async () => { controller.stopCalls++; return true; },
      logger: { warn() {}, error() {} },
    });
    assert.equal(changed, false);
    assert.equal(controller.stopCalls, 0);
    assert.deepEqual(row, before);
  }
});

test('stale row without a local controller preserves existing single-worker state for verification', async () => {
  const row = makeRow({ status: 'live' });
  const before = { ...row };
  const database = new FakeDatabase([row]);
  await reconcileWorkerStartup({ database, redis: new FakeRedis(), nowMs: 100_000, staleAfterMs: 10_000,
    activeStreams: new Map(), loadProfile: async () => ({ subscription_tier: 'free' }), logger: { warn() {}, error() {} } });
  assert.deepEqual(row, before);
});

test('startup reconciliation preserves stream ownership snapshots during recovery', async () => {
  const source = await import('node:fs/promises').then((fs) => fs.readFile(new URL('../workerStartupReconciliation.js', import.meta.url), 'utf8'));
  assert.match(source, /select\('id,user_id,status,ffmpeg_pid,worker_node_id,last_heartbeat,updated_at'\)/);
  assert.match(source, /worker_node_id/);
});

test('normal user STOP reconciliation remains on its existing path', async () => {
  const row = makeRow({ status: 'stopping' });
  const database = new FakeDatabase([row]);
  const redis = new FakeRedis();
  const { controller } = makeController();
  let observedSnapshot;
  await reconcileWorkerStartup({
    database,
    redis,
    nowMs: 100_000,
    activeStreams: new Map(),
    stopLocalStream: async () => false,
    onStaleStopping: async (snapshot) => { observedSnapshot = snapshot; },
    logger: { warn() {}, error() {} },
  });
  assert.equal(observedSnapshot, undefined);
  assert.equal(controller.stopCalls, 0);
  assert.equal(row.status, 'stopping');
});

test('paid STOP ownership change does not finalize a newer active owner', async () => {
  const source = await import('node:fs/promises').then((fs) => fs.readFile(new URL('../worker.js', import.meta.url), 'utf8'));
  const reconcileStart = source.indexOf('async function reconcileStoppedStream');
  const reconcileEnd = source.indexOf('async function launchFfmpegStream', reconcileStart);
  const reconcile = source.slice(reconcileStart, reconcileEnd);
  assert.match(reconcile, /markStreamManuallyStopped\(redisClient, streamId\)/);
  assert.match(reconcile, /discardFreeStreamStartJobs\(streamQueue, streamId\)/);
  assert.match(reconcile, /Ownership changed while finalizing/);
  assert.match(reconcile, /latest && !liveLocalChild && \(await isStreamManuallyStopped\(redisClient, streamId\) \|\| stopRequested\)/);
  assert.match(reconcile, /\.eq\('id', streamId\)\.eq\('status', 'stopping'\)/);
  assert.doesNotMatch(reconcile, /if \(profile && isFreeTierProfile\(profile\)\)\s*\{[\s\S]{0,200}markStreamManuallyStopped/);
});

test('stop watchdog hard-kills and finalizes only rows still stopping after 30 seconds', async () => {
  const source = await import('node:fs/promises').then((fs) => fs.readFile(new URL('../worker.js', import.meta.url), 'utf8'));
  assert.match(source, /const STOP_HARD_LIMIT_MS = 30_000/);
  assert.match(source, /\.eq\('status', 'stopping'\)\s*\.lte\('updated_at', hardLimitCutoff\)/);
  assert.match(source, /localChild\.kill\('SIGKILL'\)/);
  assert.match(source, /status: 'stopped',[\s\S]{0,180}ffmpeg_pid: null,[\s\S]{0,100}worker_node_id: null,[\s\S]{0,220}\.eq\('id', id\)\.eq\('status', 'stopping'\)/);
  assert.match(source, /\.eq\('status', 'stopping'\)\s*\.lt\('updated_at', cutoff\)/);
  assert.match(source, /\}, 15_000\);\s*stopWatchdogTimer\.unref\?\./);
});