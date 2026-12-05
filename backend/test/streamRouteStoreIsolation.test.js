import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getStream, listStreams, transitionStreamStatus, updateStream, updateStreamStatus } from '../dataStore.js';

class Query {
  constructor(db, action, payload) { Object.assign(this, { db, action, payload, filters: [] }); }
  select() { return this; }
  eq(key, value) { this.filters.push((row) => row[key] === value); return this; }
  in(key, values) { this.filters.push((row) => values.includes(row[key])); return this; }
  matches(row) { return this.filters.every((filter) => filter(row)); }
  async maybeSingle() {
    const rows = this.db.rows.filter((row) => this.matches(row));
    if (this.action === 'update') rows.forEach((row) => Object.assign(row, this.payload));
    const row = rows[0] || null;
    return { data: row ? { ...row } : null, error: null };
  }
  then(resolve, reject) {
    return this.maybeSingle().then(({ data, error }) => resolve({ data: data ? [data] : [], error }), reject);
  }
}

class FakeDatabase {
  constructor() {
    this.rows = [{ id: 'route-stream', user_id: 'route-owner', status: 'idle', updated_at: '2026-01-01T00:00:00.000Z',
      video_url: '/ready.mp4', stream_key: 'key', normalized: true, normalization_status: 'ready',
      normalized_object_key: 'media/ready.mp4', preprocess_profile: 'youtube-stream-copy-v1', ui_metadata: { title: 'Before' } }];
  }
  from(table) {
    const db = this;
    if (table === 'stream_destinations') {
      return { select: () => ({ eq: async () => ({ data: [], error: null }) }) };
    }
    assert.equal(table, 'streams');
    return {
      select: () => new Query(db, 'select'),
      update: (payload) => new Query(db, 'update', payload),
    };
  }
}

test('Supabase stream handler operations never read or write the streams.json sentinel', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-route-sentinel-'));
  const sentinel = path.join(dir, 'streams.json');
  const sentinelContents = 'DO NOT READ OR WRITE';
  fs.writeFileSync(sentinel, sentinelContents);
  const db = new FakeDatabase();

  try {
    // Exercise the same storage operations used by the read, update, start,
    // graceful-stop, and force-stop handlers in server.js.
    assert.equal((await listStreams(db, sentinel, 'supabase', 'route-owner')).length, 1);
    assert.equal((await getStream(db, sentinel, 'route-stream', 'supabase', 'route-owner')).status, 'idle');
    assert.equal((await updateStream(db, dir, sentinel, 'route-stream', 'route-owner', { title: 'After' }, {
      mode: 'supabase', expectedStatus: 'idle',
    })).title, 'After');
    assert.ok(await transitionStreamStatus(db, dir, sentinel, 'route-stream', 'route-owner', ['idle'], 'starting', {
      last_started_at: '2026-03-04T05:06:07.000Z',
    }, 'supabase'));
    assert.equal(db.rows[0].last_started_at, '2026-03-04T05:06:07.000Z');
    assert.ok(await transitionStreamStatus(db, dir, sentinel, 'route-stream', 'route-owner', ['starting'], 'stopping', {}, 'supabase'));
    assert.ok(await updateStreamStatus(db, dir, sentinel, 'route-stream', 'route-owner', 'stopped', {}, 'supabase'));
    assert.equal(fs.readFileSync(sentinel, 'utf8'), sentinelContents);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server stream JSON accessors fail closed in Supabase mode', () => {
  const source = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  for (const accessor of ['function readStreams()', 'function writeStreams(streams)']) {
    const start = source.indexOf(accessor);
    assert.notEqual(start, -1, `missing ${accessor}`);
    const body = source.slice(start, source.indexOf('\n}', start) + 2);
    assert.match(body, /DATA_STORE === 'supabase'/);
    assert.match(body, /throw new Error\('streams\.json is unavailable/);
  }
});

test('force-stop requests worker confirmation without clearing process ownership', () => {
  const source = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  const start = source.indexOf("app.post('/api/streams/:id/force-stop'");
  const end = source.indexOf("app.get('/api/streams/:id/logs'", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const handler = source.slice(start, end);
  assert.match(handler, /status: 'stopping'/);
  assert.match(handler, /publish\('stream-control-bus'/);
  assert.match(handler, /status: 'stopping'/);
  assert.doesNotMatch(handler, /status: 'stopped'|ffmpeg_pid:\s*null|worker_node_id:\s*null/);
  assert.match(handler, /status: 'stopping',[\s\S]*?202/);
});