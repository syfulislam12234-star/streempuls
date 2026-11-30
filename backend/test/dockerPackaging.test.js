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
  assert.match(rootApi, /CMD \["node", "backend\/server\.js"\]/, 'root API image starts the backend entrypoint containing the renewal route');
  assert.match(readProjectFile('backend/server.js'), /app\.post\('\/api\/subscription\/renew',\s*requireStreamAuthentication/);
  assert.match(readProjectFile('backend/server.js'), /paymentRequired: true,[\s\S]*?approvalRequired: true/);
  const apiRenewalStart = readProjectFile('backend/server.js').indexOf("app.post('/api/subscription/renew'");
  const apiRenewalEnd = readProjectFile('backend/server.js').indexOf("app.get('/api/subscription/manual-payments/me'", apiRenewalStart);
  assert.doesNotMatch(readProjectFile('backend/server.js').slice(apiRenewalStart, apiRenewalEnd), /\.from\('profiles'\)[\s\S]*?\.update\(/);
  assertCopied(backendApi, [
    'server.js',
    'queue.js',
    'streamDestinations.js',
    'streamAccess.js',
    'streamPersistence.js',
    'streamStart.js',
    'couponValidation.js',
    'paymentScreenshotStorage.js',
    'videoAssetCatalog.js',
  ]);
  const workerSource = readProjectFile('backend/worker.js');
  assert.match(
    workerSource,
    /'-c:v', 'copy',\s*'-c:a', 'copy'/,
    'the isolated worker must copy cached video and audio streams without live re-encoding',
  );
  assert.doesNotMatch(
    workerSource,
    /buildStrictLiveVideoEncodingArgs\(/,
    'the isolated worker must not enable the live H.264 encoding profile',
  );
  assert.match(rootWorker, /COPY backend\/ \.\//, 'root worker image copies the complete backend tree');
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
  assert.match(backendWorker, /COPY \.\/ \.\//, 'backend worker image copies the complete backend source tree');
  assert.match(rootCompose, /UPLOADS_DIR=\/app\/uploads/);
  assert.match(backendCompose, /UPLOADS_DIR=\/app\/uploads/);
  assert.match(rootCompose, /stream-worker-node:[\s\S]*?no_cache:\s*true/);
  assert.match(backendCompose, /stream-worker-node:[\s\S]*?no_cache:\s*true/);
  for (const [composePath, composeSource] of [['docker-compose.yml', rootCompose], ['backend/docker-compose.yml', backendCompose]]) {
    assert.match(composeSource, /^  redis:\r?\n    profiles: \["separate-services"\]/m, `${composePath} keeps Redis opt-in`);
    assert.match(composeSource, /^  stream-worker-node:\r?\n    profiles: \["separate-services"\]/m, `${composePath} keeps workers opt-in`);
    assert.doesNotMatch(composeSource, /^  backend-api:\r?\n    profiles:/m, `${composePath} keeps the API in the default profile`);
    assert.doesNotMatch(composeSource, /backend-api:[\s\S]*?\n    depends_on:\n      redis:/, `${composePath} does not make the API depend on the opt-in Redis service`);
  }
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
