import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createStream, deleteStream, getStream, listStreams, streamToDatabase, transitionStreamStatus, updateStream,
} from '../dataStore.js';

const sample = {
  id: 'cutover-stream', user_id: 'owner-a', video_url: '/uploads/a.mp4', stream_key: 'secret',
  rtmp_server_url: 'rtmp://example/live', status: 'idle', updated_at: '2026-01-01T00:00:00.000Z',
  title: 'UI title', description: 'desc', category: 'Music', visibility: 'private',
  scheduled_for: null, orientation: 'landscape', audience: 'public', thumbnail_url: '/thumb.jpg',
  dropped_frames: 50, health_status: 'warning', telemetry_timestamp: 'now', cache_progress_pct: 42,
};

class Query {
  constructor(db, table, action = 'select', payload = null) { Object.assign(this, { db, table, action, payload, filters: [] }); }
  select(columns) { this.columns = columns; return this; }
  eq(key, value) { this.filters.push((row) => row[key] === value); return this; }
  in(key, values) { this.filters.push((row) => values.includes(row[key])); return this; }
  matches(row) { return this.filters.every((filter) => filter(row)); }
  async maybeSingle() { this.singleResult = true; const { data } = await this.execute(); return { data: Array.isArray(data) ? data[0] || null : data, error: null }; }
  async single() { return this.maybeSingle(); }
  async execute() {
    await Promise.resolve();
    const rows = this.db[this.table];
    const matched = rows.filter((row) => this.matches(row));
    if (this.action === 'insert') {
      if (rows.some((row) => row.id === this.payload.id)) return { data: null, error: { code: '23505' } };
      rows.push({ ...this.payload }); return { data: { ...this.payload }, error: null };
    }
    if (this.action === 'update') {
      const changed = matched.slice(0, 1);
      changed.forEach((row) => Object.assign(row, this.payload));
      return { data: this.singleResult ? (changed.length ? { ...changed[0] } : null) : changed.map((row) => ({ ...row })), error: null };
    }
    if (this.action === 'delete') this.db[this.table] = rows.filter((row) => !this.matches(row));
    return { data: this.action === 'select' && this.singleResult ? matched[0] || null : matched.map((row) => ({ ...row })), error: null };
  }
  then(resolve, reject) { return this.execute().then(resolve, reject); }
}

class Database {
  streams = [];
  stream_destinations = [];
  from(table) {
    const database = this;
    return {
      select: () => new Query(database, table),
      insert: (payload) => new Query(database, table, 'insert', payload),
      update: (payload) => new Query(database, table, 'update', payload),
      delete: () => new Query(database, table, 'delete'),
    };
  }
}

test('Supabase stream CRUD stores only allowed UI fields in ui_metadata and never touches JSON', async () => {
  const db = new Database();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-cutover-'));
  const file = path.join(temp, 'streams.json');
  fs.writeFileSync(file, 'forbidden sentinel');
  const saved = await createStream(db, temp, file, sample, 'supabase');
  assert.equal(saved.title, sample.title);
  assert.deepEqual(db.streams[0].ui_metadata, {
    title: sample.title, description: sample.description, category: sample.category,
    visibility: sample.visibility, scheduled_for: null, orientation: sample.orientation,
    audience: sample.audience, thumbnail_url: sample.thumbnail_url,
  });
  for (const field of ['dropped_frames', 'health_status', 'telemetry_timestamp', 'cache_progress_pct']) {
    assert.equal(Object.hasOwn(db.streams[0], field), false);
  }
  assert.equal((await getStream(db, file, sample.id, 'supabase')).title, sample.title);
  assert.equal((await listStreams(db, file, 'supabase', 'owner-a')).length, 1);
  const changed = await updateStream(db, temp, file, sample.id, 'owner-a', { title: 'Updated', dropped_frames: 99 }, { mode: 'supabase' });
  assert.equal(changed.title, 'Updated');
  assert.deepEqual(db.streams[0].ui_metadata, {
    title: 'Updated', description: sample.description, category: sample.category,
    visibility: sample.visibility, scheduled_for: null, orientation: sample.orientation,
    audience: sample.audience, thumbnail_url: sample.thumbnail_url,
  });
  assert.equal(await transitionStreamStatus(db, temp, file, sample.id, 'owner-a', ['idle'], 'starting', { last_started_at: '2026-02-02' }, 'supabase') !== null, true);
  assert.equal(await transitionStreamStatus(db, temp, file, sample.id, 'owner-a', ['idle'], 'live', {}, 'supabase'), null);
  assert.equal(fs.readFileSync(file, 'utf8'), 'forbidden sentinel');
  assert.equal(await deleteStream(db, temp, file, sample.id, 'owner-a', { mode: 'supabase', allowedStatuses: ['idle'] }), false);
  assert.equal(await deleteStream(db, temp, file, sample.id, 'owner-a', { mode: 'supabase', allowedStatuses: ['starting'] }), true);
  fs.rmSync(temp, { recursive: true, force: true });
});

