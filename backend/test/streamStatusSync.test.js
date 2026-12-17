import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeStreamRuntimeState } from '../streamStatusSync.js';

test('Supabase runtime state repairs a stale local stream cache without changing configuration', () => {
  const local = [{
    id: 's1', user_id: 'u1', status: 'starting', ffmpeg_pid: 123,
    video_url: 'media/clip.mp4', stream_key: 'direct-rtmp-key', title: 'Configured title',
  }];
  const result = mergeStreamRuntimeState(local, [{
    id: 's1', user_id: 'u1', status: 'stopped', ffmpeg_pid: null,
    worker_node_id: null, last_heartbeat: null, last_stopped_at: '2026-12-17T00:00:00.000Z',
    updated_at: '2026-12-17T00:00:00.000Z',
  }]);

  assert.equal(result.changed, true);
  assert.equal(result.streams[0].status, 'stopped');
  assert.equal(result.streams[0].ffmpeg_pid, null);
  assert.equal(result.streams[0].video_url, 'media/clip.mp4');
  assert.equal(result.streams[0].stream_key, 'direct-rtmp-key');
  assert.equal(result.streams[0].title, 'Configured title');
});

test('runtime reconciliation ignores unmatched streams and owner-mismatched rows', () => {
  const local = [{ id: 's1', user_id: 'u1', status: 'live', stream_key: 'key' }];
  const result = mergeStreamRuntimeState(local, [
    { id: 's1', user_id: 'other-user', status: 'stopped' },
    { id: 'other', user_id: 'u1', status: 'stopped' },
  ]);

  assert.equal(result.changed, false);
  assert.equal(result.streams[0], local[0]);
  assert.equal(result.streams[0].status, 'live');
});
