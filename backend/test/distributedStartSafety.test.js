import assert from 'node:assert/strict';
import test from 'node:test';
import { enqueueStreamStart, getStreamStartJobId } from '../streamStart.js';
import { acquireRedisLease } from '../redisLease.js';
import { runWithStreamLease } from '../streamLeaseRunner.js';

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
      if (script.includes("ARGV[1]")) {
        if (entry.value !== token) return 0;
      }
      this.entries.delete(key);
      return 1;
    }
    throw new Error('Unexpected Lua command');
  }
}

test('stream lease owner mapping is published while owned and removed when released', async () => {
  const redis = new FakeRedis();
  let observed;
  const result = await runWithStreamLease({
    redis, streamId: 'mapping-stream', workerId: 'worker-node-a',
    run: async (lease) => {
      observed = redis.entries.get(`streempulse:stream-owner:${lease.token}`)?.value;
      return 'done';
    },
  });
  assert.equal(result.value, 'done');
  assert.equal(observed, 'worker-node-a');
  assert.equal([...redis.entries.keys()].some((key) => key.startsWith('streempulse:stream-owner:')), false);
});

test('stream owner mapping refreshes for the entire active stream callback and cleans up on exit', async () => {
  const redis = new FakeRedis();
  let leaseToken;
  let finishStream;
  let streamEntered;
  const entered = new Promise((resolve) => { streamEntered = resolve; });
  const streamExit = new Promise((resolve) => { finishStream = resolve; });
  const activeRun = runWithStreamLease({
    redis,
    streamId: 'mapping-long-stream',
    workerId: 'worker-node-long-lived',
    run: async (lease) => {
      leaseToken = lease.token;
      streamEntered();
      await streamExit;
    },
  });

  await entered;
  const mappingKey = `streempulse:stream-owner:${leaseToken}`;
  const initialExpiry = redis.entries.get(mappingKey).expiresAt;
  redis.now += 10_000;
  await new Promise((resolve) => setTimeout(resolve, 5_100));
  const refreshedMapping = redis.entries.get(mappingKey);
  assert.equal(refreshedMapping?.value, 'worker-node-long-lived');
  assert.ok(refreshedMapping.expiresAt > initialExpiry);

  finishStream();
  await activeRun;
  assert.equal(redis.entries.has(mappingKey), false);
});

