import assert from 'node:assert/strict';
import test from 'node:test';
import { getSupabaseStreamChannelUsage, StreamChannelLimitError } from '../streamChannelLimit.js';

class Query {
  constructor(rows, error = null) {
    this.rows = rows;
    this.error = error;
    this.filters = [];
  }
  select() { return this; }
  eq(column, value) { this.filters.push((row) => row[column] === value); return this; }
  async maybeSingle() {
    if (this.error) return { data: null, error: this.error };
    const row = this.rows.find((candidate) => this.filters.every((filter) => filter(candidate)));
    return { data: row || null, error: null };
  }
  async then(resolve, reject) {
    try {
      if (this.error) return resolve({ data: null, error: this.error });
      return resolve({
        data: this.rows.filter((candidate) => this.filters.every((filter) => filter(candidate))),
        error: null,
      });
    } catch (error) {
      return reject(error);
    }
  }
}

class FakeDatabase {
  constructor({ profiles = [], streams = [], errors = {} } = {}) {
    this.profiles = profiles;
    this.streams = streams;
    this.errors = errors;
  }
  from(table) {
    return new Query(this[table], this.errors[table] || null);
  }
}

test('counts only active Supabase streams and excludes stopped/terminal states', async () => {
  const database = new FakeDatabase({
    profiles: [{ id: 'owner', channel_limit: 3 }],
    streams: [
      { id: 'idle', user_id: 'owner', status: 'idle' },
      { id: 'active', user_id: 'owner', status: 'active' },
      { id: 'live', user_id: 'owner', status: 'live' },
      { id: 'stopping', user_id: 'owner', status: 'stopping' },
      { id: 'stopped', user_id: 'owner', status: 'stopped' },
      { id: 'other', user_id: 'other', status: 'active' },
    ],
  });

  const usage = await getSupabaseStreamChannelUsage(database, 'owner');

  assert.deepEqual(usage, { channelLimit: 3, configuredCount: 5, activeCount: 3 });
});

test('fails closed when Supabase cannot provide a valid profile channel limit', async () => {
  const invalidLimitDatabase = new FakeDatabase({
    profiles: [{ id: 'owner', channel_limit: 0 }],
  });
  await assert.rejects(
    getSupabaseStreamChannelUsage(invalidLimitDatabase, 'owner'),
    (error) => error instanceof StreamChannelLimitError && error.code === 'STREAM_CHANNEL_LIMIT_INVALID',
  );

  const unavailableDatabase = new FakeDatabase({
    profiles: [{ id: 'owner', channel_limit: 1 }],
    errors: { streams: { code: '42501', message: 'permission denied' } },
  });
  await assert.rejects(
    getSupabaseStreamChannelUsage(unavailableDatabase, 'owner', { streamsFile: 'unused' }),
    (error) => error instanceof StreamChannelLimitError && error.code === 'STREAM_CHANNEL_LIMIT_LOOKUP_FAILED',
  );
});
