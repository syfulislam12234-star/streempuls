import assert from 'node:assert/strict';
import test from 'node:test';
import { formatActiveProcessCount, removeTrackedStream, stopControllerOnce } from '../streamProcessTracker.js';

test('stale controller cleanup cannot remove a newer stream owner', () => {
  const activeStreams = new Map();
  const staleController = {};
  const currentController = {};
  activeStreams.set('stream-a', currentController);

  assert.equal(removeTrackedStream(activeStreams, 'stream-a', staleController), false);
  assert.equal(activeStreams.get('stream-a'), currentController);
  assert.equal(formatActiveProcessCount(activeStreams, 10), '1/10');
});

test('confirmed removal reports the post-stop process count', () => {
  const activeStreams = new Map([['stream-a', {}], ['stream-b', {}]]);
  const owner = activeStreams.get('stream-a');

  assert.equal(removeTrackedStream(activeStreams, 'stream-a', owner), true);
  assert.equal(formatActiveProcessCount(activeStreams, 10), '1/10');
});

test('overlapping stop requests share one stop operation', async () => {
  const controller = {};
  let releaseStop;
  let stopCalls = 0;
  const stop = () => stopControllerOnce(controller, () => {
    stopCalls++;
    return new Promise((resolve) => { releaseStop = resolve; });
  });

  const first = stop();
  const second = stop();
  await Promise.resolve();
  assert.equal(stopCalls, 1);
  releaseStop(true);
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
});