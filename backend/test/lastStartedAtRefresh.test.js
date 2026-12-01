import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('stream Start refreshes last_started_at instead of preserving a stale run timestamp', async () => {
  const source = await readFile(new URL('../server.js', import.meta.url), 'utf8');
  const routeStart = source.indexOf("app.post('/api/streams/:id/start'");
  const routeEnd = source.indexOf("app.post('/api/streams/:id/stop'", routeStart);
  assert.notEqual(routeStart, -1, 'stream Start route exists');
  assert.notEqual(routeEnd, -1, 'stream Start route has an end boundary');

  const startRoute = source.slice(routeStart, routeEnd);
  assert.match(startRoute, /const startedAt = new Date\(\)\.toISOString\(\);/);
  assert.match(startRoute, /updated_at: startedAt,/);
  assert.match(startRoute, /last_started_at: startedAt,/);
  assert.match(startRoute, /stream\.last_started_at = startedAt;/);
  assert.match(startRoute, /\.update\(\{\s*last_started_at: startedAt,/);
  assert.doesNotMatch(startRoute, /last_started_at:\s*streams\[index\]\.last_started_at\s*\|\|/);
});

test('first live status transition uses a fresh timestamp rather than stale telemetry fields', async () => {
  const source = await readFile(new URL('../server.js', import.meta.url), 'utf8');
  const bridgeStart = source.indexOf("sub.on('message', async (_channel, message) => {");
  const bridgeEnd = source.indexOf("attachStreamStatusBridge().catch", bridgeStart);
  assert.notEqual(bridgeStart, -1, 'status bridge exists');
  assert.notEqual(bridgeEnd, -1, 'status bridge has an end boundary');

  const bridge = source.slice(bridgeStart, bridgeEnd);
  assert.match(bridge, /if \(nextStatus === 'live' && current\.status !== 'live'\)\s*\{\s*next\.last_started_at = new Date\(\)\.toISOString\(\);/);
  assert.doesNotMatch(bridge, /last_started_at:\s*payload\.(?:last_started_at|lastStartedAt)/);
});