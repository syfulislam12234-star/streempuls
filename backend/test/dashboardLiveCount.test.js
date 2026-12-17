import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

const dashboardPath = new URL('../../src/components/StreamingDashboard.tsx', import.meta.url);
const liveStatusPath = new URL('../../src/components/liveStreamStatus.ts', import.meta.url);
const appPath = new URL('../../src/App.tsx', import.meta.url);

test('top-level live count uses the same confirmed-live statuses as stream cards', async () => {
  const source = await readFile(dashboardPath, 'utf8');
  const app = await readFile(appPath, 'utf8');
  const helper = await readFile(liveStatusPath, 'utf8');
  assert.match(helper, /status === 'live'/);
  assert.doesNotMatch(helper, /starting|stopping|queued|reconnecting/);
  assert.match(source, /isConfirmedLiveStatus\(stream\.status\)/);
  assert.match(source, /countConfirmedLiveStreams\(reconciledData\)/);
  assert.match(app, /countConfirmedLiveStreams\(streams\)/);
});