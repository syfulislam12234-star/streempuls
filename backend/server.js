import express from 'express';
import { createServer } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { createPasswordResetService, createResetMailer } from './passwordReset.js';
import { getR2Configuration } from './r2Config.js';
import { validateStreamConfiguration } from './streamDestinations.js';
import {
  ensureStreamRecord,
  getRunningStreamSynchronizationState,
  StreamPersistenceError,
} from './streamPersistence.js';
import { createStreamAuthMiddleware, getAccessibleStreams, getAuthorizedStream, isStreamAdmin, getStoredUserByEmail, createStoredUser, saveUser, verifyStoredPassword } from './streamAccess.js';
import { DATA_STORE } from './dataStore.js';
import { createUploadedAssetStore } from './uploadedAssetStore.js';
import { enqueueStreamStart } from './streamStart.js';
import { getSupabaseStreamChannelUsage, StreamChannelLimitError, RUNNING_STREAM_STATUSES } from './streamChannelLimit.js';
import { redisClient, streamQueue, videoPreprocessQueue } from './queue.js';
import { supabase, SUPABASE_ADMIN_CONFIGURED } from './supabase.js';
import { getCatalogSync, getDiscountedPrice, getPlanStorageLimitGb, getTierConfig, isPlanCatalogReady, startPlanCatalogRefresh } from './planCatalog.js';
import { createFreeQuotaStartAuthorizer, createFreeQuotaUsageLoader } from './freeQuotaEnforcer.js';
import { getRollingFreeUsageSeconds } from './freeStreamQuota.js';
import { isFreeTierProfile } from './freeStreamRecovery.js';
import { discardFreeStreamStartJobs } from './freeStreamRecovery.js';
import { markStreamManuallyStopped } from './freeStreamStopIntent.js';
import { hasUploadStreamReference } from './uploadStreamReferences.js';
import { getActivePaidPlanLock, isPaidPlanTier, isSubscriptionExpired } from './subscriptionPlanLock.js';
import { validateCouponForPurchase } from './couponValidation.js';
import { createCouponRateLimiter } from './couponRateLimit.js';
import { createRedisRateLimitStore } from './rateLimitStore.js';
import { isRedisReady } from './redisReadiness.js';
import { selectStaleStreamsForReset } from './startupStreamReset.js';
import { shouldPersistStatusEvent } from './statusBridgeWrite.js';
import { getManualPaymentPricingColumns, resolveManualPaymentPricing } from './manualPaymentPricing.js';
import { registerCouponValidationRoute } from './couponRoute.js';
import { isPaymentScreenshotPublicUrl, uploadPaymentScreenshot } from './paymentScreenshotStorage.js';
import { DIRECT_STREAM_COPY_PROFILE, getVideoPreprocessJobId, UPLOAD_PREPROCESS_PROFILE } from './videoPreprocess.js';
import {
  confirmVideoUpload,
  markVideoUploadDeleting,
  removeDeletingVideoUpload,
  restoreVideoUploadDeleting,
} from './videoAssetCatalog.js';

const PREPROCESS_QUEUE_ENQUEUE_TIMEOUT_MS = Math.max(
  250,
  Number.parseInt(process.env.VIDEO_PREPROCESS_ENQUEUE_TIMEOUT_MS || '3000', 10) || 3000,
);
const MAX_PREPROCESS_SOURCE_BYTES = Math.max(
  1,
  Number.parseInt(process.env.VIDEO_PREPROCESS_MAX_FILE_BYTES || '5000000000', 10) || 5_000_000_000,
);
// This file is packaged with every API and live-worker image and is verified
// as part of the deployment fixture. User uploads temporarily use direct
// stream-copy readiness while upload-time preprocessing is disabled.
const TRUSTED_PACKAGED_STREAM_SOURCES = new Set([
  '/uploads/sample_lofi_broadcast_1080p60.mp4',
]);

const app = express();
const PORT = Number(process.env.PORT) || 4000;
app.set('trust proxy', Number.parseInt(process.env.TRUST_PROXY_HOPS || '1', 10));
startPlanCatalogRefresh();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.resolve(__dirname, '../data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const STREAMS_FILE = path.join(DATA_DIR, 'streams.json');
const UPLOADED_ASSETS_FILE = path.join(DATA_DIR, 'uploaded_assets.json');
const uploadedAssetStore = createUploadedAssetStore({ database: supabase, dataDir: DATA_DIR, filePath: UPLOADED_ASSETS_FILE });
function createResetMailerIfConfigured() {
  if (!['SES_SMTP_HOST', 'SES_SMTP_PORT', 'SES_SMTP_USER', 'SES_SMTP_PASS', 'SES_FROM_EMAIL'].every((name) => process.env[name]?.trim())) return null;
  try {
    return createResetMailer();
  } catch (error) {
    console.error('[Password Reset] Invalid SES SMTP configuration:', error?.message || error);
    return null;
  }
}
const passwordResetService = createPasswordResetService({
  database: supabase,
  mailer: createResetMailerIfConfigured(),
  fromEmail: process.env.SES_FROM_EMAIL,
});
console.info(`[Upload Storage] DATA_STORE=${DATA_STORE}; asset catalog=${DATA_STORE === 'supabase' ? 'Supabase uploaded_assets' : UPLOADED_ASSETS_FILE}`);
const DIST_DIR = path.resolve(__dirname, '../dist');
const UPLOADS_DIR = process.env.UPLOADS_DIR || path.resolve(__dirname, '../uploads');
const PAYMENT_SETTINGS_FILE = path.join(DATA_DIR, 'payment_settings.json');
const SITE_CONTENT_FILE = path.join(DATA_DIR, 'site_content.json');
const NOTIFICATIONS_FILE = path.join(DATA_DIR, 'notifications.json');
const configuredOrigins = [
  process.env.CORS_ORIGINS,
  process.env.R2_CORS_ALLOWED_ORIGINS,
]
  .filter(Boolean)
  .join(',');
const allowedOrigins = (configuredOrigins || 'https://streempuls.mooo.com,https://www.streempuls.mooo.com,http://localhost:5173,http://127.0.0.1:5173')
  .split(',')
  .map((origin) => origin.trim())
  .flatMap((origin) => {
    if (!origin || origin === '*') return origin ? [origin] : [];
    try {
      const parsed = new URL(origin);
      return ['http:', 'https:'].includes(parsed.protocol) ? [parsed.origin] : [];
    } catch {
      return [];
    }
  });

app.use(cors({
  origin: (origin, callback) => callback(null, !origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin)),
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Accept', 'X-User-Id', 'X-Admin-Api-Key'],
  optionsSuccessStatus: 204,
}));
app.use(express.json());
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
app.use('/uploads', express.static(UPLOADS_DIR));

async function recordManualStop(streamId) {
  try {
    await markStreamManuallyStopped(redisClient, streamId);
  } catch (error) {
    console.error(`[Manual Stop] Could not persist stop intent for ${streamId}:`, error?.message || error);
  }
  try {
    await discardFreeStreamStartJobs(streamQueue, streamId);
  } catch (error) {
    console.error(`[Manual Stop] Could not discard queued starts for ${streamId}:`, error?.message || error);
  }
}

const screenshotUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
});
const videoStoreScreenshotUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
});

function readJsonFile(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonFile(filePath, value) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
}

const defaultPaymentSettings = {
  bkash_personal: '01712-345678',
  bkash_merchant: '01987-654321',
  nagad_personal: '01812-345678',
  nagad_merchant: '01612-345678',
  rocket_personal: '01712-345678',
  rocket_merchant: '01987-654321',
  whatsapp_number: '',
};

function readPaymentSettings() {
  return { ...defaultPaymentSettings, ...readJsonFile(PAYMENT_SETTINGS_FILE, {}) };
}

async function fetchPaymentGatewaySettings() {
  if (!SUPABASE_ADMIN_CONFIGURED) return { ...defaultPaymentSettings };
  const { data, error } = await supabase
    .from('payment_gateway_settings')
    .select('bkash_personal,bkash_merchant,nagad_personal,nagad_merchant,rocket_personal,rocket_merchant,whatsapp_number')
    .eq('key', 'primary')
    .maybeSingle();
  if (error) throw error;
  return { ...defaultPaymentSettings, ...(data || {}) };
}

async function fetchActivePlatformSettings() {
  if (!SUPABASE_ADMIN_CONFIGURED) {
    throw new Error('Platform settings database is unavailable.');
  }

  const { data, error } = await supabase
    .from('platform_settings')
    .select('youtube_url,facebook_url,telegram_url,whatsapp_number,terms_notice,aup_notice,privacy_notice,tutorials_content,is_active,updated_at')
    .eq('key', 'primary')
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;

  return {
    youtube_url: typeof data.youtube_url === 'string' ? data.youtube_url.trim() : '',
    facebook_url: typeof data.facebook_url === 'string' ? data.facebook_url.trim() : '',
    telegram_url: typeof data.telegram_url === 'string' ? data.telegram_url.trim() : '',
    whatsapp_number: typeof data.whatsapp_number === 'string' ? data.whatsapp_number.trim() : '',
    // Legal notices are readable independently of whether social/contact links
    // are active, matching the frontend's legal-notice contract.
    terms_notice: typeof data.terms_notice === 'string' ? data.terms_notice : undefined,
    aup_notice: typeof data.aup_notice === 'string' ? data.aup_notice : undefined,
    privacy_notice: typeof data.privacy_notice === 'string' ? data.privacy_notice : undefined,
    tutorials_content: typeof data.tutorials_content === 'string' ? data.tutorials_content : undefined,
    is_active: data.is_active === true,
    updated_at: data.updated_at,
  };
}

// The checkout's receiver numbers come exclusively from this table. Keep this
// separate from the legacy payment_gateway_settings record used for support
// settings such as the WhatsApp number.
async function fetchActivePaymentGatewayConfigs() {
  if (!SUPABASE_ADMIN_CONFIGURED) {
    throw new Error('Payment gateway configuration database is unavailable.');
  }

  const { data, error } = await supabase
    .from('payment_gateway_configs')
    .select('id,provider,account_type,phone_number,is_active,updated_at')
    .eq('is_active', true)
    .order('provider', { ascending: true })
    .order('account_type', { ascending: true });
  if (error) throw error;

  return (data || []).flatMap((row) => {
    const provider = String(row.provider || '').trim().toLowerCase();
    const accountType = String(row.account_type || '').trim().toLowerCase();
    const phoneNumber = typeof row.phone_number === 'string' ? row.phone_number.trim() : '';
    const isValidProvider = provider === 'bkash' || provider === 'nagad' || provider === 'rocket';
    const isValidAccountType = accountType === 'personal' || accountType === 'merchant';

    if (!isValidProvider || !isValidAccountType || !phoneNumber) return [];

    return [{
      id: row.id,
      provider,
      account_type: accountType,
      phone_number: phoneNumber,
      is_active: true,
      updated_at: row.updated_at,
    }];
  });
}

function readSiteContent() {
  return readJsonFile(SITE_CONTENT_FILE, {
    id: 'site_content',
    terms_of_service: 'StreamPulse Terms of Service',
    acceptable_use_policy: 'StreamPulse Acceptable Use Policy',
    privacy_policy: 'StreamPulse Privacy Policy',
    support_whatsapp: '',
    tier_limits: {
      free: { maxStreams: 1, maxHours: 10, maxChannels: 1, watermark: true },
      pro: { maxStreams: 2, maxHours: 720, maxChannels: 2, watermark: false },
      business: { maxStreams: 4, maxHours: -1, maxChannels: 4, watermark: false },
    },
    version: '2.4',
    last_updated: new Date().toISOString(),
  });
}

const apiServer = createServer(app);
let r2ClientPromise;

function logR2PresignError(error, req) {
  const metadata = error?.$metadata || {};
  const credentials = [
    process.env.CLOUDFLARE_R2_ACCESS_KEY_ID,
    process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY,
    process.env.AWS_ACCESS_KEY_ID,
    process.env.AWS_SECRET_ACCESS_KEY,
  ].filter((value) => typeof value === 'string' && value.length > 0);
  const redactCredentials = (value) => credentials.reduce(
    (safeValue, credential) => safeValue.replaceAll(credential, '[REDACTED]'),
    String(value || ''),
  );
  console.error('[Cloudflare R2 Presign Error]', {
    method: req.method,
    path: req.originalUrl,
    name: error?.name,
    message: redactCredentials(error?.message),
    code: error?.code || error?.Code,
    httpStatusCode: metadata.httpStatusCode,
    requestId: metadata.requestId || metadata.extendedRequestId,
    stack: redactCredentials(error?.stack),
  });
}

async function getR2Client() {
  if (!r2ClientPromise) {
    r2ClientPromise = (async () => {
      const { S3Client } = await import('@aws-sdk/client-s3');
      const { accessKeyId, secretAccessKey, endpoint } = getR2Configuration();
      return new S3Client({
        region: 'auto',
        endpoint,
        forcePathStyle: true,
        credentials: { accessKeyId, secretAccessKey },
      });
    })().catch((error) => {
      r2ClientPromise = null;
      throw error;
    });
  }
  return r2ClientPromise;
}

function getR2CorsOrigins() {
  return (process.env.R2_CORS_ALLOWED_ORIGINS || process.env.CORS_ORIGINS || 'https://streempuls.mooo.com,https://www.streempuls.mooo.com,http://localhost:5173,http://127.0.0.1:5173')
    .split(',')
    .map((origin) => origin.trim())
    .flatMap((origin) => {
      if (!origin || origin === '*') return [];
      try {
        const parsed = new URL(origin);
        return ['http:', 'https:'].includes(parsed.protocol) ? [parsed.origin] : [];
      } catch {
        return [];
      }
    });
}

function getAllowedR2RequestOrigin(req) {
  const requestOrigin = req.get('origin');
  if (!requestOrigin) return null;
  try {
    const normalizedOrigin = new URL(requestOrigin).origin;
    return getR2CorsOrigins().includes(normalizedOrigin) ? normalizedOrigin : null;
  } catch {
    return null;
  }
}

async function findOwnedMultipartUpload(userId, key, uploadId) {
  const asset = await uploadedAssetStore.get(key, userId);
  return asset?.multipartUploadId === uploadId && asset.status === 'pending' ? asset : null;
}

function readUsers() {
  if (DATA_STORE === 'supabase') throw new Error('users.json is unavailable when DATA_STORE=supabase.');
  const users = readJsonFile(USERS_FILE, []);
  return Array.isArray(users) ? users : [];
}

function writeUsers(users) {
  if (DATA_STORE === 'supabase') throw new Error('users.json is unavailable when DATA_STORE=supabase.');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), 'utf8');
}

function readStreams() {
  const streams = readJsonFile(STREAMS_FILE, []);
  return Array.isArray(streams) ? streams : [];
}

function writeStreams(streams) {
  writeJsonFile(STREAMS_FILE, streams);
}

const STREAM_STOP_REQUIRED_STATUSES = new Set(['queued', 'starting', 'active', 'live', 'reconnecting', 'stopping']);

function streamStopRequiredResponse(res, status, lastHeartbeat = null) {
  return res.status(409).json({
    success: false,
    code: 'STREAM_STOP_REQUIRED',
    requiresStop: true,
    streamStatus: status,
    ...(lastHeartbeat ? { lastHeartbeat } : {}),
    error: 'This stream is still running. Stop it and wait until its status is Ready before synchronizing or changing its configuration.',
  });
}

function firstNonEmptyString(...values) {
  const value = values.find((item) => typeof item === 'string' && item.trim());
  return typeof value === 'string' ? value.trim() : '';
}

