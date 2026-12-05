import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

test('cluster deployment uses non-evicting Redis and documents replica cache isolation', async () => {
  const compose = await readFile(new URL('../docker-compose.yml', import.meta.url), 'utf8');
  const notes = await readFile(new URL('../../MIGRATION_NOTES.md', import.meta.url), 'utf8');
  assert.match(compose, /--maxmemory-policy noeviction/);
  assert.doesNotMatch(compose, /--maxmemory-policy allkeys-lru/);
  assert.match(notes, /each worker replica should have its own `video-cache` volume/i);
  assert.match(notes, /docker compose up --scale backend-api=N/);
});

test('worker node default is host-unique and explicit identity still wins', async () => {
  const source = await readFile(new URL('../worker.js', import.meta.url), 'utf8');
  assert.match(source, /process\.env\.WORKER_NODE_ID \|\| `worker-node-\$\{os\.hostname\(\)\}-\$\{randomUUID\(\)\.slice\(0, 8\)\}`/);
});