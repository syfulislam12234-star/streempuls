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
  assert.doesNotMatch(startRoute, /last_started_at:\s*streams\[index\]\.last_started_at\s*\|\|/);
});