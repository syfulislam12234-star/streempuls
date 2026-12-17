import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('getStreams does not fabricate a demo stream after API failures', async () => {
  const source = await readFile(new URL('../../src/services/apiClient.ts', import.meta.url), 'utf8');
  const methodStart = source.indexOf('async getStreams(): Promise<StreamRecord[]>');
  const methodEnd = source.indexOf('// 3. Create a stream record', methodStart);
  assert.ok(methodStart >= 0 && methodEnd > methodStart);
  const method = source.slice(methodStart, methodEnd);

  assert.match(method, /return data\.streams;/);
  assert.match(method, /Authentication required[^\n]*throw e/);
  assert.match(method, /return \[\];/);
  assert.doesNotMatch(method, /prod-stream-01|sample_lofi_broadcast|live_728491823/);
});