test('JSON CRUD and guarded transitions retain the existing streams catalog shape', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-json-'));
  const file = path.join(dir, 'streams.json');
  await createStream(null, dir, file, sample, 'json');
  assert.equal((await getStream(null, file, sample.id, 'json')).title, sample.title);
  assert.equal(await transitionStreamStatus(null, dir, file, sample.id, 'owner-a', ['idle'], 'starting', {}, 'json') !== null, true);
  assert.equal(await transitionStreamStatus(null, dir, file, sample.id, 'owner-a', ['idle'], 'live', {}, 'json'), null);
  assert.equal((await updateStream(null, dir, file, sample.id, 'owner-a', { title: 'Edited' }, { mode: 'json' })).title, 'Edited');
  assert.equal(await deleteStream(null, dir, file, sample.id, 'owner-a', { mode: 'json', allowedStatuses: ['starting'] }), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Supabase serialization excludes unapproved UI and all telemetry fields', () => {
  const row = streamToDatabase(sample);
  assert.deepEqual(Object.keys(row.ui_metadata).sort(), ['audience', 'category', 'description', 'orientation', 'scheduled_for', 'thumbnail_url', 'title', 'visibility'].sort());

test('Supabase runtime columns override stale UI metadata for stream status and process ownership', async () => {
  const db = new Database();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-runtime-authority-'));
  const file = path.join(dir, 'unused.json');
  db.streams.push({
    id: 'runtime-stream', user_id: 'owner-a', video_url: '/uploads/a.mp4', stream_key: 'key',
    rtmp_server_url: 'rtmp://example/live', status: 'stopped', ffmpeg_pid: null,
    worker_node_id: null, last_heartbeat: null, updated_at: '2026-02-02T00:00:00.000Z',
    ui_metadata: { title: 'Title', status: 'live', ffmpeg_pid: 4242, worker_node_id: 'stale-worker' },
  });

  const [stream] = await listStreams(db, file, 'supabase', 'owner-a');
  assert.equal(stream.status, 'stopped');
  assert.equal(stream.ffmpeg_pid, null);
  assert.equal(stream.worker_node_id, null);
  assert.equal(stream.last_heartbeat, null);
  assert.equal(stream.title, 'Title');
  fs.rmSync(dir, { recursive: true, force: true });
});
  assert.equal(Object.hasOwn(row, 'dropped_frames'), false);
});

test('Supabase runtime columns override stale UI metadata for stream status and process ownership', async () => {
  const db = new Database();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-runtime-authority-'));
  const file = path.join(dir, 'unused.json');
  db.streams.push({
    id: 'runtime-stream', user_id: 'owner-a', video_url: '/uploads/a.mp4', stream_key: 'key',
    rtmp_server_url: 'rtmp://example/live', status: 'stopped', ffmpeg_pid: null,
    worker_node_id: null, last_heartbeat: null, updated_at: '2026-02-02T00:00:00.000Z',
    ui_metadata: { title: 'Title', status: 'live', ffmpeg_pid: 4242, worker_node_id: 'stale-worker' },
  });

  const [stream] = await listStreams(db, file, 'supabase', 'owner-a');
  assert.equal(stream.status, 'stopped');
  assert.equal(stream.ffmpeg_pid, null);
  assert.equal(stream.worker_node_id, null);
  assert.equal(stream.last_heartbeat, null);
  assert.equal(stream.title, 'Title');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('two API replicas race start transitions with one Supabase winner and preserve worker-owned columns', async () => {
  const db = new Database();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-race-'));
  const file = path.join(dir, 'must-not-exist.json');
  await createStream(db, dir, file, sample, 'supabase');
  const [left, right] = await Promise.all([
    transitionStreamStatus(db, dir, file, sample.id, sample.user_id, ['idle'], 'starting', { last_started_at: 'one' }, 'supabase'),
    transitionStreamStatus(db, dir, file, sample.id, sample.user_id, ['idle'], 'starting', { last_started_at: 'two' }, 'supabase'),
  ]);
  assert.equal([left, right].filter(Boolean).length, 1);
  db.streams[0].worker_node_id = 'worker-runtime-owner';
  await updateStream(db, dir, file, sample.id, sample.user_id, { title: 'UI edit' }, { mode: 'supabase' });
  assert.equal(db.streams[0].worker_node_id, 'worker-runtime-owner');
  assert.equal(fs.existsSync(file), false);
  fs.rmSync(dir, { recursive: true, force: true });
});
