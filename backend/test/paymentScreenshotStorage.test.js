import assert from 'node:assert/strict';
import test from 'node:test';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import {
  createPaymentScreenshotS3Client,
  isPaymentScreenshotPublicUrl,
  uploadPaymentScreenshot,
} from '../paymentScreenshotStorage.js';

const env = {
  R2_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
  R2_ACCESS_KEY_ID: 'test-access-key',
  R2_SECRET_ACCESS_KEY: 'test-secret-key',
  R2_BUCKET_NAME: 'payment-evidence',
  R2_PUBLIC_DOMAIN: 'https://pub.example.r2.dev/',
};

const imageFile = (overrides = {}) => ({
  originalname: 'receipt image.png',
  mimetype: 'image/png',
  buffer: Buffer.from('mock-image-bytes'),
  ...overrides,
});

test('creates an S3 client for the Cloudflare R2 account with auto region and configured keys', async () => {
  const client = createPaymentScreenshotS3Client({
    endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
  });
  try {
    const [region, endpoint, credentials] = await Promise.all([
      client.config.region(),
      client.config.endpoint(),
      client.config.credentials(),
    ]);
    assert.equal(region, 'auto');
    assert.equal(endpoint.protocol, 'https:');
    assert.equal(endpoint.hostname, `${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`);
    assert.equal(credentials.accessKeyId, env.R2_ACCESS_KEY_ID);
    assert.equal(credentials.secretAccessKey, env.R2_SECRET_ACCESS_KEY);
  } finally {
    client.destroy();
  }
});

test('uploads payment screenshots to an R2 payments key and returns the full public URL', async () => {
  let clientOptions;
  let command;
  const result = await uploadPaymentScreenshot(imageFile({ originalname: '../receipt image.png' }), {
    env,
    now: () => 12345,
    id: () => 'unique-id',
    clientFactory: (options) => {
      clientOptions = options;
      return { send: async (value) => { command = value; } };
    },
  });

  assert.equal(clientOptions.endpoint, `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`);
  assert.deepEqual(clientOptions.credentials, {
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
  });
  assert.equal(clientOptions.bucket, 'payment-evidence');
  assert.match(result.objectKey, /^payments\/12345-unique-id-receipt_image\.png$/);
  assert.equal(result.publicUrl, `https://pub.example.r2.dev/${result.objectKey}`);
  assert.equal(isPaymentScreenshotPublicUrl(result.publicUrl, env), true);
  assert.ok(command instanceof PutObjectCommand);
  assert.deepEqual(command.input, {
    Bucket: 'payment-evidence',
    Key: result.objectKey,
    Body: Buffer.from('mock-image-bytes'),
    ContentType: 'image/png',
  });
});

test('accepts only HTTPS screenshot URLs under the configured payments public prefix', () => {
  assert.equal(isPaymentScreenshotPublicUrl('https://pub.example.r2.dev/payments/receipt.png', env), true);
  assert.equal(isPaymentScreenshotPublicUrl('/uploads/receipt.png', env), false);
  assert.equal(isPaymentScreenshotPublicUrl('data:image/png;base64,abc', env), false);
  assert.equal(isPaymentScreenshotPublicUrl('https://unrelated.example/payments/receipt.png', env), false);
  assert.equal(isPaymentScreenshotPublicUrl('https://pub.example.r2.dev/media/receipt.png', env), false);
});

test('supports the existing CLOUDFLARE_R2_* deployment environment names', async () => {
  const legacyEnv = {
    CLOUDFLARE_R2_ACCOUNT_ID: env.R2_ACCOUNT_ID,
    CLOUDFLARE_R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID,
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY,
    CLOUDFLARE_R2_BUCKET_NAME: env.R2_BUCKET_NAME,
    CLOUDFLARE_R2_PUBLIC_DOMAIN: env.R2_PUBLIC_DOMAIN,
  };
  const result = await uploadPaymentScreenshot(imageFile(), {
    env: legacyEnv,
    now: () => 1,
    id: () => 'legacy-env',
    clientFactory: () => ({ send: async () => {} }),
  });
  assert.equal(result.publicUrl, 'https://pub.example.r2.dev/payments/1-legacy-env-receipt_image.png');
});

test('rejects invalid screenshot files and missing storage configuration', async () => {
  await assert.rejects(uploadPaymentScreenshot(imageFile({ mimetype: 'text/plain' }), { env }), /must be a JPEG/);
  await assert.rejects(uploadPaymentScreenshot(imageFile({ buffer: Buffer.alloc(0) }), { env }), /empty or unavailable/);
  await assert.rejects(uploadPaymentScreenshot(imageFile(), { env: {} }), /not configured/);
});

test('reports R2 upload failures without exposing provider diagnostics', async () => {
  await assert.rejects(
    uploadPaymentScreenshot(imageFile(), {
      env,
      clientFactory: () => ({ send: async () => { throw new Error('secret signer detail'); } }),
    }),
    (error) => {
      assert.equal(error.message, 'Payment screenshot could not be uploaded to secure storage. Please try again.');
      assert.equal(error.code, 'PAYMENT_SCREENSHOT_STORAGE_FAILED');
      assert.doesNotMatch(error.message, /secret signer detail/);
      return true;
    },
  );
});