class FakeJob {
  constructor(id, data, state = 'waiting') {
    this.id = id;
    this.name = 'start-stream';
    this.data = data;
    this.state = state;
    this.removed = false;
  }
  async getState() { return this.state; }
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

function startRequestOptions({ redis, queue, stream, markStarting = async (value) => { value.status = 'starting'; } }) {
  if (stream.normalized === undefined) {
    Object.assign(stream, {
      normalized: true,
      normalization_status: 'ready',
      normalized_object_key: `processed/${stream.id}.mp4`,
      preprocess_profile: 'youtube-stream-copy-v1',
    });
  }
  return {
    redis,
    queue,
    streamId: stream.id,
    getStream: async () => stream,
    getSubscriptionTier: async () => 'pro',
    markStarting,
  };
}

test('two concurrent Start API operations enqueue one deterministic BullMQ job', async () => {
  const redis = new FakeRedis();
  const queue = new FakeQueue();
  const stream = { id: 'stream-concurrent', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value' };
  const options = startRequestOptions({ redis, queue, stream });

  const results = await Promise.all([
    enqueueStreamStart(options),
    enqueueStreamStart(options),
  ]);

  assert.equal(queue.addCount, 1);
  assert.equal([...results].filter((result) => result.kind === 'started').length, 1);
  assert.ok(results.some((result) => ['request-in-progress', 'already-running'].includes(result.kind)));
  assert.equal(queue.jobs.has(getStreamStartJobId(stream.id)), true);
});

test('worker-visible stream record is ensured before its BullMQ start job is added', async () => {
  const redis = new FakeRedis();
  const queue = new FakeQueue();
  const stream = { id: 'stream-persist-first', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value' };
  const steps = [];
  const options = startRequestOptions({
    redis,
    queue,
    stream,
    markStarting: async () => { steps.push('mark-starting'); },
  });
  options.ensureStreamRecord = async (record) => {
    assert.equal(record, stream);
    steps.push('ensure-record');
  };
  const addJob = queue.add.bind(queue);
  queue.add = async (...args) => {
    steps.push('enqueue');
    return addJob(...args);
  };

  const result = await enqueueStreamStart(options);

  assert.equal(result.kind, 'started');
  assert.deepEqual(steps, ['ensure-record', 'enqueue', 'mark-starting']);
});

test('a stream persistence failure prevents enqueueing a worker job', async () => {
  const redis = new FakeRedis();
  const queue = new FakeQueue();
  const stream = { id: 'stream-persist-failed', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value' };
  const options = startRequestOptions({ redis, queue, stream });
  options.ensureStreamRecord = async () => { throw new Error('persistence unavailable'); };

  await assert.rejects(enqueueStreamStart(options), /persistence unavailable/);
  assert.equal(queue.addCount, 0);
});

test('a stream access denial prevents persistence and enqueueing', async () => {
  const redis = new FakeRedis();
  const queue = new FakeQueue();
  const stream = { id: 'foreign-stream', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value' };
  const options = startRequestOptions({ redis, queue, stream });
  let persistenceCalls = 0;
  options.authorizeStream = async () => false;
  options.ensureStreamRecord = async () => { persistenceCalls++; };

  const result = await enqueueStreamStart(options);

  assert.deepEqual(result, { kind: 'not-found' });
  assert.equal(persistenceCalls, 0);
  assert.equal(queue.addCount, 0);
});

test('repeated Start while stream status is starting is rejected without enqueueing', async () => {
  const redis = new FakeRedis();
  const queue = new FakeQueue();
  const stream = { id: 'stream-starting', status: 'starting', video_url: '/uploads/clip.mp4', stream_key: 'key-value' };

  const result = await enqueueStreamStart(startRequestOptions({ redis, queue, stream }));
  assert.deepEqual(result, { kind: 'already-running', status: 'starting' });
  assert.equal(queue.addCount, 0);
});

test('existing legacy timestamp-ID active and waiting jobs prevent a second job', async () => {
  for (const state of ['active', 'waiting']) {
    const redis = new FakeRedis();
    const legacy = new FakeJob(`start-stream-stream-legacy-${state}-timestamp`, { streamId: 'stream-legacy' }, state);
    const queue = new FakeQueue([legacy]);
    const stream = { id: 'stream-legacy', status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value' };

    const result = await enqueueStreamStart(startRequestOptions({ redis, queue, stream }));
    assert.equal(result.kind, 'already-queued');
    assert.equal(result.jobId, legacy.id);
    assert.equal(queue.addCount, 0);
    assert.equal(stream.status, 'starting');
  }
});

test('failed and completed deterministic jobs are removed before a safe retry', async () => {
  for (const state of ['failed', 'completed']) {
    const redis = new FakeRedis();
    const id = `stream-retry-${state}`;
    const terminalJob = new FakeJob(getStreamStartJobId(id), { streamId: id }, state);
    const queue = new FakeQueue([terminalJob]);
    const stream = { id, status: 'idle', video_url: '/uploads/clip.mp4', stream_key: 'key-value' };

    const result = await enqueueStreamStart(startRequestOptions({ redis, queue, stream }));
    assert.equal(result.kind, 'started');
    assert.equal(queue.addCount, 1);
    assert.equal(terminalJob.removed, true);
  }
});

test('two worker instances competing for one stream produce only one owner', async () => {
  const redis = new FakeRedis();
  let releaseFirst;
  let firstEntered;
  const entered = new Promise((resolve) => { firstEntered = resolve; });
  const firstRun = new Promise((resolve) => { releaseFirst = resolve; });
  let starts = 0;

  const first = runWithStreamLease({
    redis,
    streamId: 'worker-race',
    workerId: 'replica-a',
    run: async () => { starts++; firstEntered(); await firstRun; },
  });
  await entered;
  const second = await runWithStreamLease({
    redis,
    streamId: 'worker-race',
    workerId: 'replica-b',
    run: async () => { starts++; },
  });

  assert.deepEqual(second, { acquired: false });
  assert.equal(starts, 1);
  releaseFirst();
  assert.equal((await first).acquired, true);
  assert.equal((await runWithStreamLease({
    redis,
    streamId: 'worker-race',
    workerId: 'replica-b',
    run: async () => { starts++; },
  })).acquired, true);
  assert.equal(starts, 2);
});

test('lease renewal extends ownership and recovery is possible after expiry', async () => {
  const redis = new FakeRedis();
  const lease = await acquireRedisLease(redis, 'lease-expiry-test', {
    ttlMs: 3_000,
    renewIntervalMs: 60_000,
    token: 'owner-one',
  });
  assert.ok(lease);

  redis.now += 2_500;
  assert.equal(await lease.renewNow(), true);
  redis.now += 2_000;
  const competing = await acquireRedisLease(redis, 'lease-expiry-test', {
    ttlMs: 3_000,
    renewIntervalMs: 60_000,
    token: 'owner-two',
  });
  assert.equal(competing, null);

  redis.now += 1_100;
  const recovered = await acquireRedisLease(redis, 'lease-expiry-test', {
    ttlMs: 3_000,
    renewIntervalMs: 60_000,
    token: 'owner-three',
  });
  assert.ok(recovered);
  await lease.release();
  assert.equal(redis.entries.get('lease-expiry-test').value, 'owner-three');
  await recovered.release();
});

test('stale lease owners cannot renew or release a successor lease', async () => {
  const redis = new FakeRedis();
  let lostError = null;
  const first = await acquireRedisLease(redis, 'lease-owner-test', {
    ttlMs: 2_000,
    renewIntervalMs: 60_000,
    token: 'first-owner',
    onLost: (error) => { lostError = error; },
  });
  redis.now += 2_100;
  const second = await acquireRedisLease(redis, 'lease-owner-test', {
    ttlMs: 2_000,
    renewIntervalMs: 60_000,
    token: 'second-owner',
  });
  assert.ok(second);

  assert.equal(await first.renewNow(), false);
  assert.match(lostError.message, /ownership was lost/i);
  assert.equal(await first.release(), false);
  assert.equal(redis.entries.get('lease-owner-test').value, 'second-owner');
  await second.release();
});

test('lease renewal retries transient Redis errors and keeps the lease healthy after recovery', async () => {
  const redis = new FakeRedis();
  const evaluate = redis.eval.bind(redis);
  let attempts = 0;
  redis.eval = async (...args) => {
    attempts++;
    if (attempts < 3) throw new Error('temporary connection timeout');
    return evaluate(...args);
  };
  let lostCalls = 0;
  const lease = await acquireRedisLease(redis, 'lease-transient-renewal', {
    ttlMs: 3_000,
    renewIntervalMs: 60_000,
    token: 'transient-owner',
    onLost: () => { lostCalls++; },
  });

  assert.equal(await lease.renewNow(), true);
  assert.equal(attempts, 3);
  assert.equal(lease.lost, false);
  assert.equal(lease.consecutiveRenewalErrors, 0);
  assert.equal(lostCalls, 0);
  await lease.release();
});

test('lease renewal stops after bounded transient failures', async () => {
  const redis = new FakeRedis();
  redis.eval = async () => { throw new Error('Redis unavailable'); };
  let lostError;
  const lease = await acquireRedisLease(redis, 'lease-renewal-outage', {
    ttlMs: 3_000,
    renewIntervalMs: 60_000,
    token: 'outage-owner',
    onLost: (error) => { lostError = error; },
  });

  assert.equal(await lease.renewNow(), false);
  assert.equal(lease.lost, true);
  assert.equal(lease.consecutiveRenewalErrors, 3);
  assert.match(lostError.message, /bounded retries/i);
  await lease.release();
});
