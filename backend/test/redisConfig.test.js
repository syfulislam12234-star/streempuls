import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const configModule = path.join(backendDir, 'queue.js');

function loadRedisConfig(overrides = {}) {
  const env = { ...process.env };
  for (const name of ['REDIS_URL', 'REDIS_HOST', 'REDIS_PORT', 'REDIS_USERNAME', 'REDIS_PASSWORD', 'REDIS_DB']) {
    delete env[name];
  }
  Object.assign(env, overrides);
  const script = `import { redisConfig, QUEUE_NAME, VIDEO_PREPROCESS_QUEUE_NAME } from ${JSON.stringify(pathToFileURL(configModule).href)};\n`
    + `console.log(JSON.stringify({ host: redisConfig.host, port: redisConfig.port, username: redisConfig.username, password: redisConfig.password, db: redisConfig.db, tls: Boolean(redisConfig.tls), queue: QUEUE_NAME, preprocessQueue: VIDEO_PREPROCESS_QUEUE_NAME }));\n`
    + 'process.exit(0);\n';
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: backendDir,
    env,
    encoding: 'utf8',
    timeout: 5000,
  });
  return result;
}

test('REDIS_URL takes precedence and reads credentials, database, and TLS', () => {
  const result = loadRedisConfig({
    NODE_ENV: 'production',
    REDIS_URL: 'rediss://url-user:url-pass@cache.example:6380/4',
    REDIS_HOST: 'ignored.example',
    REDIS_PASSWORD: 'ignored-pass',
  });

  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.deepEqual(config, {
    host: 'cache.example', port: 6380, username: 'url-user', password: 'url-pass',
    db: 4, tls: true, queue: 'streaming-queue', preprocessQueue: 'video-preprocess-queue',
  });
});

test('individual Redis variables remain supported in production', () => {
  const result = loadRedisConfig({
    NODE_ENV: 'production', REDIS_HOST: 'redis.internal', REDIS_PORT: '6381',
    REDIS_USERNAME: 'service-user', REDIS_PASSWORD: 'service-pass', REDIS_DB: '2',
  });

  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.deepEqual(config, {
    host: 'redis.internal', port: 6381, username: 'service-user', password: 'service-pass',
    db: 2, tls: false, queue: 'streaming-queue', preprocessQueue: 'video-preprocess-queue',
  });
});

test('missing Redis configuration uses localhost without startup failure', () => {
  const result = loadRedisConfig({ NODE_ENV: 'production' });

  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 6379);
  assert.equal(config.queue, 'streaming-queue');
  assert.equal(config.preprocessQueue, 'video-preprocess-queue');
});