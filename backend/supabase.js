/**
 * Supabase Admin Client
 * Uses SUPABASE_SERVICE_ROLE_KEY for trusted backend operations,
 * worker telemetry updates, and administrative overrides.
 * Seamlessly integrates with the modular storage provider adapter architecture.
 */
import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
import {
  storageProvider,
  getPublicStorageUrl as getProviderPublicUrl,
  getSignedStorageUrl as getProviderSignedUrl,
  SUPABASE_STORAGE_BUCKET,
  STORAGE_PROVIDER,
} from './storage.js';

dotenv.config();

const supabaseUrl = process.env.SUPABASE_URL?.trim();
// This is intentionally the backend-only service-role secret, never the
// browser anon/publishable key. The client is used for trusted API/worker
// writes and bypasses RLS according to the database grants.
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

function isServiceRoleKey(key) {
  if (typeof key !== 'string' || !key) return false;
  // New Supabase secret keys are opaque; legacy service-role keys are JWTs.
  if (key.startsWith('sb_secret_')) return true;
  const payload = key.split('.')[1];
  if (!payload) return false;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')).role === 'service_role';
  } catch {
    return false;
  }
}

export const SUPABASE_ADMIN_CONFIGURED = Boolean(supabaseUrl && isServiceRoleKey(supabaseServiceKey));

if (!SUPABASE_ADMIN_CONFIGURED) {
  console.warn('[Supabase Warning] A valid SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for trusted backend operations.');
}

export const supabase = createClient(supabaseUrl || 'https://placeholder.supabase.co', supabaseServiceKey || 'placeholder_key', {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
  },
  realtime: {
    transport: typeof globalThis.WebSocket !== 'undefined' ? globalThis.WebSocket : undefined,
    timeout: 30000,
    heartbeatIntervalMs: 15000,
  },
});

export { SUPABASE_STORAGE_BUCKET, STORAGE_PROVIDER };

/**
 * Retrieves the public URL of an asset stored via the active modular storage provider.
 * Defaults to Supabase Storage ('stream-assets') with R2 S3-compatibility fallback.
 * @param {string} fileName 
 * @returns {string} Public URL
 */
export function getPublicStorageUrl(fileName) {
  return getProviderPublicUrl(fileName);
}

/**
 * Creates a signed URL for an asset with custom expiration.
 * @param {string} fileName
 * @param {number} expiresInSeconds
 * @returns {Promise<string>} Signed URL
 */
export async function getSignedStorageUrl(fileName, expiresInSeconds = 86400) {
  return getProviderSignedUrl(fileName, expiresInSeconds);
}
