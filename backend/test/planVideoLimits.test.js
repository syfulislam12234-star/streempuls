import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildStrictLiveVideoEncodingArgs,
  inspectVideoPlanLimits,
  validateVideoPlanLimits,
} from '../planVideoLimits.js';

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

test('allows any resolution regardless of plan height limit', () => {
  const result = validateVideoPlanLimits(metadata({ width: 2560, height: 1440 }), plan1080);
  assert.equal(result.allowed, true);
  assert.equal(result.error, null);
});

test('allows any 16:9 long side regardless of plan bound', () => {
  const result = validateVideoPlanLimits(metadata({ width: 2048, height: 1080 }), plan1080);
  assert.equal(result.allowed, true);
  assert.equal(result.error, null);
});

test('allows total bitrate above any plan bitrate limit', () => {
  const result = validateVideoPlanLimits(metadata({ containerBitrate: 6_610_000 }), plan1080);
  assert.equal(result.allowed, true);
  assert.equal(result.error, null);
});

test('allows any total bitrate regardless of plan tolerance', () => {
  const result = validateVideoPlanLimits(metadata({ containerBitrate: 6_600_000 }), plan1080);
  assert.equal(result.allowed, true);
  assert.equal(result.error, null);
});

test('falls back to the combined video and audio stream bitrates', () => {
  const result = validateVideoPlanLimits(metadata({
    videoBitrate: 5_400_000,
    audioBitrate: 200_000,
  }), { maxHeight: 1080, maxBitrateKbps: 5000 });
  assert.equal(result.totalBitrate, 5_600_000);
  assert.equal(result.allowed, true);
  assert.equal(result.error, null);
});

test('allows portrait 1080x1920 on a 1080p plan', () => {
  const result = validateVideoPlanLimits(metadata({ width: 1080, height: 1920 }), plan1080);
  assert.equal(result.allowed, true);
});

test('marks Free-plan sources above the 720p output bound for downscaling', () => {
  const limits = { maxHeight: 720, maxBitrateKbps: 4000 };
  const freeBitrate = { containerBitrate: 4_000_000 };
  assert.equal(validateVideoPlanLimits(metadata({ width: 1280, height: 720, ...freeBitrate }), limits).requiresResolutionDownscale, false);
  assert.equal(validateVideoPlanLimits(metadata({ width: 1281, height: 720, ...freeBitrate }), limits).requiresResolutionDownscale, true);
  assert.equal(validateVideoPlanLimits(metadata({ width: 1280, height: 721, ...freeBitrate }), limits).requiresResolutionDownscale, true);
  assert.equal(validateVideoPlanLimits(metadata({ width: 1920, height: 1080, ...freeBitrate }), limits).requiresResolutionDownscale, true);
});

test('builds an H.264 profile capped between 5 and 6 Mbps for every live stream', () => {
  const freeArgs = buildStrictLiveVideoEncodingArgs({ subscriptionTier: 'free' });
  const basicArgs = buildStrictLiveVideoEncodingArgs({ subscriptionTier: 'basic' });
  const valueAfter = (args, flag) => args[args.indexOf(flag) + 1];

  assert.equal(valueAfter(freeArgs, '-c:v'), 'libx264');
  assert.equal(valueAfter(freeArgs, '-b:v'), '5500k');
  assert.equal(valueAfter(freeArgs, '-minrate'), '5000k');
  assert.equal(valueAfter(freeArgs, '-maxrate'), '6000k');
  assert.equal(valueAfter(freeArgs, '-bufsize'), '6000k');
  assert.equal(freeArgs.includes('copy'), false);
  assert.match(valueAfter(freeArgs, '-vf'), /min\(1280,iw\).*min\(720,ih\)/);
  assert.equal(basicArgs.includes('-vf'), false);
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
  assert.equal(result.error, null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /allowing stream start/i);
});

test('allows 1080p high-bitrate video on any plan', () => {
  const result = validateVideoPlanLimits(metadata({ width: 1080, height: 1920, videoBitrate: 8_400_000 }), {
    maxHeight: 720,
    maxBitrateKbps: 4000,
  });
  assert.equal(result.allowed, true);
  assert.equal(result.error, null);
});
