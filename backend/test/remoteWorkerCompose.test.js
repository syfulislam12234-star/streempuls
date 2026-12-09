import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

test('remote worker compose uses external Redis and has no external resources', async () => {
  const compose = await readFile(new URL('../../docker-compose.worker-remote.yml', import.meta.url), 'utf8');

  assert.doesNotMatch(compose, /^  redis:\s*$/m);
  assert.doesNotMatch(compose, /^\s+image:\s*redis\b/m);
  assert.match(compose, /REDIS_URL=\$\{REDIS_URL:\?REDIS_URL is required\}/);
  assert.match(compose, /WORKER_NODE_ID=\$\{WORKER_NODE_ID:\?WORKER_NODE_ID is required\}/);
  assert.doesNotMatch(compose, /REDIS_HOST/);
  assert.doesNotMatch(compose, /ngmo1j2rgqgw7hxfoqes5q1r/);
  assert.doesNotMatch(compose, /^networks:\s*$/m);
  assert.doesNotMatch(compose, /^\s+(?:external:\s*true|name:\s*ngmo1j2rgqgw7hxfoqes5q1r)/m);
});