function titleFromVideoUrl(videoUrl) {
  const sourceName = String(videoUrl || '')
    .split(/[?#]/, 1)[0]
    .split('/')
    .pop();
  if (!sourceName) return 'Live Stream';
  try {
    return decodeURIComponent(sourceName)
      .replace(/\.[a-z\d]{2,5}$/i, '')
      .replace(/[_-]+/g, ' ')
      .trim() || 'Live Stream';
  } catch {
    return sourceName
      .replace(/\.[a-z\d]{2,5}$/i, '')
      .replace(/[_-]+/g, ' ')
      .trim() || 'Live Stream';
  }
}

function normalizeStreamPayload(payload = {}) {
  const request = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  return {
    title: firstNonEmptyString(request.title, request.streamTitle, request.stream_title),
    description: request.description,
    // Accept both API naming styles. An empty camelCase value must not hide a
    // populated snake_case field from an older client (or vice versa).
    video_url: firstNonEmptyString(request.videoUrl, request.video_url),
    thumbnail_url: request.thumbnailUrl ?? request.thumbnail_url ?? null,
    // A browser can retain an empty camelCase field while an older client or
    // saved draft supplies the populated snake_case equivalent. Do not let
    // that empty value turn a valid YouTube destination into a 400 response.
    stream_key: firstNonEmptyString(request.streamKey, request.stream_key),
    rtmp_server_url: firstNonEmptyString(request.rtmpServerUrl, request.rtmp_server_url)
      || 'rtmp://a.rtmp.youtube.com/live2',
    destinations: Array.isArray(request.destinations) ? request.destinations : [],
    orientation: request.orientation === 'vertical' ? 'vertical' : 'horizontal',
    category: request.category || 'Entertainment',
    audience: request.audience === 'made_for_kids' ? 'made_for_kids' : 'not_for_kids',
    visibility: ['public', 'unlisted', 'private', 'scheduled'].includes(request.visibility) ? request.visibility : 'public',
    scheduled_for: request.scheduledFor ?? request.scheduled_for ?? null,
    direct_copy_mode: request.directCopyMode ?? request.direct_copy_mode ?? true,
    is_looping: request.isLooping ?? request.is_looping ?? true,
  };
}

function normalizeSubscriptionTier(tier) {
  const normalized = typeof tier === 'string' ? tier.trim().toLowerCase() : '';
  return ['free', 'starter', 'weekly', 'basic', 'pro', 'business'].includes(normalized) ? normalized : 'free';
}

function getProfileTier(profile) {
  const paidPlanLock = getActivePaidPlanLock(profile);
  if (paidPlanLock) return paidPlanLock.tier;
  const tier = [profile?.paid_plan_tier, profile?.subscription_tier, profile?.plan_tier]
    .map((value) => typeof value === 'string' ? value.trim().toLowerCase() : '')
    .find((value) => ['free', 'starter', 'weekly', 'basic', 'pro', 'business'].includes(value)) || 'free';
  if (isPaidPlanTier(tier)) {
    const expiresAt = profile?.expires_at ? Date.parse(profile.expires_at) : NaN;
    return Number.isFinite(expiresAt) && expiresAt > Date.now() ? tier : 'free';
  }
  return tier;
}

function getProfileBillingTier(profile) {
  for (const candidate of [profile?.paid_plan_tier, profile?.subscription_tier, profile?.plan_tier]) {
    const tier = normalizeSubscriptionTier(candidate);
    if (tier !== 'free' || String(candidate || '').trim().toLowerCase() === 'free') return tier;
  }
  return 'free';
}

function getStreamLimits(user) {
  const tier = getProfileTier(user);
  const tierConfig = getTierConfig(tier);
  return {
    channelLimit: tierConfig.channel_limit,
    destinationLimit: tierConfig.channel_limit,
  };
}

function getUserStorageLimitBytes(user) {
  const tier = getProfileTier(user);
  return getPlanStorageLimitGb(tier) * 1024 ** 3;
}

async function getUserUsedStorageBytes(userId) {
  const assets = await uploadedAssetStore.list(userId);
  return assets.reduce((total, asset) => total + (
    asset.ownerUserId === userId && asset.status === 'confirmed' && String(asset.contentType || '').toLowerCase().startsWith('video/')
      ? Math.max(0, Number(asset.sizeBytes) || 0) : 0
  ), 0);
}

function getUserStorageUsage(user) {
  return getUserUsedStorageBytes(user.id);
}

async function enforceVideoStorageQuota(req, res, fileSizeBytes) {
  const limitBytes = await getVideoStorageLimitForUser(req.streamUser);
  const usedBytes = await getUserStorageUsage(req.streamUser);
  if (usedBytes + fileSizeBytes > limitBytes) {
    res.status(413).json({ success: false, error: `This upload exceeds your ${getPlanStorageLimitGb(getProfileTier(req.streamUser))} GB plan storage limit.` });
    return false;
  }
  return true;
}

async function refreshProfileStorageLimits(profile) {
  if (DATA_STORE !== 'supabase' || !profile?.id) return;
  const tier = getProfileTier(profile);
  const limit = getPlanStorageLimitGb(tier);
  if (Number(profile.storage_limit_gb) === limit && Number(profile.max_storage_gb) === limit) return;
  const { error } = await supabase.from('profiles')
    .update({ storage_limit_gb: limit, max_storage_gb: limit })
    .eq('id', profile.id);
  if (error && !/max_storage_gb/i.test(String(error.message || ''))) throw error;
}

async function getVideoStorageLimitForUser(user) {
  await refreshProfileStorageLimits(user);
  return getUserStorageLimitBytes(user);
}

function paidPlanProfileFields(tier, expiresAt, now = new Date()) {
  const tierConfig = getTierConfig(tier);
  const expiresAtIso = new Date(expiresAt).toISOString();
  return {
    plan_tier: tier,
    subscription_tier: tier,
    subscription_status: 'active',
    expires_at: expiresAtIso,
    paid_plan_tier: tier,
    paid_plan_expires_at: expiresAtIso,
    ...tierConfig,
    duration_days: tierConfig.duration_days,
    updated_at: now.toISOString(),
  };
}

function profileAppliesPaidPlanLock(profile, paidPlanLock) {
  if (!paidPlanLock) return true;
  const tierConfig = getTierConfig(paidPlanLock.tier);
  const expectedExpiry = paidPlanLock.expiresAt;
  const sameExpiry = (value) => typeof value === 'string' && Date.parse(value) === expectedExpiry;
  return normalizeSubscriptionTier(profile?.plan_tier) === paidPlanLock.tier
    && normalizeSubscriptionTier(profile?.subscription_tier) === paidPlanLock.tier
    && String(profile?.subscription_status || '').trim().toLowerCase() === 'active'
    && sameExpiry(profile?.expires_at)
    && sameExpiry(profile?.paid_plan_expires_at)
    && profile?.paid_plan_tier === paidPlanLock.tier
    && Object.entries(tierConfig).every(([field, value]) => profile?.[field] === value);
}

function applyPaidPlanLock(profile) {
  const paidPlanLock = getActivePaidPlanLock(profile);
  if (!paidPlanLock) return profile;
  return {
    ...profile,
    ...paidPlanProfileFields(paidPlanLock.tier, paidPlanLock.expiresAt),
    // This is a read projection, so do not fabricate a more recent profile timestamp.
    updated_at: profile?.updated_at,
  };
}

async function restorePaidPlanLock(profile) {
  const paidPlanLock = getActivePaidPlanLock(profile);
  if (!paidPlanLock || profileAppliesPaidPlanLock(profile, paidPlanLock)) {
    return applyPaidPlanLock(profile);
  }
  const { data, error } = await supabase
    .from('profiles')
    .update(paidPlanProfileFields(paidPlanLock.tier, paidPlanLock.expiresAt))
    .eq('id', profile.id)
    .select('*')
    .single();
  if (error) throw error;
  return data;
}

function safeUser(user) {
  const lockedProfile = applyPaidPlanLock(user);
  const { password, password_hash, password_salt, auth_token_hash, ...profile } = lockedProfile;
  const billingTier = getProfileBillingTier(profile);
  const reportedStatus = typeof profile.subscription_status === 'string'
    ? profile.subscription_status.trim().toLowerCase()
    : '';
  const expired = isSubscriptionExpired(profile);
  return {
    ...profile,
    // Expose the last selected tier for billing/renewal UI while stream access
    // continues to use getProfileTier(), which falls back to free on expiry.
    plan_tier: billingTier,
    subscription_tier: billingTier,
    ...(reportedStatus
      ? { subscription_status: expired ? 'expired' : reportedStatus }
      : {}),
  };
}

const requireStreamAuthentication = createStreamAuthMiddleware();
const optionalStreamAuthentication = (req, res, next) => {
  if (!req.get('authorization')) return next();
  return requireStreamAuthentication(req, res, next);
};
const couponRateLimit = createCouponRateLimiter(redisClient);
const authRateLimitStore = createRedisRateLimitStore(redisClient, 'rl:auth:');
const authRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  ...(authRateLimitStore ? { store: authRateLimitStore } : {}),
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ success: false, error: 'Too many attempts. Please try again later.' }),
});
const passwordResetIpStore = createRedisRateLimitStore(redisClient, 'rl:password-reset:ip:');
const passwordResetEmailStore = createRedisRateLimitStore(redisClient, 'rl:password-reset:email:');
const passwordResetIpLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many reset requests. Try again later.' },
  ...(passwordResetIpStore ? { store: passwordResetIpStore } : {}),
});
const passwordResetEmailLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.body?.email || '').trim().toLowerCase() || 'invalid-email',
  message: { success: false, error: 'Too many reset requests. Try again later.' },
  ...(passwordResetEmailStore ? { store: passwordResetEmailStore } : {}),
});
const telemetrySubscribers = new Map();

function subscribeToStreamTelemetry(streamId, callback) {
  let subscribers = telemetrySubscribers.get(streamId);
  if (!subscribers) {
    subscribers = new Set();
    telemetrySubscribers.set(streamId, subscribers);
  }
  subscribers.add(callback);
  return () => {
    subscribers.delete(callback);
    if (subscribers.size === 0) telemetrySubscribers.delete(streamId);
  };
}

function broadcastStreamTelemetry(streamId, payload) {
  for (const callback of telemetrySubscribers.get(streamId) || []) {
    try { callback(payload); } catch {}
  }
}

async function enqueueVideoPreprocessing(asset) {
  if (asset.normalized === true && asset.normalization_status === 'ready') return null;
  if (asset.normalization_status === 'failed') {
    throw new Error('This upload has already used its single preprocessing pass. Upload a new video to try again.');
  }
  const sourceKey = asset.source_object_key || asset.key;
  const jobId = getVideoPreprocessJobId(sourceKey);
  const timeout = new Promise((_, reject) => {
    setTimeout(() => reject(new Error('Timed out while contacting the video preparation queue.')), PREPROCESS_QUEUE_ENQUEUE_TIMEOUT_MS).unref?.();
  });
  const queueOperation = (async () => {
    const existing = await videoPreprocessQueue.getJob(jobId);
    if (existing) {
      const state = await existing.getState();
      if (['active', 'wait', 'waiting', 'delayed', 'paused', 'waiting-children', 'prioritized'].includes(state)) {
        return existing.id;
      }
      // A failed or unexpectedly completed job can be safely replaced. The
      // preprocessor checks for its deterministic output before encoding.
      await existing.remove();
    }
    try {
      const job = await videoPreprocessQueue.add('preprocess-upload', {
        sourceKey,
        ownerUserId: asset.ownerUserId,
      }, { jobId });
      return job.id;
    } catch (error) {
      // Two browser confirmation retries can both observe no job. BullMQ then
      // accepts one deterministic ID; treat the winning job as success rather
      // than reporting a misleading queue outage to the second browser.
      const concurrentJob = await videoPreprocessQueue.getJob(jobId).catch(() => null);
      if (concurrentJob) return concurrentJob.id;
      throw error;
    }
  })();
  return Promise.race([queueOperation, timeout]);
}

/** Resolve an owner-scoped source URL to its only permitted live-copy state. */
async function resolveUploadedVideoForStream(videoUrl, ownerUserId) {
  if (TRUSTED_PACKAGED_STREAM_SOURCES.has(videoUrl)) {
    return {
      videoUrl,
      title: titleFromVideoUrl(videoUrl),
      readiness: {
        normalized: true,
        normalization_status: 'ready',
        normalized_object_key: videoUrl,
        normalization_error: null,
        preprocess_profile: UPLOAD_PREPROCESS_PROFILE,
      },
    };
  }
  const asset = await uploadedAssetStore.find(ownerUserId, (a) => (
    a.status === 'confirmed'
    && (a.url === videoUrl || a.source_url === videoUrl || a.publicUrl === videoUrl)
  ));
  if (!asset) {
    return {
      videoUrl,
      title: titleFromVideoUrl(videoUrl),
      readiness: {
        normalized: false,
        normalization_status: 'required',
        normalized_object_key: null,
        normalization_error: 'Video must be prepared before live streaming.',
        preprocess_profile: null,
      },
    };
  }
  const hasPreparedObject = asset.normalized === true
    && asset.normalization_status === 'ready'
    && asset.preprocess_profile === UPLOAD_PREPROCESS_PROFILE
    && Boolean(asset.normalized_object_key);
  const sourceKey = asset.source_object_key || asset.key;
  return {
    // Keep using an existing prepared object when present; otherwise stream
    // the original confirmed upload directly while preprocessing is disabled.
    videoUrl: hasPreparedObject ? asset.url : (asset.source_url || asset.url || videoUrl),
    title: firstNonEmptyString(asset.titleSuggestion, asset.fileName, titleFromVideoUrl(videoUrl)),
    readiness: {
      normalized: true,
      normalization_status: 'ready',
      normalized_object_key: hasPreparedObject ? asset.normalized_object_key : sourceKey,
      normalization_error: null,
      preprocess_profile: hasPreparedObject ? UPLOAD_PREPROCESS_PROFILE : DIRECT_STREAM_COPY_PROFILE,
    },
  };
}

function getR2PublicObjectUrl(key) {
  const { accountId, bucket } = getR2Configuration();
  const publicDomain = process.env.CLOUDFLARE_R2_PUBLIC_DOMAIN?.trim();
  const baseUrl = publicDomain
    ? `https://${publicDomain.replace(/^https?:\/\//, '').replace(/\/+$/, '')}`
    : `https://${bucket}.${accountId}.r2.cloudflarestorage.com`;
  return `${baseUrl}/${key.split('/').map(encodeURIComponent).join('/')}`;
}

async function createR2PreviewUrl(key) {
  const client = await getR2Client();
  const { bucket } = getR2Configuration();
  const { GetObjectCommand } = await import('@aws-sdk/client-s3');
  const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner');
  return getSignedUrl(
    client,
    new GetObjectCommand({ Bucket: bucket, Key: key }),
    { expiresIn: 600 },
  );
}

async function verifyPassword(user, password) {
  const result = await verifyStoredPassword(user, password, { mode: DATA_STORE });
  return result === 'valid';
}

app.get(['/health', '/healthz', '/api/health'], (_req, res) => {
  return res.status(200).json({
    status: 'healthy',
    ready: true,
    timestamp: new Date().toISOString(),
  });
});

