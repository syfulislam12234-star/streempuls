import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { supabase, SUPABASE_ADMIN_CONFIGURED } from './supabase.js';
import { getTierConfig } from './planCatalog.js';
import { DATA_STORE, createStoredUser as createStoredUserRow, updateUser as updateUserRow, getUserByEmail, listUsers as listUsersRow, readJsonStore, writeJsonStore, verifyStoredPassword as verifyPasswordHash } from './dataStore.js';

const USERS_FILE = path.join(
  process.env.DATA_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data'),
  'users.json',
);

async function readLocalUsers() {
  if (DATA_STORE === 'supabase') throw new Error('users.json is unavailable when DATA_STORE=supabase.');
  try {
    const users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    return Array.isArray(users) ? users : [];
  } catch {
    return [];
  }
}

/** Fetch profile rows used for custom-auth sessions from Supabase. */
export async function fetchUsersFromSupabase() {
  if (DATA_STORE === 'json' && process.env.DATA_STORE !== 'supabase') return readLocalUsers();
  if (!SUPABASE_ADMIN_CONFIGURED) throw new Error('Supabase user storage is not configured.');
  let databaseUsers = [];
  if (SUPABASE_ADMIN_CONFIGURED) {
    try {
      const { data, error } = await supabase.from('profiles').select('*');
      if (error) throw error;
      if (Array.isArray(data)) databaseUsers = data;
    } catch (error) {
      console.error('[Supabase] Failed to fetch profiles for authentication:', error);
      throw new Error('Unable to verify the authentication session.', { cause: error });
    }
  }

  return databaseUsers;
}

export async function readUsers() {
  if (DATA_STORE === 'supabase' || process.env.DATA_STORE?.trim().toLowerCase() === 'supabase') {
    throw new Error('users.json is unavailable when DATA_STORE=supabase.');
  }
  return readLocalUsers();
}

export function writeUsers(users) {
  if (DATA_STORE === 'supabase' || process.env.DATA_STORE?.trim().toLowerCase() === 'supabase') throw new Error('users.json is unavailable when DATA_STORE=supabase.');
  writeJsonStore(path.dirname(USERS_FILE), USERS_FILE, users);
}

export async function createStoredUser(user, database = supabase, mode = DATA_STORE) {
  if (mode === 'supabase' && Object.hasOwn(user || {}, 'password')) throw new TypeError('Plaintext passwords may not be stored.');
  return createStoredUserRow(database, path.dirname(USERS_FILE), USERS_FILE, user, mode);
}

export async function listStoredUsers(database = supabase, mode = DATA_STORE, filePath = USERS_FILE) {
  return listUsersRow(database, filePath, mode);
}

export async function saveUser(user, database = supabase, mode = DATA_STORE, expected = {}) {
  if (mode === 'supabase' && Object.hasOwn(user || {}, 'password')) throw new TypeError('Plaintext passwords may not be stored.');
  return updateUserRow(database, path.dirname(USERS_FILE), USERS_FILE, user.id, user, {
    mode,
    expectedVersion: expected.version,
    expectedUpdatedAt: expected.updated_at,
  });
}

export async function verifyStoredPassword(user, password, options = {}) {
  return verifyPasswordHash(user, password, options);
}

export async function getStoredUserByEmail(email, database = supabase, mode = DATA_STORE, filePath = USERS_FILE) {
  return getUserByEmail(database, filePath, email, mode);
}

export async function getStoredUserById(userId, database = supabase, mode = DATA_STORE, filePath = USERS_FILE) {
  const { getUserById } = await import('./dataStore.js');
  return getUserById(database, filePath, userId, mode);
}

/** Persist custom-auth credentials and profile data in public.profiles. */
export async function upsertUserToSupabase(user, database = supabase) {
  const requiredFields = ['id', 'email', 'password_hash', 'auth_token_hash'];
  const missingFields = requiredFields.filter((field) =>
    typeof user?.[field] !== 'string' || user[field].trim().length === 0,
  );
  if (missingFields.length > 0) {
    throw new TypeError(`Cannot sync user: required fields are missing (${missingFields.join(', ')}).`);
  }

  const role = user.role === 'admin' || user.role === 'super_admin' ? user.role : 'user';
  const subscriptionTier = typeof user.subscription_tier === 'string' ? user.subscription_tier : 'free';
  const now = new Date().toISOString();
  const payload = {
    id: user.id.trim(),
    email: user.email.trim().toLowerCase(),
    full_name: typeof user.full_name === 'string' && user.full_name.trim() ? user.full_name.trim() : user.email.trim().split('@')[0],
    role,
    subscription_tier: subscriptionTier,
    plan_tier: typeof user.plan_tier === 'string' ? user.plan_tier : subscriptionTier,
    subscription_status: typeof user.subscription_status === 'string' ? user.subscription_status : 'unpaid',
    free_plan_claimed: user.free_plan_claimed === true,
    free_seconds_used: Math.max(0, Number(user.free_seconds_used) || 0),
    channel_limit: user.channel_limit ?? 1,
    video_limit: user.video_limit ?? 1,
    duration_days: user.duration_days ?? 3,
    max_stream_seconds: user.max_stream_seconds ?? null,
    max_height: user.max_height ?? null,
    max_bitrate_kbps: user.max_bitrate_kbps ?? getTierConfig(subscriptionTier).max_bitrate_kbps ?? 4500,
    storage_limit_gb: user.storage_limit_gb ?? null,
    hour_limit: user.hour_limit ?? 10,
    has_watermark: user.has_watermark ?? true,
    is_brand_free: user.is_brand_free ?? false,
    price_bdt: user.price_bdt ?? 0,
    paid_plan_tier: user.paid_plan_tier ?? null,
    paid_plan_expires_at: user.paid_plan_expires_at ?? null,
    password_hash: user.password_hash,
    password_salt: user.password_salt ?? null,
    auth_token_hash: user.auth_token_hash,
    expires_at: user.expires_at ?? null,
    referral_code: user.referral_code ?? null,
    referred_by_code: user.referred_by_code ?? null,
    reward_credits_bdt: user.reward_credits_bdt ?? 0,
    trial_days_bonus: user.trial_days_bonus ?? 0,
    created_at: user.created_at || now,
    updated_at: user.updated_at || now,
  };

  try {
    const { error } = await database.from('profiles').upsert(payload, { onConflict: 'id' });
    if (error) throw error;
  } catch (error) {
    // Log the original PostgREST/PostgreSQL error object intact for diagnosis;
    // keep the response returned to the browser free of database internals.
    console.error('[Supabase] Failed to persist user profile; exact Supabase error object follows:');
    console.error(error);
    throw new Error('Unable to save the account profile to Supabase. Please try again later.', { cause: error });
  }
}

