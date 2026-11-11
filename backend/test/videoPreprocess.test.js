import assert from 'node:assert/strict';
import test from 'node:test';
import {
  UPLOAD_PREPROCESS_PROFILE,
  YOUTUBE_GOP_FRAMES,
  YOUTUBE_OUTPUT_FPS,
  buildUploadPreprocessArgs,
  validatePreprocessedVideo,
} from '../videoPreprocess.js';
import {
  claimVideoPreprocessEncoding,
  markVideoPreprocessReady,
  markVideoUploadDeleting,
  removeDeletingVideoUpload,
  updateVideoPreprocessStatus,
} from '../videoAssetCatalog.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('upload preprocessing uses ultrafast H.264/AAC with a fixed 120-frame GOP', () => {
  const args = buildUploadPreprocessArgs('/work/input.mov', '/work/output.mp4');
  const sequence = (flag) => args[args.indexOf(flag) + 1];

  assert.equal(sequence('-c:v'), 'libx264');
  assert.equal(sequence('-preset'), 'ultrafast');
  assert.equal(sequence('-r'), String(YOUTUBE_OUTPUT_FPS));
  assert.equal(sequence('-g'), String(YOUTUBE_GOP_FRAMES));
  assert.equal(sequence('-keyint_min'), String(YOUTUBE_GOP_FRAMES));
  assert.equal(sequence('-sc_threshold'), '0');
  assert.equal(sequence('-c:a'), 'aac');
  assert.equal(sequence('-ar'), '44100');
  assert.equal(sequence('-ac'), '2');
  assert.equal(args.at(-1), '/work/output.mp4');
});

test('only the persisted YouTube stream-copy profile is accepted as ready', () => {
  assert.equal(UPLOAD_PREPROCESS_PROFILE, 'youtube-stream-copy-v1');
  assert.equal(validatePreprocessedVideo({
    codecName: 'h264',
    pixFmt: 'yuv420p',
    rFrameRate: '60/1',
    keyframeIntervalSeconds: 2,
    audioCodec: 'aac',
    audioSampleRate: 44100,
    audioChannels: 2,
  }), null);
  assert.equal(validatePreprocessedVideo({
    codecName: 'h264',
    pixFmt: 'yuv420p',
    rFrameRate: '60/1',
    keyframeIntervalSeconds: 4,
    audioCodec: 'aac',
    audioSampleRate: 44100,
    audioChannels: 2,
  }), 'keyframe-interval-not-two-seconds');
});

test('a stale preprocessing job cannot regress a ready asset or claim a second encode', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'streempuls-video-preprocess-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const sourceKey = 'media/owner/source.mp4';
  const readyAsset = {
    key: sourceKey,
    source_object_key: sourceKey,
    normalized: true,
    normalization_status: 'ready',
    normalized_object_key: 'processed/owner.mp4',
    preprocess_profile: UPLOAD_PREPROCESS_PROFILE,
  };
  await fs.writeFile(path.join(dataDir, 'uploaded_assets.json'), JSON.stringify([readyAsset]));

  const processing = await updateVideoPreprocessStatus(dataDir, sourceKey, {
    normalized: false,
    normalization_status: 'processing',
  });
  assert.equal(processing.normalization_status, 'ready');
  assert.equal(processing.normalized, true);

  const failed = await updateVideoPreprocessStatus(dataDir, sourceKey, {
    normalized: false,
    normalization_status: 'failed',
  });
  assert.equal(failed.normalization_status, 'ready');
  assert.equal(failed.normalized, true);

  const claim = await claimVideoPreprocessEncoding(dataDir, sourceKey);
  assert.equal(claim.claimed, false);
  assert.equal(claim.reason, 'ready');
});

test('only one catalog-locked preprocessing claim may start FFmpeg', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'streempuls-video-preprocess-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const sourceKey = 'media/owner/source.mp4';
  await fs.writeFile(path.join(dataDir, 'uploaded_assets.json'), JSON.stringify([{
    key: sourceKey,
    source_object_key: sourceKey,
    normalized: false,
    normalization_status: 'queued',
  }]));

  const [first, second] = await Promise.all([
    claimVideoPreprocessEncoding(dataDir, sourceKey),
    claimVideoPreprocessEncoding(dataDir, sourceKey),
  ]);
  assert.equal([first, second].filter((claim) => claim.claimed).length, 1);
  assert.ok([first, second].some((claim) => claim.reason === 'already-started'));
});

test('a normalized asset atomically routes saved streams to the processed object', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'streempuls-video-preprocess-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const sourceKey = 'media/owner/source.mp4';
  const sourceUrl = 'https://media.example.test/media/owner/source.mp4';
  const processedKey = 'processed/source.mp4';
  const processedUrl = 'https://media.example.test/processed/source.mp4';
  await fs.writeFile(path.join(dataDir, 'uploaded_assets.json'), JSON.stringify([{
    key: sourceKey,
    source_object_key: sourceKey,
    source_url: sourceUrl,
    url: sourceUrl,
    ownerUserId: 'owner',
    status: 'confirmed',
    normalized: false,
    normalization_status: 'processing',
  }]));
  await fs.writeFile(path.join(dataDir, 'streams.json'), JSON.stringify([{
    id: 'saved-before-ready',
    video_url: sourceUrl,
    normalized: false,
    normalization_status: 'queued',
  }]));

  const asset = await markVideoPreprocessReady(dataDir, sourceKey, {
    processedKey,
    processedUrl,
    metadata: { width: 1920, height: 1080 },
  });
  assert.equal(asset.url, processedUrl);
  assert.equal(asset.preprocess_profile, UPLOAD_PREPROCESS_PROFILE);
  const [stream] = JSON.parse(await fs.readFile(path.join(dataDir, 'streams.json'), 'utf8'));
  assert.equal(stream.video_url, processedUrl);
  assert.equal(stream.normalized_object_key, processedKey);
  assert.equal(stream.normalization_status, 'ready');
});

test('deleting an upload prevents a running processor from claiming or publishing it', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'streempuls-video-preprocess-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const sourceKey = 'media/owner/delete-me.mp4';
  await fs.writeFile(path.join(dataDir, 'uploaded_assets.json'), JSON.stringify([{
    key: sourceKey,
    source_object_key: sourceKey,
    ownerUserId: 'owner',
    status: 'confirmed',
    normalized: false,
    normalization_status: 'processing',
  }]));

  await markVideoUploadDeleting(dataDir, sourceKey, 'owner');
  const claim = await claimVideoPreprocessEncoding(dataDir, sourceKey);
  assert.equal(claim.claimed, false);
  assert.equal(claim.reason, 'unavailable');
  const ready = await markVideoPreprocessReady(dataDir, sourceKey, {
    processedKey: 'processed/delete-me.mp4',
    processedUrl: 'https://media.example.test/processed/delete-me.mp4',
    metadata: { width: 1920, height: 1080 },
  });
  assert.equal(ready, null);
  assert.equal(await removeDeletingVideoUpload(dataDir, sourceKey, 'owner'), true);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dataDir, 'uploaded_assets.json'), 'utf8')), []);
});