app.get(['/ready', '/api/ready'], async (_req, res) => {
  const ready = await isRedisReady(redisClient);
  return res.status(ready ? 200 : 503).json({
    status: ready ? 'ready' : 'not_ready',
    ready,
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/plans', (_req, res) => {
  if (!isPlanCatalogReady()) {
    return res.status(503).json({ success: false, error: 'Plan catalog is temporarily unavailable.' });
  }
  return res.json({ success: true, plans: getCatalogSync() });
});

app.get('/api/payment-settings', async (_req, res, next) => {
  try {
    const settings = await fetchPaymentGatewaySettings();
    return res.status(200).json({ success: true, settings });
  } catch (error) {
    return next(error);
  }
});

// Public social channels, support contact details, and legal notices. This has
// no hardcoded fallback so Supabase remains the single source of truth.
app.get('/api/settings/platform', async (_req, res) => {
  try {
    const settings = await fetchActivePlatformSettings();
    if (!settings) {
      return res.status(503).json({
        success: false,
        error: 'Platform settings are not currently available.',
      });
    }
    return res.status(200).json({ success: true, settings });
  } catch (error) {
    console.error('[Platform Settings] Failed to load settings:', error);
    return res.status(503).json({
      success: false,
      error: 'Platform contact settings are temporarily unavailable.',
    });
  }
});

// This must remain above the final `app.use('/api', ...)` 404 handler.
app.get('/api/payments/gateway-configs', async (_req, res) => {
  try {
    const configs = await fetchActivePaymentGatewayConfigs();
    if (configs.length === 0) {
      return res.status(503).json({
        success: false,
        error: 'No active payment destinations are configured.',
      });
    }

    return res.status(200).json({ success: true, configs });
  } catch (error) {
    console.error('[Payments Gateway Configs] Failed to load active configs:', error);
    return res.status(503).json({
      success: false,
      error: 'Payment destinations are temporarily unavailable. Please try again shortly.',
    });
  }
});

// Paid renewals must use the existing manual-payment submission and Supabase
// administration workflow. This compatibility endpoint never grants plan time.
app.post('/api/subscription/renew', requireStreamAuthentication, async (req, res, next) => {
  try {
    if (!SUPABASE_ADMIN_CONFIGURED) {
      return res.status(503).json({ success: false, error: 'Subscription renewal is unavailable because Supabase is not configured.' });
    }

    const profile = req.streamUser;
    const { userId } = req.body || {};
    if (userId !== undefined && userId !== profile.id) {
      return res.status(403).json({ success: false, error: 'You can only renew your own subscription.' });
    }

    const tier = getProfileBillingTier(profile);
    if (!isPaidPlanTier(tier)) {
      return res.status(400).json({ success: false, error: 'A paid subscription plan is required to renew.' });
    }

    const currentExpiryValue = profile.paid_plan_expires_at ?? profile.expires_at;
    const numericExpiry = typeof currentExpiryValue === 'number' || /^\d+(?:\.\d+)?$/.test(String(currentExpiryValue || ''))
      ? Number(currentExpiryValue)
      : NaN;
    const parsedExpiry = currentExpiryValue ? Date.parse(currentExpiryValue) : NaN;
    const currentExpiry = Number.isFinite(numericExpiry)
      ? (numericExpiry < 1_000_000_000_000 ? numericExpiry * 1000 : numericExpiry)
      : parsedExpiry;
    return res.status(409).json({
      success: false,
      error: 'Renewals require payment and administrator approval. Please submit a payment request through the existing manual payment workflow; your plan will be extended after approval.',
      renewal: {
        planTier: tier,
        expiresAt: Number.isFinite(currentExpiry) ? new Date(currentExpiry).toISOString() : null,
        paymentRequired: true,
        approvalRequired: true,
      },
    });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/subscription/manual-payment', requireStreamAuthentication, async (req, res, next) => {
  try {
    if (!SUPABASE_ADMIN_CONFIGURED) {
      return res.status(503).json({ success: false, error: 'Supabase payment service is not configured.' });
    }
    const profile = req.streamUser;
    const {
      planTier,
      paymentMethod,
      accountNumber,
      senderPhone,
      trxId,
      screenshotUrl,
      couponCode,
    } = req.body || {};

    if (!['basic', 'weekly', 'pro', 'business'].includes(planTier)) {
      return res.status(400).json({ success: false, error: 'A valid paid plan tier is required.' });
    }
    if (!['bkash', 'nagad', 'rocket'].includes(paymentMethod)) {
      return res.status(400).json({ success: false, error: 'Payment method must be bKash, Nagad, or Rocket.' });
    }
    if (typeof accountNumber !== 'string' || !accountNumber.trim()) {
      return res.status(400).json({ success: false, error: 'The payment receiver number is required.' });
    }
    const gatewayConfigs = await fetchActivePaymentGatewayConfigs();
    const validReceiverNumbers = gatewayConfigs
      .filter((config) => config.provider === paymentMethod)
      .map((config) => config.phone_number);
    if (!validReceiverNumbers.includes(accountNumber.trim())) {
      return res.status(409).json({ success: false, error: 'The payment destination was updated. Refresh the payment screen and use the current number.' });
    }
    const verifiedScreenshotUrl = typeof screenshotUrl === 'string' ? screenshotUrl.trim() : '';
    if (!verifiedScreenshotUrl) {
      return res.status(400).json({ success: false, error: 'A payment receipt screenshot is required before submitting payment.' });
    }
    if (!isPaymentScreenshotPublicUrl(verifiedScreenshotUrl)) {
      return res.status(400).json({ success: false, error: 'The payment screenshot upload could not be verified. Please upload the receipt again.' });
    }

    const pricing = await resolveManualPaymentPricing({
      planTier,
      couponCode,
      buyerUserId: profile.id,
    });
    if (!pricing.ok) {
      return res.status(pricing.status).json({ success: false, error: pricing.error });
    }
    const now = new Date().toISOString();
    const transactionId = typeof trxId === 'string' && trxId.trim()
      ? trxId.trim().toUpperCase()
      : `RCPT-${paymentMethod.toUpperCase()}-${randomUUID()}`;

    const { data: duplicate, error: duplicateError } = await supabase
      .from('payments')
      .select('id,status')
      .eq('trx_id', transactionId)
      .neq('status', 'rejected')
      .maybeSingle();
    if (duplicateError) throw duplicateError;
    if (duplicate) {
      return res.status(409).json({ success: false, error: 'This transaction reference has already been submitted.' });
    }

    const payload = {
      id: randomUUID(),
      user_id: profile.id,
      user_email: profile.email,
      user_name: profile.full_name || profile.email?.split('@')[0] || null,
      plan_tier: planTier,
      ...getManualPaymentPricingColumns(pricing),
      payment_method: paymentMethod,
      account_number: accountNumber.trim(),
      sender_phone: typeof senderPhone === 'string' && senderPhone.trim() ? senderPhone.trim() : null,
      trx_id: transactionId,
      screenshot_url: verifiedScreenshotUrl,
      status: 'pending',
      created_at: now,
      updated_at: now,
    };
    const { data: payment, error } = await supabase.from('payments').insert(payload).select('*').single();
    if (error) throw error;

    return res.status(201).json({
      success: true,
      autoActivated: false,
      paymentRequest: payment,
      updatedUser: null,
      message: 'Payment submitted successfully and is pending administrator verification.',
    });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/subscription/manual-payments/me', requireStreamAuthentication, async (req, res, next) => {
  try {
    if (!SUPABASE_ADMIN_CONFIGURED) {
      return res.status(503).json({ success: false, error: 'Supabase payment service is not configured.' });
    }
    const { data, error } = await supabase
      .from('payments')
      .select('*')
      .eq('user_id', req.streamUser.id)
      .eq('status', 'pending')
      .order('created_at', { ascending: false });
    if (error) throw error;
    return res.status(200).json({ success: true, paymentRequests: data || [] });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/site-content', async (_req, res, next) => {
  try {
    const content = readSiteContent();
    const platformSettings = await fetchActivePlatformSettings().catch(() => null);
    return res.status(200).json({
      success: true,
      content: {
        ...content,
        support_whatsapp: platformSettings?.whatsapp_number || '',
      },
    });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/storage/presigned-upload', requireStreamAuthentication, async (req, res, next) => {
  try {
    const user = req.streamUser;

    const {
      fileName,
      contentType = 'video/mp4',
      fileSizeMb,
      preferredProvider = 'r2',
      expiresIn = 900,
    } = req.body || {};

    if (preferredProvider !== 'r2') {
      return res.status(400).json({ success: false, error: 'This endpoint only generates Cloudflare R2 upload URLs.' });
    }
    if (typeof fileName !== 'string' || !fileName.trim()) {
      return res.status(400).json({ success: false, error: 'fileName is required.' });
    }
    if (typeof contentType !== 'string' || !/^(video|image)\/[a-z0-9.+-]+$/i.test(contentType)) {
      return res.status(400).json({ success: false, error: 'A valid video or image Content-Type is required.' });
    }
    // Preserve the caller's exact MIME string: it is included in the signature
    // and must match the Content-Type sent by the browser on the PUT.
    const uploadContentType = contentType;
    if (fileSizeMb != null && (!Number.isFinite(Number(fileSizeMb)) || Number(fileSizeMb) <= 0 || Number(fileSizeMb) > 5000)) {
      return res.status(400).json({ success: false, error: 'fileSizeMb must be greater than 0 and no more than 5000 MB for a single PUT.' });
    }
    if (uploadContentType.toLowerCase().startsWith('video/')) {
      if (fileSizeMb == null) return res.status(400).json({ success: false, error: 'fileSizeMb is required for video uploads.' });
      if (!await enforceVideoStorageQuota(req, res, Math.ceil(Number(fileSizeMb) * 1024 * 1024))) return;
    }
    const requestOrigin = req.get('origin');
    let normalizedRequestOrigin;
    try {
      normalizedRequestOrigin = requestOrigin ? new URL(requestOrigin).origin : undefined;
    } catch {}
    const corsOrigins = getR2CorsOrigins();
    if (requestOrigin && (!normalizedRequestOrigin || !corsOrigins.includes(normalizedRequestOrigin))) {
      return res.status(403).json({
        success: false,
        error: `Frontend origin '${requestOrigin}' is not allowed to request direct Cloudflare R2 uploads. Add its exact origin (scheme, host, and port) to R2_CORS_ALLOWED_ORIGINS, then configure the same origin in the R2 bucket CORS policy.`,
      });
    }

    const { bucket } = getR2Configuration();
    const safeFileName = path.basename(fileName.trim()).replace(/[^a-zA-Z0-9._-]/g, '_');
    const key = `media/${Date.now()}-${randomUUID()}-${safeFileName}`;
    const ttl = Math.min(Math.max(Number(expiresIn) || 900, 60), 3600);

    console.info(`[Upload Init] single PUT key=${key} user=${user.id} store=${uploadedAssetStore.mode}`);
    await uploadedAssetStore.create({
      key,
      ownerUserId: user.id,
      fileName: safeFileName,
      contentType: uploadContentType,
      status: 'pending',
      createdAt: new Date().toISOString(),
    });

    // Bucket CORS must be configured out-of-band; presigning should not require
    // bucket-configuration permissions on the R2 upload credential.
    const client = await getR2Client();
    const { PutObjectCommand } = await import('@aws-sdk/client-s3');
    const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner');
    const uploadUrl = await getSignedUrl(
      client,
      new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: uploadContentType }),
      { expiresIn: ttl, signableHeaders: new Set(['content-type']) },
    );

    const publicUrl = getR2PublicObjectUrl(key);

    return res.status(200).json({
      success: true,
      uploadUrl,
      publicUrl,
      key,
      provider: 'r2',
      headers: { 'Content-Type': uploadContentType },
      expiresInSeconds: ttl,
      method: 'PUT',
      cors: {
        allowedOrigin: normalizedRequestOrigin || null,
        allowedMethods: ['PUT'],
        allowedHeaders: ['Content-Type'],
      },
      bypassBackendBandwidth: true,
    });
  } catch (error) {
    console.error(`[Upload Init] single PUT failed store=${uploadedAssetStore.mode}:`, error?.message || error);
    logR2PresignError(error, req);
    if (error?.code === 'R2_CONFIG_MISSING') {
      return res.status(503).json({ success: false, error: error.message, code: error.code });
    }
    const status = Number(error?.$metadata?.httpStatusCode) || 502;
    return res.status(status >= 400 && status < 600 ? status : 502).json({
      success: false,
      error: 'Cloudflare R2 could not generate the upload URL. Check backend logs for the R2 request details.',
      code: error?.code || error?.Code || 'R2_PRESIGN_FAILED',
      requestId: error?.$metadata?.requestId || error?.$metadata?.extendedRequestId || undefined,
    });
  }
});

// Initiate a private, owner-scoped R2 multipart upload. Video parts stream
// directly from the browser to R2; the API only signs control calls.
app.post('/api/storage/multipart/initiate', requireStreamAuthentication, async (req, res, next) => {
  let createdUploadId;
  let createdKey;
  try {
    const user = req.streamUser;
    const { fileName, contentType, fileSizeBytes, partSizeBytes = 10 * 1024 * 1024 } = req.body || {};
    if (typeof fileName !== 'string' || !fileName.trim()) {
      return res.status(400).json({ success: false, error: 'fileName is required.' });
    }
    if (typeof contentType !== 'string' || !/^video\/[a-z0-9.+-]+$/i.test(contentType)) {
      return res.status(400).json({ success: false, error: 'A valid video Content-Type is required.' });
    }
    const size = Number(fileSizeBytes);
    const partSize = Number(partSizeBytes);
    const minPartSize = 5 * 1024 * 1024;
    const maxPartSize = 5 * 1024 * 1024 * 1024;
    const maxObjectSize = 5 * 1024 * 1024 * 1024 * 1024;
    if (!Number.isSafeInteger(size) || size <= 0 || size > maxObjectSize) {
      return res.status(400).json({ success: false, error: 'fileSizeBytes must be between 1 byte and 5 TiB.' });
    }
    if (size > MAX_PREPROCESS_SOURCE_BYTES) {
      return res.status(400).json({
        success: false,
        error: `This video exceeds the ${Math.floor(MAX_PREPROCESS_SOURCE_BYTES / (1024 * 1024))} MiB upload preparation limit.`,
      });
    }
    if (!await enforceVideoStorageQuota(req, res, size)) return;
    if (!Number.isSafeInteger(partSize) || partSize < minPartSize || partSize > maxPartSize) {
      return res.status(400).json({ success: false, error: 'partSizeBytes must be between 5 MiB and 5 GiB.' });
    }
    const partCount = Math.ceil(size / partSize);
    if (partCount > 10_000) {
      return res.status(400).json({ success: false, error: 'The requested chunk size would exceed R2’s 10,000-part limit.' });
    }
    const requestOrigin = req.get('origin');
    const allowedOrigin = getAllowedR2RequestOrigin(req);
    if (requestOrigin && !allowedOrigin) {
      return res.status(403).json({ success: false, error: `Frontend origin '${requestOrigin}' is not allowed to request direct Cloudflare R2 uploads.` });
    }

    const { bucket } = getR2Configuration();
    const safeFileName = path.basename(fileName.trim()).replace(/[^a-zA-Z0-9._-]/g, '_');
    const key = `media/${Date.now()}-${randomUUID()}-${safeFileName}`;
    const client = await getR2Client();
    const { CreateMultipartUploadCommand } = await import('@aws-sdk/client-s3');
    const created = await client.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: contentType }));
    if (!created.UploadId) throw new Error('R2 did not return a multipart upload ID.');
    createdUploadId = created.UploadId;
    createdKey = key;

    console.info(`[Upload Init] multipart key=${key} user=${user.id} store=${uploadedAssetStore.mode}`);
    await uploadedAssetStore.create({
      key,
      ownerUserId: user.id,
      fileName: safeFileName,
      contentType,
      expectedSizeBytes: size,
      expectedPartCount: partCount,
      partSizeBytes: partSize,
      multipartUploadId: created.UploadId,
      multipartStatus: 'in_progress',
      status: 'pending',
      createdAt: new Date().toISOString(),
    });
    return res.status(200).json({
      success: true,
      key,
      uploadId: created.UploadId,
      provider: 'r2',
      publicUrl: getR2PublicObjectUrl(key),
      partSizeBytes: partSize,
      partCount,
      cors: {
        allowedOrigin: allowedOrigin || null,
        allowedMethods: ['PUT'],
        allowedHeaders: ['Content-Type'],
        exposeHeaders: ['ETag'],
      },
    });
  } catch (error) {
    console.error(`[Upload Init] multipart failed store=${uploadedAssetStore.mode} key=${createdKey || 'not-created'}:`, error?.message || error);
    if (createdUploadId && createdKey) {
      try {
        const client = await getR2Client();
        const { AbortMultipartUploadCommand } = await import('@aws-sdk/client-s3');
        const { bucket } = getR2Configuration();
        await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: createdKey, UploadId: createdUploadId }));
      } catch {}
    }
    return next(error);
  }
});

