import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const MAX_SCREENSHOT_BYTES = 20 * 1024 * 1024;
let cachedClient;
let cachedClientIdentity;

function getR2Settings(env) {
  const accountId = env.R2_ACCOUNT_ID?.trim() || env.CLOUDFLARE_R2_ACCOUNT_ID?.trim();
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim() || env.CLOUDFLARE_R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim() || env.CLOUDFLARE_R2_SECRET_ACCESS_KEY?.trim();
  const bucket = env.R2_BUCKET_NAME?.trim()
    || env.CLOUDFLARE_R2_BUCKET_NAME?.trim()
    || env.CLOUDFLARE_R2_BUCKET?.trim();
  const publicDomain = env.R2_PUBLIC_DOMAIN?.trim() || env.CLOUDFLARE_R2_PUBLIC_DOMAIN?.trim();
  const missing = [
    ['account ID', accountId],
    ['access key ID', accessKeyId],
    ['secret access key', secretAccessKey],
    ['bucket name', bucket],
    ['public domain', publicDomain],
  ].filter(([, value]) => !value).map(([name]) => name);
  if (missing.length) {
    throw new Error(`Payment screenshot storage is not configured: missing ${missing.join(', ')}.`);
  }

  const endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
  let publicBase;
  try {
    publicBase = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(publicDomain) ? publicDomain : `https://${publicDomain}`);
  } catch {
    throw new Error('Payment screenshot storage public domain is invalid.');
  }
  if (publicBase.protocol !== 'https:' || publicBase.username || publicBase.password || publicBase.search || publicBase.hash) {
    throw new Error('Payment screenshot storage public domain must be a public HTTPS origin or path.');
  }

  return {
    endpoint,
    credentials: { accessKeyId, secretAccessKey },
    bucket,
    publicBase: publicBase.toString().replace(/\/+$/, ''),
  };
}

function sanitizeFilename(originalname) {
  const basename = path.posix.basename(String(originalname || 'payment-screenshot'));
  const clean = basename.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').slice(-120);
  return clean || 'payment-screenshot';
}

export function createPaymentScreenshotS3Client(settings) {
  return new S3Client({
    region: 'auto',
    endpoint: settings.endpoint,
    credentials: settings.credentials,
    forcePathStyle: true,
  });
}

function getSharedClient(settings) {
  const identity = `${settings.endpoint}:${settings.bucket}:${settings.credentials.accessKeyId}`;
  if (!cachedClient || cachedClientIdentity !== identity) {
    cachedClient?.destroy();
    cachedClient = createPaymentScreenshotS3Client(settings);
    cachedClientIdentity = identity;
  }
  return cachedClient;
}

/** Upload a multer memory-storage screenshot into the configured R2 payments/ prefix. */
export async function uploadPaymentScreenshot(file, {
  env = process.env,
  clientFactory,
  now = Date.now,
  id = randomUUID,
} = {}) {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    throw new Error('Payment screenshot file is empty or unavailable.');
  }
  if (file.buffer.length > MAX_SCREENSHOT_BYTES) {
    throw new Error('Payment screenshot exceeds the 20 MB limit.');
  }
  if (typeof file.mimetype !== 'string' || !/^image\/(?:jpeg|png|webp|gif)$/i.test(file.mimetype)) {
    throw new Error('Payment screenshot must be a JPEG, PNG, WebP, or GIF image.');
  }

  const settings = getR2Settings(env);
  const objectKey = `payments/${now()}-${id()}-${sanitizeFilename(file.originalname)}`;
  const client = clientFactory ? clientFactory(settings) : getSharedClient(settings);
  try {
    await client.send(new PutObjectCommand({
      Bucket: settings.bucket,
      Key: objectKey,
      Body: file.buffer,
      ContentType: file.mimetype,
    }));
  } catch (error) {
    const storageError = new Error('Payment screenshot could not be uploaded to secure storage. Please try again.');
    storageError.code = 'PAYMENT_SCREENSHOT_STORAGE_FAILED';
    storageError.cause = error;
    throw storageError;
  }

  const publicUrl = `${settings.publicBase}/${objectKey}`;
  if (!isPaymentScreenshotPublicUrl(publicUrl, env)) {
    throw new Error('Payment screenshot URL could not be verified after upload. Please try again.');
  }

  return {
    objectKey,
    publicUrl,
  };
}

/** Ensure a submitted screenshot reference is an HTTPS URL under this R2 public domain. */
export function isPaymentScreenshotPublicUrl(value, env = process.env) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const settings = getR2Settings(env);
    const expected = new URL(settings.publicBase);
    const actual = new URL(value);
    const basePath = expected.pathname.replace(/\/+$/, '');
    const expectedPrefix = `${basePath}/payments/`;
    return actual.protocol === 'https:'
      && actual.origin === expected.origin
      && actual.pathname.startsWith(expectedPrefix)
      && !actual.username
      && !actual.password;
  } catch {
    return false;
  }
}
