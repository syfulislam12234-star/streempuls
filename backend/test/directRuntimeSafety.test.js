import assert from 'node:assert/strict';
import test from 'node:test';
import { buildStreamDestinations, validateStreamConfiguration } from '../streamDestinations.js';
import { claimStreamOwnership, updateStreamWhenOwned } from '../streamOwnership.js';

class FakeQuery {
  constructor(store, action, payload) {
    this.store = store;
    this.action = action;
    this.payload = payload;
    this.filters = [];
  }
  select() { return this; }
  eq(column, value) { this.filters.push([column, value]); return this; }
  is(column, value) { this.filters.push([column, value]); return this; }
  async maybeSingle() {
    if (this.action === 'select') return { data: this.store.row ? { ...this.store.row } : null, error: null };
    if (!this.store.row || !this.filters.every(([column, value]) => this.store.row[column] === value)) {
      return { data: null, error: null };
    }
    this.store.row = { ...this.store.row, ...this.payload };
    return { data: { id: this.store.row.id }, error: null };
  }
}

class FakeDatabase {
  constructor(row) { this.row = row; }
  async rpc(_name, args) {
    const row = this.row;
    if (!row || (row.worker_node_id && row.worker_node_id !== args.p_token && row.status !== 'idle')) return { data: null, error: null };
    this.row = { ...row, ...args.p_updates, worker_node_id: args.p_token, fencing_generation: Number(row.fencing_generation || 0) + 1 };
    return { data: [{ fencing_generation: this.row.fencing_generation }], error: null };
  }
  from() {
    return {
      select: () => new FakeQuery(this, 'select'),
      update: (payload) => new FakeQuery(this, 'update', payload),
    };
  }
}

test('direct runtime claims are atomic and a failed start releases only its own claim', async () => {
  const database = new FakeDatabase({ id: 'direct-race', status: 'idle', worker_node_id: null, fencing_generation: 0, last_heartbeat: null });
  const now = Date.now();
  const [first, second] = await Promise.all([
    claimStreamOwnership(database, {
      streamId: 'direct-race', token: 'direct-owner-a', now,
      updates: { status: 'starting', last_heartbeat: new Date(now).toISOString() },
    }),
    claimStreamOwnership(database, {
      streamId: 'direct-race', token: 'direct-owner-b', now,
      updates: { status: 'starting', last_heartbeat: new Date(now).toISOString() },
    }),
  ]);
  assert.equal([first, second].filter(Boolean).length, 1);
  const owner = database.row.worker_node_id;
  assert.equal(await updateStreamWhenOwned(database, {
    streamId: 'direct-race', token: owner,
    generation: database.row.fencing_generation,
    updates: { status: 'ERROR', ffmpeg_pid: null, last_error: 'FFmpeg could not start safely.' },
    release: true,
  }), true);
  assert.equal(database.row.worker_node_id, null);
  assert.equal(database.row.status, 'ERROR');
});

test('Direct server runtime and BullMQ Worker compete on the same stream lease', async () => {
  const { runWithStreamLease, getStreamLeaseKey } = await import('../streamLeaseRunner.js');
  const entries = new Map();
  const redis = {
    async set(key, value) {
      if (entries.has(key)) return null;
      entries.set(key, value);
      return 'OK';
    },
    async eval(script, _count, key, token) {
      if (entries.get(key) !== token) return 0;
      if (script.includes('DEL')) entries.delete(key);
      return 1;
    },
  };
  const db = new FakeDatabase({ id: 'shared-runtime', status: 'idle', worker_node_id: null, fencing_generation: 0 });
  let directStarts = 0;
  let workerStarts = 0;
  let finishDirect;
  let directEntered;
  const directFinished = new Promise((resolve) => { finishDirect = resolve; });
  const directReady = new Promise((resolve) => { directEntered = resolve; });

  const direct = runWithStreamLease({
    redis, streamId: 'shared-runtime', workerId: 'direct-vps',
    run: async (lease) => {
      directStarts++;
      const claim = await claimStreamOwnership(db, { streamId: 'shared-runtime', token: lease.token });
      assert.ok(claim);
      directEntered();
      await directFinished;
    },
  });
  await directReady;
  const worker = await runWithStreamLease({
    redis, streamId: 'shared-runtime', workerId: 'bullmq-worker',
    run: async () => { workerStarts++; },
  });

  assert.deepEqual(worker, { acquired: false });
  assert.equal(entries.has(getStreamLeaseKey('shared-runtime')), true);
  assert.equal(directStarts, 1);
  assert.equal(workerStarts, 0);
  finishDirect();
  assert.equal((await direct).acquired, true);
});

test('direct runtime validates separate RTMP fields and preserves valid destination compatibility', () => {
  assert.throws(() => validateStreamConfiguration({
    rtmpServerUrl: 'rtmp://a.rtmp.youtube.com/live2',
    streamKey: 'rtmp://a.rtmp.youtube.com/live2/not-a-key',
  }), /stream key only/i);

  assert.deepEqual(buildStreamDestinations({
    rtmpServerUrl: 'rtmps://ingest.example.test/live/',
    streamKey: 'existing-key',
    subscriptionTier: 'pro',
    destinations: [{ isEnabled: true, rtmpServerUrl: 'rtmp://backup.example.test/app', streamKey: 'backup-key' }],
  }), [
    'rtmps://ingest.example.test/live/existing-key',
    'rtmp://backup.example.test/app/backup-key',
  ]);
});
