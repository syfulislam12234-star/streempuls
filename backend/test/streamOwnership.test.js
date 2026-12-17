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
  constructor(row) { this.row = row; }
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
    last_heartbeat: new Date().toISOString(),
  });

  assert.equal(await updateStreamWhenOwned(database, {
    streamId: 'stream-fence',
    token: 'old-owner',
    updates: { status: 'ERROR', last_error: 'stale owner' },
    release: true,
  }), false);
  assert.deepEqual(database.row, {
    id: 'stream-fence',
    status: 'live',
    worker_node_id: 'new-owner',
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
      updated_at: null,
  });

  assert.equal(await claimStreamOwnership(database, {
    streamId: 'stream-claim',
    token: 'owner-one',
    updates: { status: 'starting', last_heartbeat: new Date(now).toISOString() },
    now,
  }), true);
  assert.equal(await claimStreamOwnership(database, {
    streamId: 'stream-claim',
    token: 'owner-two',
    updates: { status: 'starting', last_heartbeat: new Date(now).toISOString() },
    now,
  }), false);
  assert.equal(database.row.worker_node_id, 'owner-one');
});

test('a claim is fenced if heartbeat or updated_at changes after the observed SELECT', async () => {
  for (const changedColumn of ['last_heartbeat', 'updated_at']) {
    const now = Date.now();
    const database = new FakeDatabase({
      id: `stream-claim-race-${changedColumn}`,
      status: 'idle',
      worker_node_id: null,
      last_heartbeat: null,
      updated_at: new Date(now - 60_000).toISOString(),
    });
    const originalFrom = database.from.bind(database);
    let selectRead = false;
    database.from = (table) => {
      const queries = originalFrom(table);
      const originalSelect = queries.select;
      queries.select = (...args) => {
        const query = originalSelect(...args);
        const originalMaybeSingle = query.maybeSingle.bind(query);
        query.maybeSingle = async () => {
          const result = await originalMaybeSingle();
          if (!selectRead) {
            selectRead = true;
            database.row[changedColumn] = new Date(now).toISOString();
          }
          return result;
        };
        return query;
      };
      return queries;
    };

    assert.equal(await claimStreamOwnership(database, {
      streamId: database.row.id,
      token: 'stale-claimant',
      updates: { status: 'starting', last_heartbeat: new Date(now).toISOString() },
      now,
    }), false, `${changedColumn} changes must invalidate the stale claim`);
    assert.equal(database.row.worker_node_id, null);
  }
});

test('only an expired owner can be replaced and a valid heartbeat remains protected', async () => {
  const now = Date.now();
  assert.equal(hasFreshHeartbeat(new Date(now - 1_000).toISOString(), { now }), true);
  assert.equal(hasFreshHeartbeat(new Date(now - 31_000).toISOString(), { now }), false);

  const database = new FakeDatabase({
    id: 'stream-expired',
    status: 'reconnecting',
    worker_node_id: 'expired-owner',
    last_heartbeat: new Date(now - 31_000).toISOString(),
    updated_at: null,
  });
  assert.equal(await claimStreamOwnership(database, {
    streamId: 'stream-expired',
    token: 'replacement-owner',
    updates: { status: 'starting', last_heartbeat: new Date(now).toISOString() },
    now,
  }), true);
  assert.equal(database.row.worker_node_id, 'replacement-owner');
});

test('fresh database heartbeat is protected by mapped live worker and reclaimable after worker heartbeat expires', async () => {
  const now = Date.now();
  const makeDatabase = () => new FakeDatabase({
    id: 'stream-runtime-heartbeat', status: 'starting', worker_node_id: 'lease-token-old',
    last_heartbeat: new Date(now - 1_000).toISOString(), updated_at: new Date(now - 1_000).toISOString(),
  });
  const redis = { get: async (key) => ({
    'streempulse:stream-owner:lease-token-old': 'worker-node-old',
    'worker:heartbeat:worker-node-old': '{"timestamp":123}',
  })[key] ?? null };
  const options = {
    streamId: 'stream-runtime-heartbeat', token: 'lease-token-new', now, redis,
    updates: { status: 'starting', last_heartbeat: new Date(now).toISOString() },
  };

  const liveDatabase = makeDatabase();
  assert.equal(await claimStreamOwnership(liveDatabase, options), false);
  assert.equal(liveDatabase.row.worker_node_id, 'lease-token-old');

  redis.get = async (key) => key === 'streempulse:stream-owner:lease-token-old' ? 'worker-node-old' : null;
  const deadDatabase = makeDatabase();
  assert.equal(await claimStreamOwnership(deadDatabase, options), true);
  assert.equal(deadDatabase.row.worker_node_id, 'lease-token-new');
});

test('fresh ownership fails closed when Redis mapping cannot be resolved', async () => {
  const now = Date.now();
  const database = new FakeDatabase({ id: 'stream-unmapped', status: 'live', worker_node_id: 'old-token',
    last_heartbeat: new Date(now).toISOString(), updated_at: new Date(now).toISOString() });
  assert.equal(await claimStreamOwnership(database, {
    streamId: database.row.id, token: 'new-token', redis: { get: async () => null }, now,
  }), false);
});

test('missing and malformed heartbeats are stale while recent heartbeats are fresh', () => {
  const now = Date.now();
  assert.equal(isStaleHeartbeat(null, { now }), true);
  assert.equal(isStaleHeartbeat('not-a-timestamp', { now }), true);
  assert.equal(isStaleHeartbeat(new Date(now - 31_000).toISOString(), { now }), true);
  assert.equal(isStaleHeartbeat(new Date(now - 1_000).toISOString(), { now }), false);
});
