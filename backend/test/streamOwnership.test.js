import assert from 'node:assert/strict';
import test from 'node:test';
import {
  claimStreamOwnership,
  hasFreshHeartbeat,
  isStaleHeartbeat,
  updateStreamWhenOwned,
} from '../streamOwnership.js';

class FakeStreamQuery {
  constructor(database, action, payload) {
    this.database = database;
    this.action = action;
    this.payload = payload;
    this.filters = [];
  }

  select() { return this; }
  eq(column, value) { this.filters.push({ kind: 'eq', column, value }); return this; }
  is(column, value) { this.filters.push({ kind: 'is', column, value }); return this; }

  async maybeSingle() {
    const row = this.database.row;
    if (this.action === 'select') {
      return { data: row ? { ...row } : null, error: null };
    }
    const matches = row && this.filters.every((filter) => row[filter.column] === filter.value);
    if (!matches) return { data: null, error: null };
    this.database.row = { ...row, ...this.payload };
    return { data: { id: this.database.row.id }, error: null };
  }
}

class FakeDatabase {
  constructor(row) { this.row = row; this.claimBarrier = null; }
  async rpc(name, args) {
    assert.equal(name, 'claim_stream_ownership');
    if (this.claimBarrier) await this.claimBarrier();
    const row = this.row;
    if (!row || (row.worker_node_id && row.worker_node_id !== args.p_token)) {
      return { data: null, error: null };
    }
    const generation = Number(row.fencing_generation || 0) + 1;
    this.row = { ...row, ...args.p_updates, worker_node_id: args.p_token, fencing_generation: generation };
    return { data: [{ fencing_generation: generation }], error: null };
  }
  from(table) {
    assert.equal(table, 'streams');
    return {
      select: () => new FakeStreamQuery(this, 'select'),
      update: (payload) => new FakeStreamQuery(this, 'update', payload),
    };
  }
}

test('a stale owner cannot update or release a newer stream claim', async () => {
  const database = new FakeDatabase({
    id: 'stream-fence',
    status: 'live',
    worker_node_id: 'new-owner',
    fencing_generation: 8,
    last_heartbeat: new Date().toISOString(),
  });

  assert.equal(await updateStreamWhenOwned(database, {
    streamId: 'stream-fence',
    token: 'old-owner',
    generation: 7,
    updates: { status: 'ERROR', last_error: 'stale owner' },
    release: true,
  }), false);
  assert.deepEqual(database.row, {
    id: 'stream-fence',
    status: 'live',
    worker_node_id: 'new-owner',
    fencing_generation: 8,
    last_heartbeat: database.row.last_heartbeat,
  });
});

test('a conditional claim allows one owner and fences the competing claimant', async () => {
  const now = Date.now();
  const database = new FakeDatabase({
    id: 'stream-claim',
    status: 'idle',
    worker_node_id: null,
    last_heartbeat: null,
  });

  assert.deepEqual(await claimStreamOwnership(database, {
    streamId: 'stream-claim',
    token: 'owner-one',
    updates: { status: 'starting', last_heartbeat: new Date(now).toISOString() },
    now,
  }), { token: 'owner-one', generation: 1 });
  assert.equal(await claimStreamOwnership(database, {
    streamId: 'stream-claim',
    token: 'owner-two',
    updates: { status: 'starting', last_heartbeat: new Date(now).toISOString() },
    now,
  }), null);
  assert.equal(database.row.worker_node_id, 'owner-one');
  assert.equal(database.row.fencing_generation, 1);
});

test('database failure during ownership claim propagates without granting ownership', async () => {
  const failure = new Error('database unavailable');
  const database = { rpc: async () => ({ data: null, error: failure }) };
  await assert.rejects(
    claimStreamOwnership(database, { streamId: 'claim-db-failure', token: 'candidate' }),
    (error) => error === failure,
  );
});

test('atomic claims advance monotonically and delayed writes/releases from an old generation fail', async () => {
  const database = new FakeDatabase({ id: 'stream-generations', status: 'idle', worker_node_id: null, fencing_generation: 11 });
  const first = await claimStreamOwnership(database, { streamId: 'stream-generations', token: 'owner-a' });
  assert.deepEqual(first, { token: 'owner-a', generation: 12 });

  // Model an explicitly verified stop by making the persisted row idle, then
  // permit the next claim. Automatic stale-owner takeover remains disallowed.
  database.row.worker_node_id = null;
  database.row.status = 'idle';
  const second = await claimStreamOwnership(database, { streamId: 'stream-generations', token: 'owner-b' });
  assert.deepEqual(second, { token: 'owner-b', generation: 13 });
  assert.equal(await updateStreamWhenOwned(database, {
    streamId: 'stream-generations', token: 'owner-a', generation: 12,
    updates: { status: 'stopped' }, release: true,
  }), false);
  assert.equal(database.row.worker_node_id, 'owner-b');
  assert.equal(database.row.fencing_generation, 13);
});

test('two concurrent atomic claim RPCs return one owner and one increasing generation', async () => {
  const database = new FakeDatabase({ id: 'stream-atomic-rpc', status: 'idle', worker_node_id: null, fencing_generation: 0 });
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let arrivals = 0;
  database.claimBarrier = async () => {
    arrivals++;
    if (arrivals === 2) releaseGate();
    await gate;
  };
  const results = await Promise.all([
    claimStreamOwnership(database, { streamId: 'stream-atomic-rpc', token: 'a' }),
    claimStreamOwnership(database, { streamId: 'stream-atomic-rpc', token: 'b' }),
  ]);
  database.claimBarrier = null;
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(database.row.fencing_generation, 1);
});

test('expired Redis/database heartbeat does not permit replacing a token-bearing owner', async () => {
  const now = Date.now();
  assert.equal(hasFreshHeartbeat(new Date(now - 1_000).toISOString(), { now }), true);
  assert.equal(hasFreshHeartbeat(new Date(now - 31_000).toISOString(), { now }), false);

  const database = new FakeDatabase({
    id: 'stream-expired',
    status: 'reconnecting',
    worker_node_id: 'expired-owner',
    fencing_generation: 4,
    last_heartbeat: new Date(now - 31_000).toISOString(),
  });
  assert.equal(await claimStreamOwnership(database, {
    streamId: 'stream-expired',
    token: 'replacement-owner',
    updates: { status: 'starting', last_heartbeat: new Date(now).toISOString() },
    now,
  }), null);
  assert.equal(database.row.worker_node_id, 'expired-owner');
});

test('missing and malformed heartbeats are stale while recent heartbeats are fresh', () => {
  const now = Date.now();
  assert.equal(isStaleHeartbeat(null, { now }), true);
  assert.equal(isStaleHeartbeat('not-a-timestamp', { now }), true);
  assert.equal(isStaleHeartbeat(new Date(now - 31_000).toISOString(), { now }), true);
  assert.equal(isStaleHeartbeat(new Date(now - 1_000).toISOString(), { now }), false);
});
