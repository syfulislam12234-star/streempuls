#!/usr/bin/env node
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { ASSET_COLUMNS, assetToDatabase, streamToInsertPayload } from '../dataStore.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(HERE, '../../data'));
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BCRYPT_PATTERN = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error(`Unable to read ${file}: ${error.message}`, { cause: error });
  }
}

function hasValidPasswordHash(user) {
  if (typeof user?.password_hash !== 'string') return false;
  if (BCRYPT_PATTERN.test(user.password_hash)) return true;
  return /^[a-f\d]{128}$/i.test(user.password_hash)
    && typeof user.password_salt === 'string' && user.password_salt.length > 0;
}

export function safeUserRow(user) {
  const row = { ...user };
  delete row.password;
  if (hasValidPasswordHash(user)) {
    row.needs_password_reset = user.needs_password_reset === true;
  } else {
    row.password_hash = null;
    row.password_salt = null;
    row.needs_password_reset = true;
  }
  return row;
}

function onlyKeys(value, keys) {
  return Object.fromEntries(keys.filter((key) => value[key] !== undefined).map((key) => [key, value[key]]));
}

function notificationRow(row) {
  const result = { ...row };
  if (typeof result.id === 'string' && !UUID_PATTERN.test(result.id)) {
    result.legacy_id = result.legacy_id || result.id;
    delete result.id;
  }
  if (!result.id && !result.legacy_id) {
    result.legacy_id = createHash('sha256').update(JSON.stringify(row)).digest('hex');
  }
  return result;
}

async function upsertRows(database, table, rows, conflict) {
  let inserted = 0;
  for (const row of rows) {
    const { error } = await database.from(table).upsert(row, { onConflict: conflict });
    if (error) throw new Error(`Failed importing ${table} row (${conflict}): ${error.message || error}`, { cause: error });
    inserted += 1;
  }
  return inserted;
}

