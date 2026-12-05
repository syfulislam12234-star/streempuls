import { RedisStore } from 'rate-limit-redis';

export function createRedisRateLimitStore(redis, prefix) {
  if (!redis || typeof redis.call !== 'function') return undefined;
  return new RedisStore({
    prefix,
    sendCommand: (command, ...args) => redis.call(command, ...args),
  });
}