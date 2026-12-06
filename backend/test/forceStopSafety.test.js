import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { reconcileStaleStartupRow } from '../workerStartupReconciliation.js';

test('force-stop route keeps stream stopping and ownership fields until worker confirmation', () => {
  const source = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  const start = source.indexOf("app.post('/api/streams/:id/force-stop'");
  const end = source.indexOf("app.get('/api/streams/:id/logs'", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const handler = source.slice(start, end);
  assert.match(handler, /status: 'stopping'/);
  assert.match(handler, /publish\('stream-control-bus'/);
  assert.match(handler, /202/);
  assert.doesNotMatch(handler, /status: 'stopped'|ffmpeg_pid:\s*null|worker_node_id:\s*null/);
});

test('Free force-stop does not publish STOP for terminal or already-stopping rows', () => {
  const source = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  const start = source.indexOf("app.post('/api/streams/:id/force-stop'");
  const end = source.indexOf("app.get('/api/streams/:id/logs'", start);
  const handler = source.slice(start, end);
  assert.match(handler, /isFreeTierProfile\(freeProfile\)[\s\S]*?\['idle', 'stopped', 'failed'\]/);
  assert.match(handler, /isFreeTierProfile\(freeProfile\)[\s\S]*?currentStatus === 'stopping'/);
  assert.match(handler, /\.in\('status', \['queued', 'starting', 'active', 'live', 'running', 'reconnecting', 'stopping', \.\.\.\(freeProfile/);
});

test('stale stop does not clear owner or PID when worker cannot prove local process ownership', async () => {
  const row = {
    id: 'test-stream', status: 'stopping', worker_node_id: 'remote-owner',
    last_heartbeat: new Date(1_000).toISOString(), updated_at: new Date(1_000).toISOString(), ffmpeg_pid: 4242,
  };
  let updates = 0;
  const database = {
    from(table) {
      assert.equal(table, 'streams');
      return {
        select() {
          return {
            in: async () => ({ data: [], error: null }),
          };
        },
        update() {
          updates++;
          throw new Error('Must not clear an unconfirmed process');
        },
      };
    },
  };
  const result = await reconcileStaleStartupRow({
    database,
    redis: { async get() { return null; } },
    activeStreams: new Map(),
    stopLocalStream: async () => false,
    row,
    staleCutoff: new Date(5_000).toISOString(),
    now: new Date(10_000).toISOString(),
    logger: { warn() {}, error() {} },
  });
  assert.equal(result, false);
  assert.equal(updates, 0);
  assert.equal(row.status, 'stopping');
  assert.equal(row.worker_node_id, 'remote-owner');
  assert.equal(row.ffmpeg_pid, 4242);
});