app.post('/api/storage/multipart/presign-part', requireStreamAuthentication, async (req, res, next) => {
  try {
    const user = req.streamUser;
    const { key, uploadId, partNumber } = req.body || {};
    const number = Number(partNumber);
    if (typeof key !== 'string' || !key.startsWith('media/') || key.split('/').includes('..') || typeof uploadId !== 'string') {
      return res.status(400).json({ success: false, error: 'A valid key and uploadId are required.' });
    }
    const owned = await findOwnedMultipartUpload(user.id, key, uploadId);
    if (!owned || owned.multipartStatus !== 'in_progress') {
      return res.status(404).json({ success: false, error: 'Multipart upload was not found for this user.' });
    }
    if (!Number.isInteger(number) || number < 1 || number > owned.expectedPartCount || number > 10_000) {
      return res.status(400).json({ success: false, error: 'partNumber is outside the expected upload range.' });
    }
    const requestOrigin = req.get('origin');
    const allowedOrigin = getAllowedR2RequestOrigin(req);
    if (requestOrigin && !allowedOrigin) {
      return res.status(403).json({ success: false, error: `Frontend origin '${requestOrigin}' is not allowed to request direct Cloudflare R2 uploads.` });
    }
    const { bucket } = getR2Configuration();
    const client = await getR2Client();
    const { UploadPartCommand } = await import('@aws-sdk/client-s3');
    const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner');
    const uploadUrl = await getSignedUrl(client, new UploadPartCommand({
      Bucket: bucket,
      Key: key,
      UploadId: uploadId,
      PartNumber: number,
    }), { expiresIn: 900 });
    return res.status(200).json({
      success: true,
      uploadUrl,
      partNumber: number,
      headers: owned.contentType ? { 'Content-Type': owned.contentType } : {},
      cors: {
        allowedOrigin: allowedOrigin || null,
        allowedMethods: ['PUT'],
        allowedHeaders: ['Content-Type'],
        exposeHeaders: ['ETag'],
      },
    });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/storage/multipart/complete', requireStreamAuthentication, async (req, res, next) => {
  try {
    const user = req.streamUser;
    const { key, uploadId, parts } = req.body || {};
    if (typeof key !== 'string' || !key.startsWith('media/') || key.split('/').includes('..') || typeof uploadId !== 'string' || !Array.isArray(parts)) {
      return res.status(400).json({ success: false, error: 'A valid key, uploadId, and parts array are required.' });
    }
    const asset = await findOwnedMultipartUpload(user.id, key, uploadId);
    if (!asset) return res.status(404).json({ success: false, error: 'Multipart upload was not found for this user.' });
    if (asset.multipartStatus === 'completed') {
      return res.status(200).json({ success: true, key, alreadyCompleted: true });
    }
    if (asset.multipartStatus !== 'in_progress') {
      return res.status(409).json({ success: false, error: 'Multipart upload is not active.' });
    }
    if (parts.length !== asset.expectedPartCount) {
      return res.status(400).json({ success: false, error: `Exactly ${asset.expectedPartCount} completed parts are required.` });
    }
    const normalizedParts = parts.map((part) => ({
      PartNumber: Number(part?.PartNumber ?? part?.partNumber),
      ETag: part?.ETag ?? part?.etag,
    })).sort((a, b) => a.PartNumber - b.PartNumber);
    const invalidParts = normalizedParts.some((part, index) => (
      !Number.isInteger(part.PartNumber) || part.PartNumber !== index + 1 ||
      typeof part.ETag !== 'string' || !part.ETag.length || part.ETag.length > 256 || /[\r\n]/.test(part.ETag)
    ));
    if (invalidParts) return res.status(400).json({ success: false, error: 'Parts must contain each sequential part number and its R2 ETag.' });

    const { bucket } = getR2Configuration();
    const client = await getR2Client();
    const { CompleteMultipartUploadCommand } = await import('@aws-sdk/client-s3');
    const result = await client.send(new CompleteMultipartUploadCommand({
      Bucket: bucket,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: { Parts: normalizedParts },
    }));
    await uploadedAssetStore.patch(key, user.id, {
      multipartStatus: 'completed',
      multipartCompletedAt: new Date().toISOString(),
    });
    return res.status(200).json({ success: true, key, etag: result.ETag || null });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/storage/multipart/abort', requireStreamAuthentication, async (req, res, next) => {
  try {
    const user = req.streamUser;
    const { key, uploadId } = req.body || {};
    if (typeof key !== 'string' || !key.startsWith('media/') || key.split('/').includes('..') || typeof uploadId !== 'string') {
      return res.status(400).json({ success: false, error: 'A valid key and uploadId are required.' });
    }
    const asset = await findOwnedMultipartUpload(user.id, key, uploadId);
    if (!asset) return res.status(404).json({ success: false, error: 'Multipart upload was not found for this user.' });
    if (asset.multipartStatus === 'completed') {
      return res.status(200).json({ success: true, alreadyCompleted: true });
    }
    const { bucket } = getR2Configuration();
    const client = await getR2Client();
    const { AbortMultipartUploadCommand } = await import('@aws-sdk/client-s3');
    await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }));
    await uploadedAssetStore.delete(key, user.id);
    return res.status(200).json({ success: true, aborted: true });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/storage/confirm-upload', requireStreamAuthentication, async (req, res, next) => {
  try {
    const user = req.streamUser;

    const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
    if (!key || !key.startsWith('media/') || key.split('/').some((part) => part === '..')) {
      return res.status(400).json({ success: false, error: 'A valid uploaded R2 key is required.' });
    }

    const existingAsset = await uploadedAssetStore.get(key, user.id);
    if (!existingAsset) {
      console.error(`[Upload Confirm] asset missing key=${key} user=${user.id} store=${uploadedAssetStore.mode}; initiation record was not found for this owner`);
      return res.status(404).json({ success: false, error: 'Upload not found for this user.' });
    }

    if (existingAsset.status === 'deleting') {
      return res.status(409).json({ success: false, error: 'This upload is being deleted.' });
    }
    // A client may retry its confirmation after the worker published the
    // processed object. Do not require the source object to be read again.
    if (existingAsset.status === 'confirmed'
      && existingAsset.normalized === true
      && existingAsset.normalization_status === 'ready'
      && [UPLOAD_PREPROCESS_PROFILE, DIRECT_STREAM_COPY_PROFILE].includes(existingAsset.preprocess_profile)) {
      const { ownerUserId: _ownerUserId, status: _status, ...clientAsset } = existingAsset;
      return res.status(200).json({
        success: true,
        asset: {
          ...clientAsset,
          previewUrl: await createR2PreviewUrl(existingAsset.normalized_object_key || key),
        },
        message: 'Video upload is ready for direct stream-copy playback.',
      });
    }
    // Temporarily bypass the former terminal preprocessing-failure block:
    // if (existingAsset.status === 'confirmed' && existingAsset.normalization_status === 'failed') {
    //   return res.status(409).json({
    //     success: false,
    //     error: 'This upload could not be prepared. Upload a new video to try again.',
    //   });
    // }
    const { bucket } = getR2Configuration();
    const client = await getR2Client();
    const { HeadObjectCommand } = await import('@aws-sdk/client-s3');
    const object = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    const contentLength = Number(object.ContentLength);
    const contentType = String(object.ContentType || '').split(';', 1)[0].trim().toLowerCase();
    if (!Number.isSafeInteger(contentLength) || contentLength <= 0 || contentLength > MAX_PREPROCESS_SOURCE_BYTES) {
      return res.status(422).json({ success: false, error: 'R2 object size is missing or outside the supported upload limit.' });
    }
    if (!/^video\/[a-z0-9.+-]+$/i.test(contentType)) {
      return res.status(422).json({ success: false, error: 'R2 object does not have a supported video Content-Type.' });
    }
    if (contentType !== existingAsset.contentType.toLowerCase()) {
      return res.status(422).json({ success: false, error: 'R2 object Content-Type does not match the presigned upload.' });
    }
    if (Number.isSafeInteger(existingAsset.expectedSizeBytes) && contentLength !== existingAsset.expectedSizeBytes) {
      return res.status(422).json({ success: false, error: 'R2 object size does not match the multipart upload request.' });
    }

    const confirmation = await confirmVideoUpload(DATA_DIR, {
      sourceKey: key,
      ownerUserId: user.id,
      sizeBytes: contentLength,
      contentType,
      sourceUrl: getR2PublicObjectUrl(key),
      storageProvider: 'Cloudflare R2 (Private)',
    }, { database: supabase, mode: DATA_STORE });
    if (confirmation.kind === 'missing') {
      return res.status(404).json({ success: false, error: 'Upload not found for this user.' });
    }
    if (confirmation.kind === 'deleting') {
      return res.status(409).json({ success: false, error: 'This upload is being deleted.' });
    }
    if (confirmation.kind === 'failed') {
      return res.status(409).json({ success: false, error: 'This upload could not be prepared. Upload a new video to try again.' });
    }
    if (confirmation.kind === 'ready') {
      const { ownerUserId: _ownerUserId, status: _status, ...clientAsset } = confirmation.asset;
      return res.status(200).json({
        success: true,
        asset: { ...clientAsset, previewUrl: await createR2PreviewUrl(confirmation.asset.normalized_object_key || key) },
        message: 'Video upload is already prepared for stream-copy playback.',
      });
    }
    const asset = confirmation.asset;

    // Temporarily bypass upload-time preprocessing; the original R2 object is
    // ready for the live worker's existing -c:v copy -c:a copy path.
    // To restore the old workflow, uncomment this queue block and restore the
    // catalog's queued fields:
    // let preprocessJobId = null;
    // let preprocessingQueued = true;
    // try {
    //   preprocessJobId = await enqueueVideoPreprocessing(asset);
    // } catch (queueError) {
    //   console.error('[Video Preprocess] Could not enqueue upload:', queueError?.message || queueError);
    //   // The durable catalog stays queued. The dedicated worker re-enqueues
    //   // queued assets after Redis/service recovery, so a completed browser
    //   // upload never needs to be repeated solely because the queue was down.
    //   preprocessingQueued = false;
    // }
    const preprocessJobId = null;
    const preprocessingQueued = false;

    const {
      ownerUserId: _ownerUserId,
      status: _status,
      ...clientAsset
    } = asset;
    return res.status(200).json({
      success: true,
      asset: { ...clientAsset, previewUrl: await createR2PreviewUrl(key) },
      preprocessingJobId: preprocessJobId,
      preprocessingQueued,
      message: 'Video upload confirmed and ready for direct stream-copy playback.',
    });
  } catch (error) {
    console.error(`[Upload Confirm] failed key=${typeof req.body?.key === 'string' ? req.body.key : 'invalid'} user=${req.streamUser?.id || 'unknown'} store=${uploadedAssetStore.mode}:`, error?.message || error);
    if (error?.name === 'NotFound' || error?.$metadata?.httpStatusCode === 404) {
      return res.status(404).json({ success: false, error: 'Uploaded R2 object was not found.' });
    }
    return next(error);
  }
});

app.get('/api/uploads', requireStreamAuthentication, async (req, res, next) => {
  try {
    const user = req.streamUser;

    const assets = (await uploadedAssetStore.list(user.id)).filter(
      (asset) => asset.status === 'confirmed' && asset.ownerUserId === user.id,
    );
    const responseAssets = await Promise.all(assets.map(async (asset) => {
      const hasPreparedObject = asset.normalized === true
        && asset.normalization_status === 'ready'
        && asset.preprocess_profile === UPLOAD_PREPROCESS_PROFILE
        && Boolean(asset.normalized_object_key);
      const sourceKey = asset.source_object_key || asset.key;
      return {
        fileName: asset.fileName,
        key: asset.key,
        sizeBytes: asset.sizeBytes,
        fileSizeMb: asset.fileSizeMb,
        contentType: asset.contentType,
        url: hasPreparedObject ? asset.url : (asset.source_url || asset.url),
        previewUrl: await createR2PreviewUrl(hasPreparedObject ? asset.normalized_object_key : sourceKey),
        storageProvider: asset.storageProvider,
        resolution: asset.resolution,
        codec: asset.codec,
        titleSuggestion: asset.titleSuggestion,
        createdAt: asset.createdAt,
        normalization_status: 'ready',
        normalized: true,
        normalized_object_key: hasPreparedObject ? asset.normalized_object_key : sourceKey,
        normalization_error: null,
      };
    }));
    return res.status(200).json({ success: true, assets: responseAssets });
  } catch (error) {
    return next(error);
  }
});

// Remove a confirmed, owner-scoped upload from R2 and the local catalog. A
// video referenced by a saved stream remains protected so existing broadcasts
// cannot lose their source media.
app.delete('/api/uploads', requireStreamAuthentication, async (req, res, next) => {
  try {
    const user = req.streamUser;
    const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
    if (!key || !key.startsWith('media/') || key.split('/').includes('..')) {
      return res.status(400).json({ success: false, error: 'A valid uploaded video key is required.' });
    }

    const asset = await uploadedAssetStore.get(key, user.id);
    if (!asset || asset.status !== 'confirmed') {
      return res.status(404).json({ success: false, error: 'Uploaded video not found for this user.' });
    }

    const isUsedByStream = await hasUploadStreamReference({
      mode: DATA_STORE, database: supabase, streamsFile: STREAMS_FILE,
      readStreams, asset,
    });
    if (isUsedByStream) {
      return res.status(409).json({ success: false, error: 'This video is used by an existing stream and cannot be deleted.' });
    }

    // Hide the asset from the processor before deleting remote objects. A
    // running FFmpeg pass will then discard, rather than publish, its output.
    const deletingAsset = await markVideoUploadDeleting(DATA_DIR, asset.key, user.id);
    if (!deletingAsset) {
      return res.status(404).json({ success: false, error: 'Uploaded video not found for this user.' });
    }
    const streamAppearedDuringDelete = await hasUploadStreamReference({
      mode: DATA_STORE, database: supabase, streamsFile: STREAMS_FILE,
      readStreams, asset: deletingAsset,
    });
    if (streamAppearedDuringDelete) {
      await restoreVideoUploadDeleting(DATA_DIR, asset.key, user.id);
      return res.status(409).json({ success: false, error: 'This video is used by an existing stream and cannot be deleted.' });
    }
    try {
      const { bucket } = getR2Configuration();
      const client = await getR2Client();
      const { DeleteObjectCommand } = await import('@aws-sdk/client-s3');
      const objectKeys = [...new Set([deletingAsset.key, deletingAsset.normalized_object_key].filter(Boolean))];
      await Promise.all(objectKeys.map(async (objectKey) => {
        try {
          await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: objectKey }));
        } catch (error) {
          if (error?.name !== 'NotFound' && error?.name !== 'NoSuchKey' && error?.$metadata?.httpStatusCode !== 404) throw error;
        }
      }));
    } catch (error) {
      await restoreVideoUploadDeleting(DATA_DIR, asset.key, user.id).catch(() => {});
      throw error;
    }
    await removeDeletingVideoUpload(DATA_DIR, asset.key, user.id);
    return res.status(200).json({ success: true, key: asset.key, deleted: true });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/storage/preview-url', requireStreamAuthentication, async (req, res, next) => {
  try {
    const user = req.streamUser;

    const videoUrl = typeof req.body?.videoUrl === 'string' ? req.body.videoUrl.trim() : '';
    if (!videoUrl) return res.status(400).json({ success: false, error: 'videoUrl is required.' });

    const asset = await uploadedAssetStore.find(user.id,
      (item) => item.status === 'confirmed' && item.ownerUserId === user.id
        && (item.url === videoUrl || item.source_url === videoUrl),
    );
    if (!asset) return res.status(404).json({ success: false, error: 'Uploaded video not found for this user.' });

    return res.status(200).json({
      success: true,
      previewUrl: await createR2PreviewUrl(asset.normalized_object_key || asset.key),
      expiresInSeconds: 600,
    });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/notifications', requireStreamAuthentication, (req, res, next) => {
  try {
    const userId = req.streamUser.id;
    const allNotifications = readJsonFile(NOTIFICATIONS_FILE, []);
    const notifications = (Array.isArray(allNotifications) ? allNotifications : [])
      .filter((notification) => !userId || notification.user_id === userId)
      .sort((left, right) => new Date(right.created_at).getTime() - new Date(left.created_at).getTime());

    return res.status(200).json({
      success: true,
      notifications,
      unreadCount: notifications.filter((notification) => !notification.is_read).length,
    });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/notifications/:id/read', requireStreamAuthentication, (req, res, next) => {
  try {
    const userId = req.streamUser.id;
    const notifications = readJsonFile(NOTIFICATIONS_FILE, []);
    const notification = (Array.isArray(notifications) ? notifications : [])
      .find((item) => item.id === req.params.id && (!userId || item.user_id === userId));
    if (!notification) return res.status(404).json({ success: false, error: 'Notification not found' });

    notification.is_read = true;
    writeJsonFile(NOTIFICATIONS_FILE, notifications);
    return res.status(200).json({ success: true, notification });
  } catch (error) {
    return next(error);
  }
});

