/**
 * BullMQ Queue & Redis Connection Manager
 * High-performance Redis connection using ioredis optimized for BullMQ stream dispatching.
 */
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import dotenv from 'dotenv';

dotenv.config();

// Redis connection options optimized for BullMQ requirements. REDIS_URL takes
// precedence for hosted Redis; individual REDIS_* variables remain supported.
const redisUrl = process.env.REDIS_URL?.trim();
const redisUrlConfig = redisUrl ? (() => {
  const url = new URL(redisUrl);
  if (!['redis:', 'rediss:'].includes(url.protocol)) {
    throw new Error('REDIS_URL must use the redis:// or rediss:// protocol.');
  }
  return {
    host: url.hostname,
    port: Number(url.port) || (url.protocol === 'rediss:' ? 6380 : 6379),
    username: url.username ? decodeURIComponent(url.username) : undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
    db: url.pathname.length > 1 ? Number.parseInt(url.pathname.slice(1), 10) : 0,
    ...(url.protocol === 'rediss:' ? { tls: {} } : {}),
  };
})() : {};

export const redisConfig = {
  host: redisUrlConfig.host || process.env.REDIS_HOST || '127.0.0.1',
  port: redisUrlConfig.port || Number.parseInt(process.env.REDIS_PORT || '6379', 10),
  username: redisUrlConfig.username || process.env.REDIS_USERNAME || undefined,
  password: redisUrlConfig.password || process.env.REDIS_PASSWORD || undefined,
  db: Number.isInteger(redisUrlConfig.db) ? redisUrlConfig.db : Number.parseInt(process.env.REDIS_DB || '0', 10),
  ...(redisUrlConfig.tls ? { tls: redisUrlConfig.tls } : {}),
  maxRetriesPerRequest: null, // REQUIRED by BullMQ to prevent request timeout errors
  enableReadyCheck: false,
  retryStrategy(times) {
    const delay = Math.min(times * 200, 3000);
    console.warn(`[Redis] Connection reconnect attempt #${times} in ${delay}ms...`);
    return delay;
  },
};

// Primary Redis instance for general operations & Pub/Sub
export const redisClient = new Redis(redisConfig);

redisClient.on('connect', () => {
  console.log('[Redis] Connected successfully to Redis cluster');
});

redisClient.on('error', (err) => {
  console.error('[Redis Client Error]', err.message);
});

// BullMQ Queue for 24/7 stream lifecycle management
export const QUEUE_NAME = process.env.QUEUE_NAME || 'streaming-queue';
// Preprocessing is intentionally isolated from the long-lived live-stream
// queue. A video has one deterministic job, while a stream can run forever.
export const VIDEO_PREPROCESS_QUEUE_NAME = process.env.VIDEO_PREPROCESS_QUEUE_NAME || 'video-preprocess-queue';

export const streamQueue = new Queue(QUEUE_NAME, {
  connection: redisConfig,
  defaultJobOptions: {
    attempts: 5,
    backoff: {
      type: 'exponential',
      delay: 3000,
    },
    removeOnComplete: {
      count: 100,
    },
    removeOnFail: {
      count: 100,
    },
  },
});

export const videoPreprocessQueue = new Queue(VIDEO_PREPROCESS_QUEUE_NAME, {
  connection: redisConfig,
  defaultJobOptions: {
    // A source is encoded at most once. A failed pass requires a fresh
    // upload, while a post-upload catalog recovery skips FFmpeg by detecting
    // the deterministic processed object.
    attempts: 1,
    removeOnComplete: { count: 100, age: 24 * 3600 },
    removeOnFail: { count: 200, age: 7 * 24 * 3600 },
  },
});

console.log(`[BullMQ] Initialized Queue: "${QUEUE_NAME}"`);
console.log(`[BullMQ] Initialized Queue: "${VIDEO_PREPROCESS_QUEUE_NAME}"`);