export async function importJsonData({ database, dataDir = DATA_DIR, dryRun = false, logger = console } = {}) {
  if (!database) throw new TypeError('A Supabase database client is required.');
  const summary = { dryRun, imported: {}, passwordResetRequired: [], errors: [] };
  const users = readJson(path.join(dataDir, 'users.json'), []);
  const streams = readJson(path.join(dataDir, 'streams.json'), []);
  const assets = readJson(path.join(dataDir, 'uploaded_assets.json'), []);
  const notifications = readJson(path.join(dataDir, 'notifications.json'), []);
  const payment = readJson(path.join(dataDir, 'payment_settings.json'), {});
  const site = readJson(path.join(dataDir, 'site_content.json'), {});
  for (const [name, value] of Object.entries({ users, streams, assets, notifications })) {
    if (!Array.isArray(value)) throw new TypeError(`${name}.json must contain a JSON array.`);
  }

  const safeUsers = users.map((user) => {
    if (!hasValidPasswordHash(user)) summary.passwordResetRequired.push({ id: user.id || null, email: user.email || null });
    const row = safeUserRow(user);
    if (!row.auth_token_hash) row.auth_token_hash = null;
    return row;
  });
  const userColumns = [
    'id', 'email', 'full_name', 'role', 'subscription_tier', 'plan_tier', 'subscription_status',
    'channel_limit', 'video_limit', 'duration_days', 'hour_limit', 'max_stream_seconds', 'storage_limit_gb',
    'max_height', 'max_bitrate_kbps', 'has_watermark', 'is_brand_free', 'price_bdt', 'expires_at',
    'referral_code', 'referred_by_code', 'reward_credits_bdt', 'trial_days_bonus', 'password_hash',
    'password_salt', 'auth_token_hash', 'needs_password_reset', 'free_plan_claimed', 'free_seconds_used',
    'created_at', 'updated_at', 'version',
  ];
  const referencedUserIds = new Set(safeUsers.map((user) => user.id).filter(Boolean));
  const importableStreams = streams.filter((stream) => referencedUserIds.has(stream.user_id));
  const skippedStreams = streams.length - importableStreams.length;
  if (skippedStreams) logger.warn?.(`[JSON import] Skipped ${skippedStreams} stream(s) whose owner is not present in the imported user set.`);
  const operations = [
    ['profiles', safeUsers.map((row) => onlyKeys(row, userColumns)), 'id'],
    ['streams', importableStreams.map((row) => streamToInsertPayload(row)), 'id'],
    ['uploaded_assets', assets.map((row) => onlyKeys(assetToDatabase(row), ASSET_COLUMNS)), 'key'],
  ];
  const notificationRows = notifications.map(notificationRow);
  const paymentRow = payment && typeof payment === 'object' && Object.keys(payment).length
    ? [{ ...onlyKeys(payment, ['bkash_personal', 'bkash_merchant', 'nagad_personal', 'nagad_merchant', 'rocket_personal', 'rocket_merchant', 'whatsapp_number']), key: 'primary' }]
    : [];
  const sitePayload = site && typeof site === 'object'
    ? {
      key: 'primary', site_content: site,
      youtube_url: site.youtube_url || '', facebook_url: site.facebook_url || '',
      telegram_url: site.telegram_url || '',
      whatsapp_number: site.support_whatsapp || '', terms_notice: site.terms_of_service || '',
      aup_notice: site.acceptable_use_policy || '', privacy_notice: site.privacy_policy || '',
      updated_at: site.last_updated || new Date().toISOString(),
    }
    : null;
  const uuidNotifications = notificationRows.filter((row) => row.id);
  const legacyNotifications = notificationRows.filter((row) => !row.id);
  operations.push(['notifications', uuidNotifications, 'id']);
  operations.push(['notifications', legacyNotifications, 'user_id,legacy_id']);
  operations.push(['payment_gateway_settings', paymentRow, 'key']);
  operations.push(['platform_settings', sitePayload ? [sitePayload] : [], 'key']);
  for (const [table, rows, conflict] of operations) {
    summary.imported[table] = (summary.imported[table] || 0) + rows.length;
    if (!dryRun && rows.length) await upsertRows(database, table, rows, conflict);
  }
  const destinations = importableStreams.flatMap((stream) => (Array.isArray(stream.destinations) ? stream.destinations : [])
    .map((destination) => ({
      stream_id: stream.id,
      platform: destination.platform,
      destination_label: destination.label,
      rtmp_server_url: destination.rtmpServerUrl,
      stream_key: destination.streamKey,
      is_enabled: destination.isEnabled,
    })));
  summary.imported.stream_destinations = destinations.length;
  if (!dryRun && destinations.length) {
    // Destinations do not have a guaranteed stable JSON ID; replace the
    // per-stream set with deterministic idempotent deletes followed by inserts.
    for (const stream of importableStreams) {
      const { error: deleteError } = await database.from('stream_destinations').delete().eq('stream_id', stream.id);
      if (deleteError) throw new Error(`Failed clearing destinations for stream ${stream.id}: ${deleteError.message}`);
      const rows = destinations.filter((row) => row.stream_id === stream.id);
      if (rows.length) {
        const { error } = await database.from('stream_destinations').insert(rows);
        if (error) throw new Error(`Failed importing destinations for stream ${stream.id}: ${error.message}`);
      }
    }
  }
  logger.info?.(`[JSON import] ${dryRun ? 'Dry run' : 'Import'} summary: ${JSON.stringify(summary)}`);
  if (summary.passwordResetRequired.length) {
    logger.warn?.(`[JSON import] Password reset required for: ${summary.passwordResetRequired.map((user) => user.email || user.id || '(unknown user)').join(', ')}`);
  }
  return summary;
}

export async function runCli(argv = process.argv.slice(2), env = process.env) {
  const dryRun = argv.includes('--dry-run');
  const dataArg = argv.find((arg) => arg.startsWith('--data-dir='));
  const dataDir = dataArg ? path.resolve(dataArg.slice('--data-dir='.length)) : DATA_DIR;
  if (!dryRun && !env.SUPABASE_URL?.trim()) throw new Error('SUPABASE_URL is required.');
  if (!dryRun && !env.SUPABASE_SERVICE_ROLE_KEY?.trim()) throw new Error('SUPABASE_SERVICE_ROLE_KEY is required.');
  const database = dryRun ? { from() { throw new Error('Dry-run attempted a database write.'); } }
    : createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  return importJsonData({ database, dataDir, dryRun });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((error) => {
    console.error(`[JSON import] ${error.message}`);
    process.exitCode = 1;
  });
}