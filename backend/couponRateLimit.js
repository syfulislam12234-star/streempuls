import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { createRedisRateLimitStore } from './rateLimitStore.js';

export function createCouponRateLimiter(redis) {
  const store = createRedisRateLimitStore(redis, 'rl:coupon:');
  return rateLimit({
    windowMs: 60 * 1000,
    limit: 10,
    ...(store ? { store } : {}),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.streamUser?.id
      ? `user:${req.streamUser.id}`
      : ipKeyGenerator(req.ip || '127.0.0.1'),
    handler: (_req, res) => res.status(429).json({
      success: false,
      error: 'Too many coupon attempts. Please try again in a minute.',
    }),
  });
}