/** Resolve a legacy Bearer token against locally persisted user data. */
export function authenticateBearerToken(authorization, users) {
  const match = typeof authorization === 'string'
    ? authorization.match(/^Bearer\s+([^\s]+)$/i)
    : null;
  if (!match) return null;

  const presentedHash = createHash('sha256').update(match[1]).digest();
  return (Array.isArray(users) ? users : []).find((user) => {
    if (typeof user?.auth_token_hash !== 'string' || !/^[a-f\d]{64}$/i.test(user.auth_token_hash)) return false;
    return timingSafeEqual(presentedHash, Buffer.from(user.auth_token_hash, 'hex'));
  }) || null;
};

function extractBearerToken(authorization) {
  const match = typeof authorization === 'string'
    ? authorization.match(/^Bearer\s+([^\s]+)$/i)
    : null;
  return match?.[1] || null;
}

/**
 * Resolve a browser Supabase access token to its authoritative profile.
 * The Auth user ID, rather than a request-body user ID, is the ownership key.
 */
export async function fetchSupabaseProfileForBearerToken(authorization, client = supabase) {
  const accessToken = extractBearerToken(authorization);
  if (!accessToken) return null;

  const { data: authData, error: authError } = await client.auth.getUser(accessToken);
  if (authError || !authData.user?.id) {
    console.warn('[Auth] getUser failed:', authError?.message || 'no user');
    return null;
  }

  const { data: profile, error: profileError } = await client
    .from('profiles')
    .select('*')
    .eq('id', authData.user.id)
    .maybeSingle();
  if (profileError) throw profileError;
  if (!profile) console.warn('[Auth] No profiles row for auth user id', authData.user.id);
  return profile || null;
}

/** Check if a user has admin role. */
export function isStreamAdmin(user) {
  return user?.role === 'admin' || user?.role === 'super_admin';
};

/** Ownerless legacy records are visible only to an authenticated administrator. */
export function canAccessStream(user, stream) {
  if (!user || !stream) return false;
  if (isStreamAdmin(user)) return true;
  return typeof stream.user_id === 'string'
    && stream.user_id.length > 0
    && stream.user_id === user.id;
};

/** Get accessible streams for a user. */
export function getAccessibleStreams(user, streams) {
  return (Array.isArray(streams) ? streams : []).filter((stream) => canAccessStream(user, stream));
};

/**
 * Express middleware factory, injectable for tests without starting the API
 * listener. Configured deployments authenticate browser sessions through
 * Supabase Auth; the legacy store remains available only without Supabase.
 */
export function createStreamAuthMiddleware(getUsers = fetchUsersFromSupabase, {
  useSupabaseAuth = SUPABASE_ADMIN_CONFIGURED,
  getSupabaseProfile = fetchSupabaseProfileForBearerToken,
} = {}) {
  let legacyAuthWarningLogged = false;
  return async (req, res, next) => {
    const authenticate = (users) => {
      const user = authenticateBearerToken(req.get('authorization'), users);
      if (!user) return res.status(401).json({ success: false, error: 'Authentication required.' });
      req.streamUser = user;
      return next();
    };

    try {
      if (useSupabaseAuth) {
        const user = await getSupabaseProfile(req.get('authorization'));
        if (!user) return res.status(401).json({ success: false, error: 'Authentication required.' });
        req.streamUser = user;
        return next();
      }
      if (!legacyAuthWarningLogged) {
        legacyAuthWarningLogged = true;
        console.warn('[Auth] Supabase Auth is not configured; legacy token auth is active.');
      }
      const users = getUsers();
      return users && typeof users.then === 'function'
        ? users.then(authenticate).catch(next)
        : authenticate(users);
    } catch (error) {
      return next(error);
    }
  };
};

/** Return null for absent/foreign records so callers can respond with a non-enumerating 404. */
export function getAuthorizedStream(user, streams, streamId) {
  const stream = (Array.isArray(streams) ? streams : []).find((candidate) => candidate.id === streamId);
  return canAccessStream(user, stream) ? stream : null;
}