// GET /api/v1/promocodes/user/:userId
// This is the API process used by the production Docker image; keep this route
// in sync with the frontend's apiClient.getUserPromoCodes() URL.
app.get('/api/v1/promocodes/user/:userId', requireStreamAuthentication, async (req, res, next) => {
  try {
    if (!SUPABASE_ADMIN_CONFIGURED) {
      return res.status(503).json({ success: false, error: 'Supabase promo code service is not configured.' });
    }
    const user = req.streamUser;
    const { userId } = req.params;
    if (!user || user.id !== userId) {
      return res.status(403).json({ success: false, error: 'You can only view your own referral data.' });
    }
    const tier = String(user.subscription_tier || user.plan_tier || 'free').toLowerCase();
    const promoQuery = () => supabase.from('creator_promo_codes')
      .select('*')
      .or(`creator_id.eq.${userId},user_id.eq.${userId}`)
      .maybeSingle();
    let { data: promoRecord, error: promoError } = await promoQuery();
    if (promoError) throw promoError;

    if (!promoRecord) {
      const cleanName = String(user.full_name || user.email || 'CREATOR')
        .split('@')[0]
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
        .slice(0, 8) || 'CREATOR';
      let generatedCode = typeof user.referral_code === 'string' && user.referral_code.trim()
        ? user.referral_code.trim().toUpperCase()
        : `PULSE-${cleanName}-${randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase()}`;

      const createPromo = (code) => supabase.from('creator_promo_codes').insert({
        creator_id: userId,
        user_id: userId,
        code,
        discount_percentage: 15,
        commission_amount: 8.33,
        is_active: true,
      }).select('*').single();

      let insertResult = await createPromo(generatedCode);
      if (insertResult.error && insertResult.error.code === '23505') {
        // A concurrent request or legacy profile code may already own this code.
        const existingAfterConflict = await promoQuery();
        if (existingAfterConflict.error) throw existingAfterConflict.error;
        if (existingAfterConflict.data) {
          promoRecord = existingAfterConflict.data;
        } else {
          generatedCode = `PULSE-${cleanName}-${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`;
          insertResult = await createPromo(generatedCode);
          if (insertResult.error) throw insertResult.error;
          promoRecord = insertResult.data;
        }
      } else {
        if (insertResult.error) throw insertResult.error;
        promoRecord = insertResult.data;
      }
    }

    const code = String(promoRecord.code || '');
    const storedDiscount = Number(promoRecord.discount_percentage);
    const storedCommission = Number(promoRecord.commission_percentage ?? promoRecord.commission_amount);
    const discountPercent = Number.isFinite(storedDiscount) ? storedDiscount : 15;
    const commissionPercentage = Number.isFinite(storedCommission) ? storedCommission : 8.33;
    const promoCode = {
      ...promoRecord,
      creator_id: promoRecord.creator_id || userId,
      creator_email: user.email || '',
      creator_name: user.full_name || user.email?.split('@')[0] || 'Creator',
      creator_tier: tier,
      discount_percentage: discountPercent,
      discount_percent: discountPercent,
      commission_percentage: commissionPercentage,
      commission_amount: commissionPercentage,
      reward_bdt_per_use: commissionPercentage,
      usage_count: Number(promoRecord.usage_count) || 0,
      total_earned_bdt: Number(promoRecord.total_earned_bdt) || 0,
      referral_link: `${req.protocol}://${req.get('host')}/plans?ref=${encodeURIComponent(code)}`,
      created_at: promoRecord.created_at || new Date().toISOString(),
    };
    const promoCodes = [promoCode];

    return res.status(200).json({
      success: true,
      data: promoCode,
      summary: {
        user_id: user.id,
        user_email: user.email,
        user_tier: tier,
        subscription_status: user.subscription_status,
        referral_code: code,
        affiliate_discount_percent: discountPercent,
        affiliate_commission_percentage: commissionPercentage,
        affiliate_reward_bdt_per_use: commissionPercentage,
        can_generate_codes: tier !== 'free' && ['active', 'paid'].includes(user.subscription_status),
        tier_restriction_reason: tier === 'free' || !['active', 'paid'].includes(user.subscription_status)
          ? 'Referral cash rewards are available to eligible active paid-plan members.'
          : undefined,
        total_referral_earnings_bdt: promoCode.total_earned_bdt,
        reward_credits_bdt: Number(user.reward_credits_bdt) || 0,
        total_referral_uses: promoCode.usage_count,
        active_codes_count: promoCode.is_active ? 1 : 0,
        promo_codes: promoCodes,
        daily_growth_30d: [],
      },
    });
  } catch (error) {
    return next(error);
  }
});

// GET /api/v1/promocodes/withdrawals/:userId
app.get('/api/v1/promocodes/withdrawals/:userId', requireStreamAuthentication, async (req, res, next) => {
  try {
    if (!SUPABASE_ADMIN_CONFIGURED) {
      return res.status(503).json({ success: false, error: 'Supabase withdrawal service is not configured.' });
    }
    if (req.streamUser.id !== req.params.userId) {
      return res.status(403).json({ success: false, error: 'You can only view your own withdrawal history.' });
    }
    const { data, error } = await supabase.from('creator_withdrawals')
      .select('*')
      .or(`creator_id.eq.${req.params.userId},user_id.eq.${req.params.userId}`)
      .order('created_at', { ascending: false });
    if (error) throw error;
    const withdrawals = Array.isArray(data) ? data : [];
    return res.status(200).json({ success: true, count: withdrawals.length, data: withdrawals, withdrawals });
  } catch (error) {
    return next(error);
  }
});

// POST /api/v1/promocodes/apply
// Express routes are registered with their full path; no separate router mount
// is required for the /api/v1/promocodes prefix in this API gateway.
registerCouponValidationRoute(app, {
  optionalStreamAuthentication,
  couponRateLimit,
  handler: async (req, res, next) => {
    try {
      if (!SUPABASE_ADMIN_CONFIGURED) {
        return res.status(503).json({ success: false, error: 'Supabase promo code service is not configured.' });
      }

      const rawCode = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
      const planTier = normalizeSubscriptionTier(req.body?.planTier || 'pro');
      const tierPrices = Object.fromEntries(['free', 'basic', 'pro', 'business'].map((tier) => [
        tier,
        {
          originalPrice: getTierConfig(tier).price_bdt,
          discountedPrice: getDiscountedPrice(tier),
        },
      ]));

      if (!Object.hasOwn(tierPrices, planTier)) {
        return res.status(400).json({ success: false, error: 'A valid plan tier is required.' });
      }

      const { originalPrice, discountedPrice } = tierPrices[planTier];
      const basePrice = discountedPrice;
      const result = await validateCouponForPurchase({
        code: rawCode,
        planTier,
        buyerUserId: req.streamUser?.id || null,
        basePrice,
      });
      if (!result.ok) return res.status(result.status).json({ success: false, error: result.error });

      return res.status(200).json({
        success: true,
        valid: true,
        code: result.code,
        discountType: 'fixed_bdt',
        discountValue: result.discountPercent,
        discountPercent: result.discountPercent,
        discountBdt: result.discountBdt,
        originalPriceBdt: originalPrice,
        discountedPriceBdt: discountedPrice,
        planDiscountBdt: originalPrice - discountedPrice,
        finalPriceBdt: Math.max(0, basePrice - result.discountBdt),
        creatorId: result.creatorId,
        creatorName: result.creatorName,
        commissionPercentage: result.commissionPercentage,
        commissionBdt: result.commissionBdt,
        rewardBdt: result.rewardBdt,
        message: `Code applied! Saved ${result.discountBdt.toLocaleString()} BDT`,
      });
    } catch (error) {
      return next(error);
    }
  },
});

app.get('/api/auth/me', requireStreamAuthentication, async (req, res) => {
  try {
    const user = req.streamUser;
    if (!user) return res.status(401).json({ success: false, error: 'Authentication required.' });
    const profile = await restorePaidPlanLock(user);
    const safe = safeUser(profile);
    if (isStreamAdmin(profile)) {
      safe.free_lifetime_seconds_used = 0;
      safe.free_rolling_seconds_used = 0;
    }
    else {
      const events = await createFreeQuotaUsageLoader(supabase)(profile.id).catch(() => []);
      const usedSeconds = Array.isArray(events) ? getRollingFreeUsageSeconds(events) : 0;
      safe.free_lifetime_seconds_used = usedSeconds;
      safe.free_rolling_seconds_used = usedSeconds;
    }
    return res.json({ success: true, user: safe });
  } catch (error) {
    console.error('[Auth] Profile response failed:', error);
    return res.status(500).json({ success: false, error: 'Unable to load the authenticated profile.' });
  }
});

app.post('/api/upload/payment-screenshot', requireStreamAuthentication, (req, res) => {
  screenshotUpload.single('screenshot')(req, res, async (uploadError) => {
    if (uploadError) {
      const tooLarge = uploadError.code === 'LIMIT_FILE_SIZE';
      return res.status(tooLarge ? 413 : 400).json({
        success: false,
        error: tooLarge ? 'Payment screenshot exceeds the 20 MB limit.' : 'Unable to process the payment screenshot.',
      });
    }
    if (!req.file) return res.status(400).json({ success: false, error: 'No screenshot file provided.' });
    try {
      const uploaded = await uploadPaymentScreenshot(req.file);
      return res.status(200).json({
        success: true,
        url: uploaded.publicUrl,
        key: uploaded.objectKey,
        filename: path.posix.basename(uploaded.objectKey),
        message: 'Screenshot uploaded successfully.',
      });
    } catch (error) {
      if (/must be a JPEG|exceeds the 20 MB|empty or unavailable/.test(error.message || '')) {
        return res.status(400).json({ success: false, error: error.message });
      }
      console.error('[Upload] Payment screenshot failed:', error);
      return res.status(503).json({
        success: false,
        code: error?.code || 'PAYMENT_SCREENSHOT_STORAGE_FAILED',
        error: error?.message || 'Payment screenshot storage is temporarily unavailable. No payment request was created. Please retry shortly.',
      });
    }
  });
});

// Isolated Video Store receipt upload; this does not create or activate a plan payment.
app.post('/api/video-store/payment-screenshot', requireStreamAuthentication, (req, res) => {
  videoStoreScreenshotUpload.single('screenshot')(req, res, async (uploadError) => {
    if (uploadError) {
      const tooLarge = uploadError.code === 'LIMIT_FILE_SIZE';
      return res.status(tooLarge ? 413 : 400).json({
        success: false,
        error: tooLarge ? 'Payment screenshots must be 5 MB or smaller.' : 'Unable to process the payment screenshot.',
      });
    }
    if (!req.file) return res.status(400).json({ success: false, error: 'Payment screenshot is required.' });
    try {
      const uploaded = await uploadPaymentScreenshot(req.file);
      return res.status(200).json({ success: true, url: uploaded.publicUrl });
    } catch (error) {
      if (/must be a JPEG|exceeds the 20 MB|empty or unavailable/.test(error.message || '')) {
        return res.status(400).json({ success: false, error: error.message });
      }
      console.error('[Video Store] Payment screenshot upload failed:', error);
      return res.status(503).json({
        success: false,
        error: error?.message || 'Payment screenshot could not be uploaded to secure storage. Please retry.',
      });
    }
  });
});

app.post('/api/auth/register', authRateLimit, async (req, res) => {
  try {
    const { email, password, full_name, fullName } = req.body || {};
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const normalizedName = typeof (full_name ?? fullName) === 'string' ? (full_name ?? fullName).trim() : '';

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return res.status(400).json({ success: false, error: 'Enter a valid email address.' });
    }
    if (typeof password !== 'string' || Buffer.byteLength(password, 'utf8') < 8 || Buffer.byteLength(password, 'utf8') > 72) {
      return res.status(400).json({ success: false, error: 'Password must be between 8 and 72 bytes.' });
    }
    if (!normalizedName || normalizedName.length > 120) {
      return res.status(400).json({ success: false, error: 'Full name is required and must be 120 characters or fewer.' });
    }
    const existingUser = await getStoredUserByEmail(normalizedEmail, supabase, DATA_STORE);
    if (existingUser) {
      return res.status(409).json({ success: false, error: 'An account with this email already exists' });
    }

    const now = new Date().toISOString();
    const passwordHash = await bcrypt.hash(password, 12);
    const accessToken = randomBytes(32).toString('hex');
    const userId = randomUUID();
    const tierConfig = getTierConfig('free');
    const user = {
      id: userId,
      email: normalizedEmail,
      full_name: normalizedName || normalizedEmail.split('@')[0],
      role: 'user',
      plan_tier: 'free',
      subscription_tier: 'free',
      subscription_status: 'active',
      free_plan_claimed: true,
      free_seconds_used: 0,
      ...tierConfig,
      password_hash: passwordHash,
      auth_token_hash: createHash('sha256').update(accessToken).digest('hex'),
      created_at: now,
      updated_at: now,
    };

    try {
      const createdUser = await createStoredUser(user, supabase, DATA_STORE);
      if (!createdUser) return res.status(409).json({ success: false, error: 'An account with this email already exists' });
    } catch (error) {
      console.error('[Auth] User profile creation failed:', error);
      return res.status(503).json({ success: false, error: 'Unable to create your account right now. Please try again later.' });
    }

    return res.status(201).json({
      success: true,
      user: safeUser(user),
      token: accessToken,
      accessToken,
      tokenType: 'Bearer',
      message: 'Account registered successfully.',
    });
  } catch (error) {
    console.error('[Auth] Registration failed:', error);
    return res.status(500).json({ success: false, error: 'Unable to create your account right now. Please try again later.' });
  }
});

app.post('/api/auth/login', authRateLimit, async (req, res) => {
  try {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = req.body?.password;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || typeof password !== 'string' || password.length === 0 || Buffer.byteLength(password, 'utf8') > 72) {
      return res.status(400).json({ success: false, error: 'A valid email and password are required.' });
    }

    const persistedUser = await getStoredUserByEmail(email, supabase, DATA_STORE);
    if (!persistedUser) {
      return res.status(401).json({ success: false, error: 'Invalid email or password.' });
    }
    const passwordResult = await verifyStoredPassword(persistedUser, password, { mode: DATA_STORE });
    if (passwordResult === 'reset-required') {
      return res.status(403).json({ success: false, code: 'PASSWORD_RESET_REQUIRED', error: 'Please reset your password before signing in.' });
    }
    if (passwordResult !== 'valid') return res.status(401).json({ success: false, error: 'Invalid email or password.' });

    const accessToken = randomBytes(32).toString('hex');
    const user = { ...persistedUser };

    // Upgrade legacy scrypt records after successful verification.
    if (!/^\$2[aby]\$/.test(user.password_hash || '')) {
      user.password_hash = await bcrypt.hash(password, 12);
      delete user.password;
      delete user.password_salt;
    }
    user.auth_token_hash = createHash('sha256').update(accessToken).digest('hex');
    user.updated_at = new Date().toISOString();
    const savedUser = await saveUser(user, supabase, DATA_STORE, {
      version: persistedUser.version,
      updated_at: persistedUser.updated_at,
    });
    if (!savedUser) return res.status(409).json({ success: false, error: 'Your profile changed during sign-in. Please try again.' });

    return res.status(200).json({
      success: true,
      user: safeUser(savedUser),
      token: accessToken,
      accessToken,
      tokenType: 'Bearer',
      message: `Signed in as ${user.email}.`,
    });
  } catch (error) {
    console.error('[Auth] Sign-in failed:', error);
    return res.status(500).json({ success: false, error: 'Sign-in is temporarily unavailable. Please try again later.' });
  }
});

app.post('/api/auth/forgot-password/send-code', passwordResetIpLimit, passwordResetEmailLimit, async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ success: false, error: 'Enter a valid email address.' });
  }
  try {
    await passwordResetService.sendCode(email);
    return res.status(200).json({ success: true, message: 'If an account exists for this email, a reset code has been sent.' });
  } catch (error) {
    console.error('[Password Reset] Could not issue/send code:', error?.message || error);
    // Keep the response identical for known and unknown addresses. Operational
    // failures are observable in server logs without becoming an enumeration oracle.
    return res.status(200).json({ success: true, message: 'If an account exists for this email, a reset code has been sent.' });
  }
});

app.post('/api/auth/forgot-password/verify-code', passwordResetIpLimit, passwordResetEmailLimit, async (req, res) => {
  try {
    const result = await passwordResetService.verifyCode(req.body || {});
    if (!result.ok) return res.status(result.status).json({ success: false, error: result.error });
    return res.status(200).json({ success: true, resetToken: result.resetToken });
  } catch (error) {
    console.error('[Password Reset] Code verification failed:', error?.message || error);
    return res.status(503).json({ success: false, error: 'Code verification is temporarily unavailable. Please try again later.' });
  }
});

app.post('/api/auth/forgot-password/verify-reset', async (req, res) => {
  try {
    const result = await passwordResetService.verifyAndReset(req.body || {});
    if (!result.ok) return res.status(result.status).json({ success: false, error: result.error });
    return res.status(200).json({ success: true, message: 'Password reset successfully. You can now sign in.' });
  } catch (error) {
    console.error('[Password Reset] Verification/update failed:', error?.message || error);
    return res.status(503).json({ success: false, error: 'Password reset is temporarily unavailable. Please try again later.' });
  }
});

