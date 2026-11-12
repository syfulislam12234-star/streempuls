import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function readProjectFile(relativePath) {
  return fs.readFileSync(path.join(projectRoot, relativePath), 'utf8');
}

function assertCopied(dockerfile, files) {
  for (const file of files) {
    assert.match(dockerfile, new RegExp(`(?:^|\\s)${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|$)`), `${file} must be copied into the image`);
  }
}

test('every tracked Docker deployment image receives the helpers it imports', () => {
  const rootApi = readProjectFile('Dockerfile.api');
  const rootWorker = readProjectFile('Dockerfile.worker');
  const backendApi = readProjectFile('backend/Dockerfile.api');
  const backendWorker = readProjectFile('backend/Dockerfile.worker');
  const rootCompose = readProjectFile('docker-compose.yml');
  const backendCompose = readProjectFile('backend/docker-compose.yml');
  const rootDockerIgnore = readProjectFile('.dockerignore');
  const backendDockerIgnore = readProjectFile('backend/.dockerignore');

  assert.match(rootApi, /COPY backend\/ \.\/backend\//, 'root API image copies the complete backend tree');
  const workerSource = readProjectFile('backend/worker.js');
  assert.match(
    workerSource,
    /ffmpegArgs\.push\('-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-ar', '44100'\)/,
    'the isolated worker must copy video and encode audio as RTMP-compatible AAC',
  );
  assert.doesNotMatch(
    workerSource,
    /ffmpegArgs\.push\('-c:v', 'copy', '-c:a', 'copy'\)/,
    'the isolated worker must not pass through an incompatible source audio codec',
  );
  assertCopied(rootWorker, [
    'backend/videoPreprocessor.js',
    'backend/videoPreprocess.js',
    'backend/videoAssetCatalog.js',
    'backend/r2ObjectUrl.js',
    'backend/streamDestinations.js',
    'backend/redisLease.js',
    'backend/streamLeaseRunner.js',
    'backend/streamDiagnostics.js',
    'backend/streamOwnership.js',
    'backend/localVideoSource.js',
    'backend/videoCache.js',
    'backend/ffmpegProgress.js',
    'backend/planVideoLimits.js',
    'backend/workerShutdown.js',
    'backend/ffmpegLifecycle.js',
    'backend/cacheFallback.js',
  ]);
  assert.match(rootWorker, /COPY uploads\/sample_lofi_broadcast_1080p60\.mp4 \.\/uploads\/sample_lofi_broadcast_1080p60\.mp4/);
  assertCopied(backendApi, [
    'streamDestinations.js',
    'streamAccess.js',
    'streamPersistence.js',
    'streamStart.js',
    'redisLease.js',
    'couponRoute.js',
    'couponValidation.js',
    'couponRateLimit.js',
    'manualPaymentPricing.js',
    'paymentScreenshotStorage.js',
    'videoPreprocess.js',
    'videoAssetCatalog.js',
  ]);
  assertCopied(backendWorker, [
    'videoPreprocessor.js',
    'videoPreprocess.js',
    'videoAssetCatalog.js',
    'r2ObjectUrl.js',
    'streamDestinations.js',
    'redisLease.js',
    'streamLeaseRunner.js',
    'streamDiagnostics.js',
    'streamOwnership.js',
    'localVideoSource.js',
    'videoCache.js',
    'ffmpegProgress.js',
    'planVideoLimits.js',
    'workerShutdown.js',
    'ffmpegLifecycle.js',
    'cacheFallback.js',
  ]);
  assert.match(rootCompose, /UPLOADS_DIR=\/app\/uploads/);
  assert.match(backendCompose, /UPLOADS_DIR=\/app\/uploads/);
  assert.match(rootCompose, /stream-worker-node:[\s\S]*?no_cache:\s*true/);
  assert.match(backendCompose, /stream-worker-node:[\s\S]*?no_cache:\s*true/);
  assert.match(rootCompose, /stream-worker-node:[\s\S]*?pull_policy:\s*build/);
  assert.match(backendCompose, /stream-worker-node:[\s\S]*?pull_policy:\s*build/);
  assert.match(rootCompose, /video-cache:\/app\/video-cache/);
  assert.match(backendCompose, /video-cache:\/app\/video-cache/);
  assert.match(rootCompose, /VIDEO_CACHE_DOWNLOAD_CONCURRENCY=2/);
  assert.match(backendCompose, /VIDEO_CACHE_DOWNLOAD_CONCURRENCY=2/);
  assert.match(rootCompose, /video-preprocessor:/);
  assert.match(backendCompose, /video-preprocessor:/);
  assert.match(rootCompose, /VIDEO_PREPROCESS_CONCURRENCY=5/);
  assert.match(backendCompose, /VIDEO_PREPROCESS_CONCURRENCY=5/);
  assert.match(rootCompose, /stop_grace_period:\s*30s/);
  assert.match(backendCompose, /stop_grace_period:\s*30s/);
  assert.match(backendCompose, /\.\.\/uploads\/sample_lofi_broadcast_1080p60\.mp4:\/app\/uploads\/sample_lofi_broadcast_1080p60\.mp4:ro/);
  assert.match(rootDockerIgnore, /^\*\*\/\.env$/m);
  assert.match(rootDockerIgnore, /^\*\*\/\.env\.\*$/m);
  assert.match(backendDockerIgnore, /^\*\*\/\.env$/m);
  assert.match(backendDockerIgnore, /^\*\*\/\.env\.\*$/m);
});
