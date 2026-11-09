import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectVideoPlanLimits, validateVideoPlanLimits } from '../planVideoLimits.js';

const plan1080 = { maxHeight: 1080, maxBitrateKbps: 6000 };
const metadata = (overrides = {}) => ({
  width: 1920,
  height: 1080,
  videoBitrate: 5_000_000,
  audioBitrate: 192_000,
  containerBitrate: null,
  hasAudio: true,
  ...overrides,
});

test('rejects video whose short side exceeds the plan height', () => {
  const result = validateVideoPlanLimits(metadata({ width: 2560, height: 1440 }), plan1080);
  assert.equal(result.allowed, false);
  assert.match(result.error, /2560x1440/);
  assert.match(result.error, /1080p and 6 Mbps/);
});

test('rejects video whose long side exceeds the 16:9 plan bound', () => {
  const result = validateVideoPlanLimits(metadata({ width: 2048, height: 1080 }), plan1080);
  assert.equal(result.allowed, false);
});

test('rejects total bitrate above the ten-percent tolerance', () => {
  const result = validateVideoPlanLimits(metadata({ containerBitrate: 6_610_000 }), plan1080);
  assert.equal(result.allowed, false);
  assert.match(result.error, /6\.6 Mbps/);
});

test('allows total bitrate within the ten-percent tolerance', () => {
  const result = validateVideoPlanLimits(metadata({ containerBitrate: 6_600_000 }), plan1080);
  assert.equal(result.allowed, true);
});

test('falls back to the combined video and audio stream bitrates', () => {
  const result = validateVideoPlanLimits(metadata({
    videoBitrate: 5_400_000,
    audioBitrate: 200_000,
  }), { maxHeight: 1080, maxBitrateKbps: 5000 });
  assert.equal(result.totalBitrate, 5_600_000);
  assert.equal(result.allowed, false);
});

test('allows portrait 1080x1920 on a 1080p plan', () => {
  const result = validateVideoPlanLimits(metadata({ width: 1080, height: 1920 }), plan1080);
  assert.equal(result.allowed, true);
});

test('enforces the Free plan 720p boundary and corresponding 16:9 width', () => {
  const limits = { maxHeight: 720, maxBitrateKbps: 4000 };
  const freeBitrate = { containerBitrate: 4_000_000 };
  assert.equal(validateVideoPlanLimits(metadata({ width: 1280, height: 720, ...freeBitrate }), limits).allowed, true);
  assert.equal(validateVideoPlanLimits(metadata({ width: 1281, height: 720, ...freeBitrate }), limits).allowed, false);
  assert.equal(validateVideoPlanLimits(metadata({ width: 1280, height: 721, ...freeBitrate }), limits).allowed, false);
});

test('fails open and warns if dimensions or total bitrate are unknown', () => {
  const result = validateVideoPlanLimits(metadata({
    width: null,
    height: null,
    videoBitrate: null,
    audioBitrate: null,
    containerBitrate: null,
  }), plan1080);
  assert.equal(result.allowed, true);
  assert.equal(result.warnings.length, 2);
});

test('allows start with a warning when the metadata probe fails', async () => {
  const warnings = [];
  const result = await inspectVideoPlanLimits({
    probe: async () => { throw new Error('mock probe failure'); },
    source: 'mock-source',
    ...plan1080,
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.allowed, true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /allowing stream start/i);
});