app.post('/api/subscription/select-plan', requireStreamAuthentication, async (req, res, next) => {
  try {
    const { planTier: requestedPlanTier } = req.body || {};
    // The authenticated Supabase profile is the only source of the target
    // account. Never trust a browser-supplied user ID for plan ownership.
    const profile = req.streamUser;
    const requestedTier = typeof requestedPlanTier === 'string' ? requestedPlanTier.trim().toLowerCase() : '';
    if (!['free', 'starter', 'weekly', 'basic', 'pro', 'business'].includes(requestedTier)) {
      return res.status(400).json({ success: false, error: 'A valid planTier is required' });
    }
    const planTier = requestedTier === 'starter' ? 'free' : requestedTier;
    const tierConfig = getTierConfig(planTier);
    if (!tierConfig) {
      return res.status(400).json({ success: false, error: 'A valid planTier is required' });
    }
    if (!isStreamAdmin(req.streamUser) && requestedTier !== 'free') {
      return res.status(403).json({ success: false, error: 'Paid plans are activated after payment verification.' });
    }

    const paidPlanLock = getActivePaidPlanLock(profile);
    if (paidPlanLock) {
      const restoredUser = await restorePaidPlanLock(profile);
      if (planTier !== paidPlanLock.tier) {
        if (planTier === 'free') {
          return res.status(200).json({
            success: true,
            user: safeUser(restoredUser),
            message: `Your ${paidPlanLock.tier.toUpperCase()} plan remains active until ${new Date(paidPlanLock.expiresAt).toISOString()}.`,
          });
        }
        return res.status(409).json({
          success: false,
          user: safeUser(restoredUser),
          error: `Your ${paidPlanLock.tier.toUpperCase()} plan is active until ${new Date(paidPlanLock.expiresAt).toISOString()}. A verified new purchase is required to change it.`,
        });
      }
      return res.status(200).json({
        success: true,
        user: safeUser(restoredUser),
        message: `${paidPlanLock.tier.toUpperCase()} plan remains active until ${new Date(paidPlanLock.expiresAt).toISOString()}.`,
      });
    }

    const existingTier = normalizeSubscriptionTier(profile.plan_tier || profile.subscription_tier);
    if (planTier === 'free' && existingTier === 'free'
      && profile.subscription_status === 'active' && profile.free_plan_claimed === true) {
      return res.status(200).json({ success: true, user: safeUser(profile), message: 'FREE plan activated successfully.' });
    }

    const now = new Date();
    const expiresAt = now.getTime() + (Number(tierConfig.duration_days) || 0) * 86400000;
    if (planTier === 'free' && profile.free_plan_claimed && normalizeSubscriptionTier(profile.plan_tier || profile.subscription_tier) !== 'free') {
      return res.status(409).json({ success: false, error: 'Your lifetime Free Plan has already been claimed. Please upgrade to a paid plan.' });
    }
    if (planTier === 'free') {
      const { data: claimed, error: claimError } = await supabase.rpc('claim_free_plan', {
        p_user_id: profile.id,
        p_channel_limit: tierConfig.channel_limit,
        p_video_limit: tierConfig.video_limit,
        p_max_stream_seconds: tierConfig.max_stream_seconds,
        p_max_height: tierConfig.max_height,
        p_max_bitrate_kbps: tierConfig.max_bitrate_kbps,
        p_storage_limit_gb: tierConfig.storage_limit_gb,
        p_has_watermark: tierConfig.has_watermark,
        p_is_brand_free: tierConfig.is_brand_free,
      });
      if (claimError) throw claimError;
      const result = Array.isArray(claimed) ? claimed[0] : claimed;
      if (!result?.claimed) return res.status(409).json({ success: false, error: 'Your lifetime Free Plan has already been claimed. Please upgrade to a paid plan.' });
      return res.status(200).json({ success: true, user: safeUser(result.profile), message: 'FREE plan activated successfully.' });
    }
    const updatedFields = isPaidPlanTier(planTier)
      ? paidPlanProfileFields(planTier, expiresAt, now)
      : {
        plan_tier: planTier,
        subscription_tier: planTier,
        subscription_status: 'active',
        expires_at: new Date(expiresAt).toISOString(),
        ...(planTier === 'free' ? { free_plan_claimed: true } : {}),
        ...tierConfig,
        duration_days: tierConfig.duration_days,
        updated_at: now.toISOString(),
      };
    const { data: updatedUser, error } = await supabase
      .from('profiles')
      .update(updatedFields)
      .eq('id', profile.id)
      .select('*')
      .single();
    if (error) {
      if (String(error.message || '').includes('FREE_TRIAL_ALREADY_USED')) {
        return res.status(409).json({ success: false, error: 'You have already used your free trial.' });
      }
      throw error;
    }

    return res.status(200).json({
      success: true,
      user: safeUser(updatedUser),
      message: `${planTier.toUpperCase()} plan activated successfully.`,
    });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/subscription/checkout', requireStreamAuthentication, async (req, res, next) => {
  try {
    const { userId, planTier: requestedPlanTier, paymentMethod } = req.body || {};
    if (!isStreamAdmin(req.streamUser)) {
      return res.status(403).json({ success: false, error: 'Administrator approval is required to activate paid plans.' });
    }
    const planTier = normalizeSubscriptionTier(requestedPlanTier);
    const tierConfig = getTierConfig(planTier);
    const discountedPrice = getDiscountedPrice(planTier);
    if (!userId || !['basic', 'weekly', 'pro', 'business'].includes(planTier) || !tierConfig) {
      return res.status(400).json({ success: false, error: 'A valid userId and planTier are required' });
    }

    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('*')
      .eq('id', userId)
      .maybeSingle();
    if (profileError) throw profileError;
    if (!profile) return res.status(404).json({ success: false, error: 'User profile not found' });

    const paidPlanLock = getActivePaidPlanLock(profile);
    const existingExpiry = paidPlanLock?.expiresAt
      ?? (profile.expires_at ? Date.parse(profile.expires_at) : NaN);
    const baseTime = Number.isFinite(existingExpiry) ? Math.max(existingExpiry, Date.now()) : Date.now();
    const updatedFields = paidPlanProfileFields(
      planTier,
      baseTime + tierConfig.duration_days * 86400000,
    );
    const { data: updatedUser, error } = await supabase
      .from('profiles')
      .update(updatedFields)
      .eq('id', userId)
      .select('*')
      .single();
    if (error) throw error;

    return res.status(200).json({
      success: true,
      user: safeUser(updatedUser),
      paymentMethod: paymentMethod || null,
      originalAmountBdt: tierConfig.price_bdt,
      discountedPriceBdt: discountedPrice,
      discountBdt: tierConfig.price_bdt - discountedPrice,
      creditsUsedBdt: 0,
      finalAmountBdt: discountedPrice,
      couponApplied: null,
      message: `${planTier.toUpperCase()} plan activated successfully.`,
    });
  } catch (error) {
    return next(error);
  }
});

// Every stream route requires a valid Supabase-backed Bearer session. x-user-id is
// retained for legacy request compatibility but never establishes identity.
app.use('/api/streams', requireStreamAuthentication);

app.get('/api/streams', (req, res, next) => {
  try {
    const streams = getAccessibleStreams(req.streamUser, readStreams()).sort((left, right) =>
      new Date(right.created_at).getTime() - new Date(left.created_at).getTime());
    return res.status(200).json({ success: true, streams });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/streams', async (req, res) => {
  try {
    let payload = normalizeStreamPayload(req.body);
    if (!payload.video_url) {
      return res.status(400).json({
        success: false,
        error: 'A videoUrl is required.',
      });
    }

    const user = req.streamUser;
    const userId = user.id;
    const resolvedVideo = await resolveUploadedVideoForStream(payload.video_url, userId);
    if (resolvedVideo.readiness.normalization_status === 'required') {
      return res.status(422).json({
        success: false,
        error: 'Select an upload from your media library before creating a live stream.',
      });
    }
    // Upload confirmation stores a title suggestion from the filename. Use it
    // when a client has not sent a title, which keeps the direct-copy upload
    // path compatible with older clients while preserving explicit titles.
    payload = {
      ...payload,
      title: payload.title || resolvedVideo.title || titleFromVideoUrl(resolvedVideo.videoUrl),
    };

    const { channelLimit, destinationLimit } = getStreamLimits(user);
    const streams = readStreams();

    // The plan catalog is the authoritative source of the stream channel
    // entitlement. getStreamLimits resolves the user's effective subscription
    // tier (Free = strict 1 channel; Paid = plan's channel_limit) and honors
    // active paid-plan locks and expiry, so an expired/unpaid paid plan falls
    // back to the Free 1-channel limit. Supabase is consulted only for the
    // running count of the user's saved streams; its cached profile
    // channel_limit column no longer overrides the plan entitlement.
    if (SUPABASE_ADMIN_CONFIGURED) {
      const usage = await getSupabaseStreamChannelUsage(supabase, userId);
    if (usage.activeCount >= channelLimit) {
        return res.status(409).json({
      success: false,
      code: 'STREAM_SLOT_LIMIT_REACHED',
      activeCount: usage.activeCount,
      maxAllowed: channelLimit,
      planTier: getProfileTier(user),
      error: `Your plan allows up to ${channelLimit} active stream(s); ${usage.activeCount} are currently active. Stop a stream before starting another.`,
    });
      }
    } else {
      // Development/test fallback only. Production requires a service-role
      // client so RLS cannot make quota checks or stream inserts unreliable.
      if (process.env.NODE_ENV === 'production') {
        console.error('[Stream Create] SUPABASE_SERVICE_ROLE_KEY is required for stream channel validation and persistence.');
        return res.status(503).json({
          success: false,
          code: 'SUPABASE_ADMIN_NOT_CONFIGURED',
          error: 'Stream creation is temporarily unavailable. Please try again later.',
        });
      }
      const localConfiguredCount = streams.filter((stream) => stream.user_id === userId && RUNNING_STREAM_STATUSES.has(String(stream.status || '').toLowerCase())).length;
      if (localConfiguredCount >= channelLimit) {
        return res.status(403).json({
      success: false,
      code: 'STREAM_CHANNEL_LIMIT_REACHED',
      error: `Your plan allows up to ${channelLimit} live stream(s) at the same time and ${localConfiguredCount} are running. Stop one before creating a new stream.`,
    });
      }
    }

    if (payload.destinations.length > destinationLimit) {
      return res.status(403).json({
        success: false,
        error: `Your plan allows up to ${destinationLimit} streaming destination(s).`,
      });
    }

    if (typeof payload.stream_key !== 'string' || !payload.stream_key.trim()) {
      return res.status(400).json({ success: false, error: 'A stream key is required for this destination.' });
    }
    try {
      validateStreamConfiguration({
        rtmpServerUrl: payload.rtmp_server_url,
        streamKey: payload.stream_key,
        destinations: payload.destinations,
      });
    } catch (error) {
      return res.status(400).json({ success: false, error: error.message });
    }

    const now = new Date().toISOString();
    const stream = {
      id: randomUUID(),
      ...payload,
      title: payload.title.trim().slice(0, 100),
      description: typeof payload.description === 'string' ? payload.description.slice(0, 500) : '',
      video_url: resolvedVideo.videoUrl,
      // Stream from the uploaded source directly. Live delivery remains pure
      // stream-copy (-c:v copy -c:a copy), with no upload-time encoding.
      ...resolvedVideo.readiness,
      stream_key: payload.stream_key.trim(),
      destinations: payload.destinations.slice(0, destinationLimit),
      user_id: userId || user?.id || null,
      status: 'idle',
      uptime_seconds: 0,
      current_bitrate_kbps: 0,
      fps: 0,
      cpu_usage_pct: 0,
      mem_usage_mb: 0,
      ffmpeg_pid: null,
      created_at: now,
      updated_at: now,
    };

    // Fail fast with a clear 400 when a client-supplied or resolved required
    // field is missing, instead of letting the database reject the row later.
    const missingRequired = [];
    for (const field of ['user_id', 'video_url', 'stream_key']) {
      if (!stream[field]) missingRequired.push(field);
    }
    if (missingRequired.length > 0) {
      return res.status(400).json({
        success: false,
        code: 'MISSING_REQUIRED_STREAM_FIELD',
        error: `Missing required stream field(s): ${missingRequired.join(', ')}.`,
      });
    }

    if (SUPABASE_ADMIN_CONFIGURED) {
      // `supabase` is the server-only service-role client from supabase.js.
      // Persist before changing the local catalog so a failed database insert
      // never creates a local-only channel that bypasses the quota check.
      await ensureStreamRecord(supabase, stream, user);
    }

    streams.unshift(stream);
    writeStreams(streams);
    return res.status(201).json({ success: true, stream });
  } catch (error) {
    // Keep the complete provider error in server logs for diagnosis while
    // returning a stable response that does not disclose database internals.
    console.error(`[Stream Create] Failed for user ${req.streamUser?.id || 'unknown'}:`, error);
    if (error instanceof StreamChannelLimitError) {
      return res.status(503).json({
        success: false,
        code: 'STREAM_CHANNEL_LIMIT_UNAVAILABLE',
        error: 'Unable to verify your stream channel limit. Please try again later.',
      });
    }
    if (error instanceof StreamPersistenceError) {
      // Return the specific, sanitized persistence error (e.g. missing owner
      // profile, missing Supabase column, destination failure) with its code so
      // clients can act on it instead of seeing a generic failure.
      return res.status(503).json({
        success: false,
        code: error.code,
        error: error.message,
      });
    }
    return res.status(500).json({
      success: false,
      code: 'STREAM_CREATE_FAILED',
      error: error.message || 'Unable to create the stream right now. Please try again later.',
    });
  }
});

app.put('/api/streams/:id', async (req, res, next) => {
  try {
    const streams = readStreams();
    const authorized = getAuthorizedStream(req.streamUser, streams, req.params.id);
    const index = authorized ? streams.findIndex((stream) => stream.id === req.params.id) : -1;
    if (index === -1) return res.status(404).json({ success: false, error: 'Stream not found' });

    // Do not let an edit race an active worker. The database check covers the
    // stop-request window where the local catalog has not yet received the
    // worker's confirmed idle event.
    const localStatus = String(streams[index].status || '').toLowerCase();
    if (STREAM_STOP_REQUIRED_STATUSES.has(localStatus)) {
      return streamStopRequiredResponse(res, localStatus);
    }
    if (SUPABASE_ADMIN_CONFIGURED) {
      const running = await getRunningStreamSynchronizationState(
        supabase,
        streams[index].id,
        streams[index].user_id,
      );
      if (running) return streamStopRequiredResponse(res, running.status, running.lastHeartbeat);
    }

    const patch = normalizeStreamPayload({ ...streams[index], ...req.body });
    if (req.body?.streamKey !== undefined || req.body?.stream_key !== undefined
      || req.body?.rtmpServerUrl !== undefined || req.body?.rtmp_server_url !== undefined
      || req.body?.destinations !== undefined) {
      try {
        validateStreamConfiguration(patch);
      } catch (error) {
        return res.status(400).json({ success: false, error: error.message });
      }
    }
    if (patch.destinations.length > getStreamLimits(req.streamUser).destinationLimit && !isStreamAdmin(req.streamUser)) {
      return res.status(403).json({ success: false, error: 'Your plan destination limit was exceeded.' });
    }

    const requestedVideoUrl = patch.video_url;
    const resolvedVideo = (req.body?.videoUrl !== undefined || req.body?.video_url !== undefined)
      ? await resolveUploadedVideoForStream(String(requestedVideoUrl || '').trim(), req.streamUser.id)
      : null;
    if (resolvedVideo?.readiness.normalization_status === 'required') {
      return res.status(422).json({
        success: false,
        error: 'Select a prepared upload before changing the stream video.',
      });
    }

    const updated = {
      ...streams[index],
      ...patch,
      id: streams[index].id,
      user_id: streams[index].user_id,
      title: String(patch.title || '').trim().slice(0, 100),
      description: typeof patch.description === 'string' ? patch.description.slice(0, 500) : '',
      ...(resolvedVideo ? {
        video_url: resolvedVideo.videoUrl,
        ...resolvedVideo.readiness,
      } : {}),
      updated_at: new Date().toISOString(),
    };
    streams[index] = updated;
    writeStreams(streams);
    return res.status(200).json({ success: true, stream: updated });
  } catch (error) {
    return next(error);
  }
});

app.delete('/api/streams/:id', async (req, res, next) => {
  try {
    const streams = readStreams();
    const authorized = getAuthorizedStream(req.streamUser, streams, req.params.id);
    const index = authorized ? streams.findIndex((stream) => stream.id === req.params.id) : -1;
    if (index === -1) return res.status(404).json({ success: false, error: 'Stream not found' });
    const localStatus = String(streams[index].status || '').toLowerCase();
    if (STREAM_STOP_REQUIRED_STATUSES.has(localStatus)) {
      return streamStopRequiredResponse(res, localStatus);
    }
    if (SUPABASE_ADMIN_CONFIGURED) {
      const running = await getRunningStreamSynchronizationState(
        supabase,
        streams[index].id,
        streams[index].user_id,
      );
      if (running) return streamStopRequiredResponse(res, running.status, running.lastHeartbeat);
    }
    streams.splice(index, 1);
    writeStreams(streams);
    return res.status(200).json({ success: true, message: 'Stream deleted' });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/streams/test-connection', (req, res) => {
  const { rtmpServerUrl = '', streamKey } = req.body || {};
  try {
    validateStreamConfiguration({ rtmpServerUrl, streamKey });
  } catch (error) {
    return res.status(400).json({ success: false, error: error.message });
  }
  return res.status(200).json({ success: true, message: 'Destination is ready for streaming.' });
});

app.post('/api/streams/:id/start', async (req, res, next) => {
  try {
    const { redisClient, streamQueue } = await import('./queue.js');
    const user = req.streamUser;
    const userId = user.id;
    let streamOwnerProfile = null;
    const loadStreamOwnerProfile = async (stream) => {
      if (streamOwnerProfile?.id === stream?.user_id) return streamOwnerProfile;
      const { data, error } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', stream?.user_id)
        .maybeSingle();
      if (error) throw error;
      streamOwnerProfile = data || null;
      return streamOwnerProfile;
    };
    const effectiveOwnerTier = (profile) => {
      const paidPlanLock = getActivePaidPlanLock(profile);
      if (paidPlanLock) return paidPlanLock.tier;
      const tier = normalizeSubscriptionTier(profile?.paid_plan_tier || profile?.subscription_tier || profile?.plan_tier);
      return ['weekly', 'basic', 'pro', 'business'].includes(tier) ? 'free' : tier === 'starter' ? 'free' : tier;
    };
    let initialStream = readStreams().find((stream) => stream.id === req.params.id);
    if (initialStream && getAuthorizedStream(req.streamUser, [initialStream], initialStream.id)) {
      // Recover the narrow window between publishing the normalized catalog
      // object and updating a previously saved stream record.
      const resolvedVideo = await resolveUploadedVideoForStream(initialStream.video_url, initialStream.user_id);
      const needsReadinessRepair = initialStream.video_url !== resolvedVideo.videoUrl
        || initialStream.normalized !== resolvedVideo.readiness.normalized
        || initialStream.normalization_status !== resolvedVideo.readiness.normalization_status
        || initialStream.normalized_object_key !== resolvedVideo.readiness.normalized_object_key
        || initialStream.preprocess_profile !== resolvedVideo.readiness.preprocess_profile;
      if (needsReadinessRepair) {
        const streams = readStreams();
        const index = streams.findIndex((stream) => stream.id === initialStream.id);
        if (index !== -1) {
          streams[index] = {
            ...streams[index],
            video_url: resolvedVideo.videoUrl,
            ...resolvedVideo.readiness,
            updated_at: new Date().toISOString(),
          };
          writeStreams(streams);
          initialStream = streams[index];
        }
      }
    }
    if (initialStream && getAuthorizedStream(req.streamUser, [initialStream], initialStream.id)
      && (initialStream.normalized !== true
        || initialStream.normalization_status !== 'ready'
        || !initialStream.normalized_object_key
        || ![UPLOAD_PREPROCESS_PROFILE, DIRECT_STREAM_COPY_PROFILE].includes(initialStream.preprocess_profile))) {
      const detail = initialStream.normalization_status === 'failed'
        ? 'Video preparation failed. Upload a supported video and try again.'
        : 'Video is still being prepared for stream-copy playback. Try again when preparation is complete.';
      return res.status(409).json({
        success: false,
        error: detail,
        normalizationStatus: initialStream.normalization_status || 'required',
      });
    }
    const ownerProfile = initialStream ? await loadStreamOwnerProfile(initialStream) : null;
    const ownerTier = effectiveOwnerTier(ownerProfile);
    const {
      channel_limit: channelLimit,
      max_height: maxHeight,
      max_bitrate_kbps: maxBitrateKbps,
    } = getTierConfig(ownerTier);
    const result = await enqueueStreamStart({
      redis: redisClient,
      queue: streamQueue,
      streamId: req.params.id,
      database: supabase,
      userId,
      planMaxStreams: channelLimit,
      maxHeight,
      maxBitrateKbps,
      getStream: () => readStreams().find((stream) => stream.id === req.params.id),
      getSubscriptionTier: async (stream) => effectiveOwnerTier(await loadStreamOwnerProfile(stream)),
      authorizeFreeQuota: async (stream) => createFreeQuotaStartAuthorizer({
        getProfile: async () => {
          const owner = await loadStreamOwnerProfile(stream);
          return isStreamAdmin(owner) ? { ...owner, role: 'admin' } : owner;
        },
        loadUsage: async (owner, nowMs) => createFreeQuotaUsageLoader(supabase)(owner, nowMs),
        isAdmin: isStreamAdmin(user),
      })(),
      authorizeStream: (stream) => getAuthorizedStream(req.streamUser, [stream], stream.id) !== null,
      ensureStreamRecord: async (stream) => {
        if (!SUPABASE_ADMIN_CONFIGURED) {
          const error = new Error('Supabase stream storage must be configured before a worker can start this stream.');
          error.status = 503;
          throw error;
        }
        try {
          const streamOwner = await loadStreamOwnerProfile(stream);
          if (!streamOwner) {
            const error = new Error('The Supabase owner of this stream could not be verified.');
            error.status = 409;
            error.code = 'STREAM_OWNER_NOT_FOUND';
            throw error;
          }
          await ensureStreamRecord(supabase, stream, streamOwner);
        } catch (cause) {
          if (cause?.code === 'STREAM_OWNER_NOT_FOUND') throw cause;
          const code = cause instanceof StreamPersistenceError ? cause.code : 'STREAM_PERSISTENCE_FAILED';
          if (cause instanceof StreamPersistenceError) {
            console.error('[Stream Persistence Error]', {
              streamId: stream.id,
              code,
              databaseCode: cause.databaseCode || undefined,
              missingColumn: cause.missingColumn || undefined,
              checkedColumns: cause.checkedColumns?.length ? cause.checkedColumns : undefined,
              attemptedQuery: cause.attemptedQuery || undefined,
            });
          } else {
            console.error('[ensureStreamRecord unexpected error]', cause);
          }
          const error = new Error(cause instanceof StreamPersistenceError
            ? cause.message
            : 'Unable to ensure the worker stream record in Supabase.');
          error.status = code === 'PROFILE_NOT_FOUND' || code === 'STREAM_OWNER_REQUIRED'
            || code === 'PROFILE_IDENTITY_REQUIRED' || code === 'SUPABASE_AUTH_USER_REQUIRED'
            || code === 'STREAM_ALREADY_ACTIVE'
            ? 409
            : 503;
          // The persistence layer keeps STREAM_ALREADY_ACTIVE for backwards
          // compatibility; expose an actionable HTTP code to clients.
          error.code = code === 'STREAM_ALREADY_ACTIVE' ? 'STREAM_STOP_REQUIRED' : code;
          if (cause instanceof StreamPersistenceError) {
            error.diagnostics = cause.diagnostics;
            error.databaseCode = cause.databaseCode;
            error.missingColumn = cause.missingColumn;
            error.checkedColumns = cause.checkedColumns;
            error.attemptedQuery = cause.attemptedQuery;
            error.streamStatus = cause.streamStatus;
            error.lastHeartbeat = cause.lastHeartbeat;
            error.requiresStop = cause.requiresStop;
          }
          throw error;
        }
      },
      markStarting: async (stream) => {
        const streams = readStreams();
        const index = streams.findIndex((item) => item.id === stream.id);
        if (index === -1) throw new Error('Stream not found');
        const startedAt = new Date().toISOString();
        streams[index] = {
          ...streams[index],
          status: 'starting',
          updated_at: startedAt,
          last_started_at: startedAt,
        };
        writeStreams(streams);
        stream.last_started_at = startedAt;
        if (SUPABASE_ADMIN_CONFIGURED) {
          const { error } = await supabase.from('streams').update({
            last_started_at: startedAt,
          }).eq('id', stream.id).eq('user_id', stream.user_id);
          if (error) throw error;
        }
      },
    });

    if (result.kind === 'not-found') return res.status(404).json({ success: false, error: 'Stream not found' });
    if (result.kind === 'invalid-stream') {
      return res.status(400).json({ success: false, error: 'Stream video URL and stream key are required before starting.' });
    }
    if (result.kind === 'video-not-ready') {
      return res.status(409).json({
        success: false,
        error: result.normalizationStatus === 'failed'
          ? 'Video preparation failed. Upload a supported video and try again.'
          : 'Video is still being prepared for stream-copy playback. Try again when preparation is complete.',
        normalizationStatus: result.normalizationStatus,
      });
    }
    if (result.kind === 'already-running') {
      return res.status(409).json({ success: false, error: `Stream is already ${result.status}.` });
    }
    if (result.kind === 'request-in-progress') {
      return res.status(409).json({ success: false, error: 'A start request for this stream is already being processed.' });
    }
    if (result.kind === 'plan-limit-exceeded') {
      return res.status(409).json({
        success: false,
        code: 'STREAM_SLOT_LIMIT_REACHED',
        activeCount: result.activeCount,
        maxAllowed: result.planMaxStreams,
        planTier: result.planTier,
        error: `Your ${result.planTier || 'current'} plan allows ${result.planMaxStreams} concurrent active stream(s); ${result.activeCount} are already active. Stop one to free a slot.`,
      });
    }
    if (result.kind === 'free-quota-exhausted') {
      return res.status(403).json({
        success: false,
        code: 'FREE_LIFETIME_QUOTA_EXHAUSTED',
        error: 'Your Free lifetime streaming limit of 1 hour (3,600 seconds) has been reached. Upgrade to a paid plan to continue streaming.',
        usedSeconds: result.usedSeconds,
        maxSeconds: result.maxSeconds,
      });
    }

    return res.status(202).json({
      success: true,
      pid: null,
      jobId: result.jobId,
      status: 'starting',
      alreadyQueued: result.kind === 'already-queued',
    });
  } catch (error) {
    return next(error);
  }
});

const streamStopRequestsInFlight = new Set();

app.post('/api/streams/:id/stop', requireStreamAuthentication, async (req, res, next) => {
  const streamId = req.params.id;
  if (streamStopRequestsInFlight.has(streamId)) {
    return res.status(202).json({ success: true, status: 'stopping', alreadyStopping: true });
  }
  streamStopRequestsInFlight.add(streamId);
  try {
    const streams = readStreams();
    const authorized = getAuthorizedStream(req.streamUser, streams, req.params.id);
    const index = authorized ? streams.findIndex((stream) => stream.id === req.params.id) : -1;
    if (index === -1) return res.status(404).json({ success: false, error: 'Stream not found' });

    const currentStatus = String(streams[index].status || '').toLowerCase();
    if (SUPABASE_ADMIN_CONFIGURED) {
      const { data: persisted, error } = await supabase.from('streams').select('status').eq('id', req.params.id).eq('user_id', req.streamUser.id).maybeSingle();
      if (error) throw error;
      if (persisted) streams[index].status = persisted.status;
    }
    const authoritativeStatus = String(streams[index].status || currentStatus).toLowerCase();
    const profile = SUPABASE_ADMIN_CONFIGURED
      ? (await supabase.from('profiles').select('role,plan_tier,subscription_tier,expires_at,subscription_status,paid_plan_tier,paid_plan_expires_at').eq('id', req.streamUser.id).maybeSingle()).data
      : null;
    if (profile && isFreeTierProfile(profile) && ['idle', 'stopped', 'failed'].includes(authoritativeStatus)) {
      return res.status(200).json({ success: true, status: authoritativeStatus, alreadyStopped: true });
    }
    if (profile && isFreeTierProfile(profile) && authoritativeStatus === 'stopping') {
      return res.status(202).json({ success: true, status: 'stopping', alreadyStopping: true });
    }

    await recordManualStop(req.params.id);

    streams[index] = {
      ...streams[index],
      // The worker owns the process and confirms the final stopped state. Keeping
      // this transitional value prevents a start/sync request from racing the
      // still-running FFmpeg process.
      status: 'stopping',
      updated_at: new Date().toISOString(),
    };
    writeStreams(streams);
    try {
      const { redisClient } = await import('./queue.js');
      await redisClient.publish('stream-control-bus', JSON.stringify({ action: 'STOP', streamId: req.params.id }));
    } catch (error) {
      console.error(`[Stream Stop] Could not publish stop request for ${req.params.id}:`, error?.message || error);
    }
    if (SUPABASE_ADMIN_CONFIGURED) {
      const { error } = await supabase.from('streams').update({
        status: 'stopping', updated_at: streams[index].updated_at,
      }).eq('id', req.params.id).eq('user_id', req.streamUser.id);
      if (error) return next(error);
    }
    return res.status(202).json({
      success: true,
      status: 'stopping',
      message: 'Stream stop requested. Waiting for the worker to confirm that it is fully stopped.',
    });
  } catch (error) {
    return next(error);
  } finally {
    streamStopRequestsInFlight.delete(streamId);
  }
});

app.post('/api/streams/:id/force-stop', requireStreamAuthentication, async (req, res, next) => {
  try {
    const streams = readStreams();
    const authorized = getAuthorizedStream(req.streamUser, streams, req.params.id);
    const index = authorized ? streams.findIndex((stream) => stream.id === req.params.id) : -1;
    if (index === -1) return res.status(404).json({ success: false, error: 'Stream not found' });

    const streamId = req.params.id;
    let freeProfile = null;
    if (SUPABASE_ADMIN_CONFIGURED) {
      const { data: persisted, error: lookupError } = await supabase.from('streams')
        .select('id,user_id,worker_node_id,status')
        .eq('id', streamId)
        .eq('user_id', req.streamUser.id)
        .maybeSingle();
      if (lookupError) throw lookupError;
      if (!persisted) return res.status(404).json({ success: false, error: 'Stream not found' });
      streams[index].worker_node_id = persisted.worker_node_id;
      streams[index].status = persisted.status;
      const { data: profile, error: profileError } = await supabase.from('profiles')
        .select('role,plan_tier,subscription_tier,expires_at,subscription_status,paid_plan_tier,paid_plan_expires_at')
        .eq('id', req.streamUser.id).maybeSingle();
      if (profileError) throw profileError;
      freeProfile = profile;
    }
    const currentStatus = String(streams[index].status || '').toLowerCase();
    if (freeProfile && isFreeTierProfile(freeProfile) && ['idle', 'stopped', 'failed'].includes(currentStatus)) {
      return res.status(200).json({ success: true, status: currentStatus, alreadyStopped: true });
    }
    if (freeProfile && isFreeTierProfile(freeProfile) && currentStatus === 'stopping') {
      return res.status(202).json({ success: true, status: 'stopping', alreadyStopping: true });
    }
    const now = new Date().toISOString();
    if (SUPABASE_ADMIN_CONFIGURED) {
      let update = supabase.from('streams').update({
        status: 'stopping', updated_at: now,
      }).eq('id', streamId).eq('user_id', req.streamUser.id);
      update = streams[index].worker_node_id
        ? update.eq('worker_node_id', streams[index].worker_node_id)
        : update.is('worker_node_id', null);
      update = update.in('status', ['queued', 'starting', 'active', 'live', 'running', 'reconnecting', 'stopping', ...(freeProfile && isFreeTierProfile(freeProfile) ? [] : ['stopped', 'idle', 'failed', 'ERROR'])]);
      const { data: claimed, error } = await update.select('id').maybeSingle();
      if (error) throw error;
      if (freeProfile && isFreeTierProfile(freeProfile) && !claimed) {
        return res.status(202).json({ success: true, status: 'stopping', alreadyStopping: true });
      }
    }
    await recordManualStop(streamId);
    streams[index] = {
      ...streams[index], status: 'stopping', updated_at: now,
    };
    writeStreams(streams);
    try {
      const { redisClient } = await import('./queue.js');
      await redisClient.publish('stream-control-bus', JSON.stringify({ action: 'STOP', streamId }));
    } catch (error) {
      console.error(`[Force Stop] Could not signal worker for ${streamId}:`, error?.message || error);
    }
    return res.status(202).json({
      success: true,
      status: 'stopping',
      message: 'Force-stop requested. The stream remains stopping until a worker confirms FFmpeg exit.',
    });
  } catch (error) {
    console.error(`[Force Stop] Failed for ${req.params.id}:`, error?.message || error);
    return next(error);
  }
});

app.get('/api/streams/:id/logs', (req, res) => {
  const stream = getAuthorizedStream(req.streamUser, readStreams(), req.params.id);
  if (!stream) return res.status(404).json({ success: false, error: 'Stream not found' });
  const isLive = stream.status === 'live' || stream.status === 'starting';
  return res.status(200).json({
    success: true,
    logs: [`[${stream.status}] Stream ${stream.title} is ${stream.status}.`],
    isLive,
    pid: stream.ffmpeg_pid ?? null,
  });
});

app.get('/api/streams/:id/telemetry', (req, res) => {
  const stream = getAuthorizedStream(req.streamUser, readStreams(), req.params.id);
  if (!stream) return res.status(404).json({ success: false, error: 'Stream not found' });
  return res.status(200).json({
    success: true,
    status: stream.status,
    telemetry: {
      bitrate_kbps: stream.current_bitrate_kbps || 0,
      fps: stream.fps || 0,
      dropped_frames: stream.dropped_frames ?? null,
      cpu_usage_pct: stream.cpu_usage_pct ?? null,
      mem_usage_mb: stream.mem_usage_mb ?? null,
      health_status: stream.health_status || 'unknown',
      speed: stream.speed ?? null,
      output_time_seconds: stream.output_time_seconds ?? null,
      playback_delay_seconds: stream.playback_delay_seconds ?? null,
      video_mode: stream.video_mode ?? null,
      transcode_reason: stream.transcode_reason ?? null,
      cache_status: stream.cache_status ?? null,
      cache_fallback_reason: stream.cache_fallback_reason ?? null,
      cache_progress_pct: stream.cache_progress_pct ?? null,
      cache_bytes_downloaded: stream.cache_bytes_downloaded ?? null,
      cache_total_bytes: stream.cache_total_bytes ?? null,
      input_download_mbps: stream.input_download_mbps ?? null,
      cache_disk_total_bytes: stream.cache_disk_total_bytes ?? null,
      cache_disk_available_bytes: stream.cache_disk_available_bytes ?? null,
      cache_disk_used_bytes: stream.cache_disk_used_bytes ?? null,
      cache_used_bytes: stream.cache_used_bytes ?? null,
      cache_video_count: stream.cache_video_count ?? null,
      cached_video_width: stream.cached_video_width ?? null,
      cached_video_height: stream.cached_video_height ?? null,
      cached_video_codec: stream.cached_video_codec ?? null,
      reconnect_attempts: stream.reconnect_attempts ?? null,
      uptime_seconds: stream.uptime_seconds || 0,
      destinations_count: (stream.destinations?.length || 0) + 1,
      timestamp: stream.telemetry_timestamp || new Date().toISOString(),
    },
  });
});

app.get('/api/streams/:id/telemetry/stream', (req, res) => {
  const stream = getAuthorizedStream(req.streamUser, readStreams(), req.params.id);
  if (!stream) return res.status(404).end();
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\\n\\n`);
  send({
    streamId: stream.id,
    status: stream.status,
    bitrate_kbps: stream.current_bitrate_kbps || 0,
    fps: stream.fps || 0,
    dropped_frames: stream.dropped_frames ?? null,
    cpu_usage_pct: stream.cpu_usage_pct ?? null,
    mem_usage_mb: stream.mem_usage_mb ?? null,
    health_status: stream.health_status || 'unknown',
    speed: stream.speed ?? null,
    output_time_seconds: stream.output_time_seconds ?? null,
    playback_delay_seconds: stream.playback_delay_seconds ?? null,
    video_mode: stream.video_mode ?? null,
    transcode_reason: stream.transcode_reason ?? null,
    cache_status: stream.cache_status ?? null,
    cache_fallback_reason: stream.cache_fallback_reason ?? null,
    cache_progress_pct: stream.cache_progress_pct ?? null,
    cache_bytes_downloaded: stream.cache_bytes_downloaded ?? null,
    cache_total_bytes: stream.cache_total_bytes ?? null,
    input_download_mbps: stream.input_download_mbps ?? null,
    cache_disk_total_bytes: stream.cache_disk_total_bytes ?? null,
    cache_disk_available_bytes: stream.cache_disk_available_bytes ?? null,
    cache_disk_used_bytes: stream.cache_disk_used_bytes ?? null,
    cache_used_bytes: stream.cache_used_bytes ?? null,
    cache_video_count: stream.cache_video_count ?? null,
    cached_video_width: stream.cached_video_width ?? null,
    cached_video_height: stream.cached_video_height ?? null,
    cached_video_codec: stream.cached_video_codec ?? null,
    reconnect_attempts: stream.reconnect_attempts ?? null,
    uptime_seconds: stream.uptime_seconds || 0,
    destinations_count: (stream.destinations?.length || 0) + 1,
    timestamp: stream.telemetry_timestamp || new Date().toISOString(),
  });
  const unsubscribe = subscribeToStreamTelemetry(stream.id, send);
  const keepAlive = setInterval(() => res.write(': keep-alive\\n\\n'), 15_000);
  req.on('close', () => {
    clearInterval(keepAlive);
    unsubscribe();
  });
});

// Unknown API paths must remain JSON and must never reach the SPA fallback.
app.use('/api', (req, res) => {
  return res.status(404).json({
    success: false,
    error: `API endpoint ${req.method} ${req.originalUrl} not found`,
  });
});

// Convert malformed JSON and other API middleware/route errors to JSON responses.
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (req.path === '/api' || req.path.startsWith('/api/')) {
    const status = Number(error.status || error.statusCode) || 500;
    return res.status(status).json({
      success: false,
      error: error.message || 'Internal API error',
      ...(typeof error.code === 'string' ? { code: error.code } : {}),
      ...(typeof error.missingColumn === 'string' ? { missingColumn: error.missingColumn } : {}),
      ...(Array.isArray(error.checkedColumns) ? { checkedColumns: error.checkedColumns } : {}),
      ...(typeof error.attemptedQuery === 'string' ? { attemptedQuery: error.attemptedQuery } : {}),
      ...(typeof error.streamStatus === 'string' ? { streamStatus: error.streamStatus } : {}),
      ...(typeof error.lastHeartbeat === 'string' ? { lastHeartbeat: error.lastHeartbeat } : {}),
      ...(error.requiresStop === true ? { requiresStop: true } : {}),
    });
  }
  return next(error);
});

// Serve built frontend assets; index.html is reserved for the explicit SPA route below.
app.use('/uploads', express.static(UPLOADS_DIR, { index: false, maxAge: '1d' }));
app.use(express.static(DIST_DIR, { index: false, maxAge: '1d' }));

app.get('*', (req, res, next) => {
  if (req.path === '/api' || req.path.startsWith('/api/')) {
    return res.status(404).json({ success: false, error: `API endpoint ${req.method} ${req.originalUrl} not found` });
  }
  if (req.path === '/health' || req.path === '/healthz') {
    return res.status(200).json({ status: 'healthy', ready: true, timestamp: new Date().toISOString() });
  }
  return res.sendFile(path.join(DIST_DIR, 'index.html'), (error) => {
    if (error) next(error);
  });
});

app.use((error, _req, res, _next) => {
  console.error('[HTTP Error]', error);
  const status = Number(error.status || error.statusCode) || 500;
  const code = error.code || 'INTERNAL_SERVER_ERROR';
  const payload = {
    success: false,
    error: error.message || 'Internal server error',
    code,
  };
  // Surface diagnostics for persistence errors (e.g. STREAM_SYNC_FAILED)
  // without exposing secrets such as stream keys or the service-role key.
  if (error.diagnostics) {
    payload.diagnostics = error.diagnostics;
  }
  return res.status(status).json(payload);
});

const connectedClients = new Set();
const websocketOriginAllowed = (origin) => !origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin);
const websocketHeartbeatIntervalMs = Math.max(
  10_000,
  Number.parseInt(process.env.WS_HEARTBEAT_INTERVAL_MS || '25000', 10) || 25_000,
);
const websocketOptions = {
  path: '/ws/sync',
  verifyClient: ({ origin }, callback) => {
    callback(websocketOriginAllowed(origin), websocketOriginAllowed(origin) ? undefined : 403, 'Origin not allowed');
  },
};

function sendInitialConfig(ws) {
  ws.send(JSON.stringify({
    type: 'INITIAL_CONFIG',
    payload: {
      paymentSettings: readPaymentSettings(),
      siteContent: readSiteContent(),
      timestamp: new Date().toISOString(),
    },
  }));
}

function handleWebSocketConnection(ws) {
  // Application traffic is sporadic while a stream is running. Ping clients
  // so an intermediary with an idle timeout cannot silently leave a stale
  // connection in the client reconnect loop.
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  connectedClients.add(ws);
  try {
    sendInitialConfig(ws);
  } catch (error) {
    console.warn('[WebSocket] Failed to send initial configuration:', error.message);
  }
  ws.on('close', () => connectedClients.delete(ws));
  ws.on('error', () => connectedClients.delete(ws));
}

const websocketHeartbeat = setInterval(() => {
  for (const ws of connectedClients) {
    if (ws.isAlive === false) {
      connectedClients.delete(ws);
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {
      connectedClients.delete(ws);
      ws.terminate();
    }
  }
}, websocketHeartbeatIntervalMs);
websocketHeartbeat.unref?.();

// Serve the public wss://<domain>/ws/sync upgrade on the same origin/port as Express.
const wss = new WebSocketServer({ server: apiServer, ...websocketOptions });
wss.on('connection', handleWebSocketConnection);

// Keep port 4001 available for existing direct/internal WebSocket clients.
const legacyWebSocketHttpServer = createServer();
const legacyWss = new WebSocketServer({ server: legacyWebSocketHttpServer, ...websocketOptions });
legacyWss.on('connection', handleWebSocketConnection);
const legacyWebSocketPort = Number(process.env.WS_PORT) || 4001;
legacyWebSocketHttpServer.listen(legacyWebSocketPort, () => {
  console.log(`[WebSocket] Compatibility listener on port ${legacyWebSocketPort} at /ws/sync`);
});

// Bridge real-time worker telemetry/status events back into this API gateway's
// local stream store so the dashboard reflects actual FFmpeg status ('live', 'reconnecting', 'ERROR', 'idle')
// and not just the enqueued 'starting' state. Worker nodes publish status changes to the
// shared Redis channel below; the API updates data/streams.json accordingly.
// This is intentionally Redis-optional: if Redis is unavailable the bridge is a no-op.
async function attachStreamStatusBridge() {
  let redisClient = null;
  try {
    ({ redisClient } = await import('./queue.js'));
  } catch (err) {
    console.warn('[Stream Status Bridge] queue module unavailable:', err?.message || err);
    return;
  }
  const sub = redisClient.duplicate();
  try {
    await sub.subscribe('stream-telemetry-events');
    // Track latest event time per stream to reject stale/out-of-order messages.
    const latestEventTime = new Map();
    const latestTelemetryWriteTime = new Map();
    const MAX_EVENT_AGE_MS = 30_000;
    const TELEMETRY_WRITE_INTERVAL_MS = 1000;

    sub.on('message', async (_channel, message) => {
      try {
        const payload = JSON.parse(message);
        if (!payload || typeof payload.streamId !== 'string') return;
        const streams = readStreams();
        const idx = streams.findIndex((s) => s.id === payload.streamId);
        if (idx === -1) return;
        const current = streams[idx];

        // Always reconcile from authoritative database (Supabase/local store) when Redis misses events.
        // This ensures the dashboard never stays stale after a Redis outage.
        const latestEventTs = latestEventTime.get(payload.streamId) || new Date(0).getTime();
        const eventTs = typeof payload.timestamp === 'string' ? new Date(payload.timestamp).getTime() : 0;
        if (eventTs > 0 && (eventTs <= latestEventTs || eventTs + MAX_EVENT_AGE_MS < Date.now())) {
          return;
        }

        // Never revive a stream that was explicitly stopped by a late worker event.
        if ((current.status === 'idle' || current.status === 'stopping' || current.status === 'stopped') && payload.status === 'live') return;

        if (eventTs > 0) latestEventTime.set(payload.streamId, eventTs);
        const nextStatus = payload.status || current.status;
        broadcastStreamTelemetry(payload.streamId, payload);
        const statusChanged = nextStatus !== current.status;
        const lastWriteAt = latestTelemetryWriteTime.get(payload.streamId) || 0;
        if (!statusChanged && Date.now() - lastWriteAt < TELEMETRY_WRITE_INTERVAL_MS) return;

        // Fail open if Redis cannot arbitrate: preserving the single-instance
        // write behavior is safer than dropping persistent status updates.
        if (!await shouldPersistStatusEvent(redisClient, payload.streamId, eventTs)) return;

        const next = {
          ...current,
          status: nextStatus,
          updated_at: new Date().toISOString(),
          current_bitrate_kbps: Number.isFinite(payload.bitrate_kbps) ? payload.bitrate_kbps : current.current_bitrate_kbps,
          fps: Number.isFinite(payload.fps) ? payload.fps : current.fps,
          dropped_frames: Number.isInteger(payload.dropped_frames) ? payload.dropped_frames : (current.dropped_frames || 0),
          cpu_usage_pct: Number.isFinite(payload.cpu_usage_pct) ? payload.cpu_usage_pct : current.cpu_usage_pct,
          mem_usage_mb: Number.isFinite(payload.mem_usage_mb) ? payload.mem_usage_mb : current.mem_usage_mb,
          health_status: typeof payload.health_status === 'string'
            ? payload.health_status
            : Number.isFinite(payload.dropped_frames) && payload.dropped_frames > 0
              ? 'warning'
              : current.health_status || 'unknown',
        };
        if (nextStatus === 'live' && current.status !== 'live') {
          next.last_started_at = new Date().toISOString();
        }
        for (const field of [
          'speed', 'output_time_seconds', 'playback_delay_seconds', 'video_mode', 'transcode_reason',
          'cache_status', 'cache_fallback_reason', 'cache_progress_pct', 'cache_bytes_downloaded', 'cache_total_bytes',
          'input_download_mbps', 'cache_disk_total_bytes', 'cache_disk_available_bytes',
          'cache_disk_used_bytes', 'cache_used_bytes', 'cache_video_count', 'cached_video_width',
          'cached_video_height', 'cached_video_codec', 'reconnect_attempts', 'uptime_seconds',
          'destinations_count',
        ]) {
          if (Object.hasOwn(payload, field)) next[field] = payload[field];
        }
        if (typeof payload.timestamp === 'string') next.telemetry_timestamp = payload.timestamp;

        if (nextStatus === 'live') {
          next.ffmpeg_pid = current.ffmpeg_pid || null;
        } else if (nextStatus === 'starting') {
          // Transitional state: preserve existing metrics and pid.
          next.ffmpeg_pid = current.ffmpeg_pid || null;
        } else if (nextStatus === 'reconnecting') {
          next.last_error = payload.last_error || null;
        } else if (nextStatus === 'ERROR' || nextStatus === 'failed') {
          next.status = 'failed';
          next.last_error = payload.last_error || null;
          next.ffmpeg_pid = null;
          next.current_bitrate_kbps = 0;
          next.fps = 0;
          next.cpu_usage_pct = 0;
          next.mem_usage_mb = 0;
        } else if (nextStatus === 'idle' || nextStatus === 'stopped') {
          next.status = nextStatus;
          next.ffmpeg_pid = null;
          next.current_bitrate_kbps = 0;
          next.fps = 0;
          next.cpu_usage_pct = 0;
          next.mem_usage_mb = 0;
        }

        streams[idx] = next;
        writeStreams(streams);
        latestTelemetryWriteTime.set(payload.streamId, Date.now());
      } catch { /* ignore malformed telemetry messages */ }
    });
    sub.on('error', () => {});
  } catch (err) {
    console.warn('[Stream Status Bridge] Redis unavailable:', err?.message || err);
  }
}

attachStreamStatusBridge().catch(() => {});

// Transitional catalog rows are reset only when old and not protected by a live
// worker lease. Redis failures fail closed so one API restart cannot stop peers.
void (async () => {
  try {
    const streams = readStreams();
    const staleStreams = await selectStaleStreamsForReset(streams, redisClient, { queue: streamQueue });
    if (!staleStreams.length) return;
    const staleIds = new Set(staleStreams.map((stream) => stream.id));
    const now = new Date().toISOString();
    for (const stream of streams) {
      if (!staleIds.has(stream.id)) continue;
      const staleStatus = String(stream.status).toLowerCase();
      stream.status = 'stopped';
      stream.ffmpeg_pid = null;
      stream.worker_node_id = null;
      stream.last_heartbeat = null;
      stream.last_error = `Stream was recovered from stale ${staleStatus} state: no worker process or active lease was found.`;
      stream.updated_at = now;
      stream.restarted_at = now;
    }
    writeStreams(streams);
    console.log(`[Boot] Reset ${staleStreams.length} stale transitional stream(s)`);
  } catch (err) {
    console.warn('[Boot] Failed to reset stale streams:', err?.message || err);
  }
})();

apiServer.listen(PORT, () => {
  console.log(`[API] Express server listening on port ${PORT}`);
  console.log(`[WebSocket] Public sync endpoint available at /ws/sync on port ${PORT}`);
});
