import fs from 'node:fs';
import bcrypt from 'bcryptjs';
import dotenv from 'dotenv';
import { scryptSync, timingSafeEqual } from 'node:crypto';

// Load backend environment before capturing the store mode. Importing
// supabase.js elsewhere is not sufficient: sibling ESM dependencies may be
// evaluated before its dotenv.config() call.
dotenv.config();

export const DATA_STORE = process.env.DATA_STORE === 'supabase' ? 'supabase' : 'json';

export async function listUsers(database, filePath, mode = DATA_STORE) {
  if (mode === 'json') {
    const users = readJsonStore(filePath, []);
    return Array.isArray(users) ? users : [];
  }
  const { data, error } = await database.from('profiles').select('*');
  if (error) throw error;
  return data || [];
}

function assertHashedPassword(user) {
  if (typeof user?.password_hash !== 'string' || !/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(user.password_hash)) {
    throw new TypeError('A bcrypt password_hash is required; plaintext passwords are not accepted.');
  }
  if (Object.hasOwn(user, 'password')) throw new TypeError('Plaintext passwords may not be stored.');
}

export async function verifyStoredPassword(user, password, { mode = DATA_STORE } = {}) {
  const hash = user?.password_hash;
  const bcryptHash = typeof hash === 'string' && /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(hash);
  const scryptHash = typeof hash === 'string' && /^[a-f\d]{128}$/i.test(hash)
    && typeof user?.password_salt === 'string' && user.password_salt.length > 0;
  if (mode === 'supabase' && (user?.needs_password_reset === true || (!bcryptHash && !scryptHash))) return 'reset-required';
  if (bcryptHash) {
    try { return await bcrypt.compare(password, hash) ? 'valid' : 'invalid'; } catch { return 'invalid'; }
  }
  if (scryptHash) {
    try {
      const expected = Buffer.from(hash, 'hex');
      const actual = scryptSync(password, user.password_salt, 64);
      return expected.length === actual.length && timingSafeEqual(expected, actual) ? 'valid' : 'invalid';
    } catch { return 'invalid'; }
  }
  return mode === 'supabase' ? 'reset-required' : 'invalid';
}

export async function createStoredUser(database, dataDir, filePath, user, mode = DATA_STORE) {
  return createUser(database, dataDir, filePath, user, mode);
}

export async function getUserByEmail(database, filePath, email, mode = DATA_STORE) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (mode === 'json') return (await listUsers(database, filePath, mode))
    .find((user) => String(user.email || '').trim().toLowerCase() === normalizedEmail) || null;
  const { data, error } = await database.from('profiles').select('*').eq('email', normalizedEmail).maybeSingle();
  if (error) throw error;
  return data || null;
}

export async function getStoredUserByEmail(database, filePath, email, mode = DATA_STORE) {
  return getUserByEmail(database, filePath, email, mode);
}

export async function findUserByEmail(database, filePath, email, mode = DATA_STORE) {
  return getUserByEmail(database, filePath, email, mode);
}

export async function insertUser(database, dataDir, filePath, user, mode = DATA_STORE) {
  return createUser(database, dataDir, filePath, user, mode);
}

export async function getUserById(database, filePath, userId, mode = DATA_STORE) {
  if (mode === 'json') return (await listUsers(database, filePath, mode)).find((user) => user.id === userId) || null;
  const { data, error } = await database.from('profiles').select('*').eq('id', userId).maybeSingle();
  if (error) throw error;
  return data || null;
}

export async function createUser(database, dataDir, filePath, user, mode = DATA_STORE) {
  assertHashedPassword(user);
  if (mode === 'json') {
    const users = await listUsers(database, filePath, mode);
    if (users.some((row) => String(row.email || '').trim().toLowerCase() === user.email.toLowerCase())) return null;
    users.unshift(user);
    writeJsonStore(dataDir, filePath, users);
    return user;
  }
  const payload = Object.fromEntries(Object.entries({ ...user, needs_password_reset: false, version: 1 })
    .filter(([key]) => key !== 'password'));
  const insert = (values) => database.from('profiles').insert(values);
  let result = await insert(payload).maybeSingle();
  if (result.error && payload.storage_limit_gb !== undefined
    && /storage_limit_gb/i.test(`${result.error.message || ''} ${result.error.details || ''} ${result.error.code || ''}`)) {
    const { storage_limit_gb, ...compatiblePayload } = payload;
    result = await insert(compatiblePayload).maybeSingle();
  }
  const { data, error } = result;
  if (error?.code === '23505') return null;
  if (error) throw error;
  return data;
}

export async function updateUser(database, dataDir, filePath, userId, patch, {
  mode = DATA_STORE, expectedUpdatedAt, expectedVersion,
} = {}) {
  if (mode === 'json') {
    if (Object.hasOwn(patch || {}, 'password')) throw new TypeError('Plaintext passwords may not be stored.');
    if (Object.hasOwn(patch || {}, 'password_hash')) assertHashedPassword({ password_hash: patch.password_hash });
    const users = await listUsers(database, filePath, mode);
    const index = users.findIndex((row) => row.id === userId);
    if (index < 0 || (expectedUpdatedAt !== undefined && users[index].updated_at !== expectedUpdatedAt)) return null;
    users[index] = { ...users[index], ...patch, id: users[index].id };
    writeJsonStore(dataDir, filePath, users);
    return users[index];
  }
  if (Object.hasOwn(patch || {}, 'password')) throw new TypeError('Plaintext passwords may not be stored.');
  if (Object.hasOwn(patch || {}, 'password_hash')) {
    assertHashedPassword({ password_hash: patch.password_hash });
  }
  const payload = { ...patch };
  if (expectedVersion !== undefined) payload.version = expectedVersion + 1;
  else if (expectedUpdatedAt !== undefined) payload.updated_at = new Date().toISOString();
  let query = database.from('profiles').update(payload).eq('id', userId);
  if (expectedVersion !== undefined) query = query.eq('version', expectedVersion);
  else if (expectedUpdatedAt !== undefined) query = query.eq('updated_at', expectedUpdatedAt);
  else return null;
  const updateQuery = query;
  const { data, error } = await updateQuery;
  if (error) throw error;
  if (Array.isArray(data)) return data[0] || null;
  if (data) return data;
  // PostgREST returns no row data without a returning select. Re-read only
  // the same version predicate to distinguish a successful update from a CAS miss.
  if (expectedUpdatedAt !== undefined) {
    let check = database.from('profiles').select('*').eq('id', userId);
    check = check.eq('updated_at', expectedUpdatedAt);
    const verification = await check.maybeSingle();
    if (verification.error) throw verification.error;
    return verification.data || null;
  }
  return null;
}

export const STREAM_UI_FIELDS = Object.freeze([
  'title', 'description', 'category', 'visibility', 'scheduled_for',
  'orientation', 'audience', 'thumbnail_url',
]);

const STREAM_RUNTIME_FIELDS = Object.freeze([
  'status', 'ffmpeg_pid', 'worker_node_id', 'last_heartbeat', 'uptime_seconds',
  'current_bitrate_kbps', 'fps', 'cpu_usage_pct', 'mem_usage_mb', 'last_error',
  'logs', 'last_started_at', 'last_stopped_at', 'normalized', 'normalization_status',
  'normalized_object_key', 'normalization_error', 'preprocess_profile', 'created_at', 'updated_at',
  'video_url', 'stream_key', 'rtmp_server_url', 'is_looping', 'direct_copy_mode',
]);

export function streamFromDatabase(row) {
  if (!row) return null;
  const { ui_metadata: uiMetadata, ...runtime } = row;
  // Runtime columns are authoritative. Keep legacy or malformed metadata from
  // overriding status/process ownership with stale dashboard state.
  return { ...(uiMetadata && typeof uiMetadata === 'object' ? uiMetadata : {}), ...runtime };
}

export function streamToDatabase(stream) {
  const payload = {};
  for (const field of STREAM_RUNTIME_FIELDS) {
    if (Object.hasOwn(stream, field) && stream[field] !== undefined) payload[field] = stream[field];
  }
  const metadata = {};
  for (const field of STREAM_UI_FIELDS) {
    if (Object.hasOwn(stream, field) && stream[field] !== undefined) metadata[field] = stream[field];
  }
  payload.ui_metadata = metadata;
  return payload;
}

export function streamToInsertPayload(stream) {
  const payload = { id: stream.id, user_id: stream.user_id, ...streamToDatabase(stream) };
  delete payload.destinations;
  return payload;
}

export function streamToRuntimePatch(patch = {}) {
  const payload = {};
  for (const field of STREAM_RUNTIME_FIELDS) {
    if (Object.hasOwn(patch, field) && patch[field] !== undefined) payload[field] = patch[field];
  }
  const metadata = {};
  for (const field of STREAM_UI_FIELDS) {
    if (Object.hasOwn(patch, field) && patch[field] !== undefined) metadata[field] = patch[field];
  }
  if (Object.keys(metadata).length) payload.ui_metadata = metadata;
  return payload;
}

export async function transitionStreamStatus(database, dataDir, filePath, streamId, ownerId, fromStatuses, status, patch = {}, mode = DATA_STORE) {
  const current = await getStream(database, filePath, streamId, mode, ownerId);
  if (!current || !fromStatuses.includes(current.status)) return null;
  const nextPatch = { ...patch, status };
  if (mode === 'json') {
    return updateStream(database, dataDir, filePath, streamId, ownerId, nextPatch, {
      mode, expectedStatus: current.status, expectedUpdatedAt: current.updated_at,
    });
  }
  if (mode === 'supabase') {
    const { buildStreamRuntimePatch } = await import('./streamPersistence.js');
    let query = database.from('streams').update(buildStreamRuntimePatch(nextPatch))
      .eq('id', streamId).eq('user_id', ownerId).eq('status', current.status);
    if (current.updated_at) query = query.eq('updated_at', current.updated_at);
    const { data, error } = await query.select('*').maybeSingle();
    if (error) throw error;
    return streamFromDatabase(data);
  }
  return updateStream(database, dataDir, filePath, streamId, ownerId, nextPatch, {
    mode, expectedStatus: current.status, expectedUpdatedAt: current.updated_at,
  });
}

export async function updateStreamStatus(database, dataDir, filePath, streamId, ownerId, status, patch = {}, mode = DATA_STORE) {
  const current = await getStream(database, filePath, streamId, mode, ownerId);
  if (!current) return null;
  const nextPatch = { ...patch, status };
  if (mode === 'json') {
    return updateStream(database, dataDir, filePath, streamId, ownerId, nextPatch, {
      mode, expectedStatus: current.status, expectedUpdatedAt: current.updated_at,
    });
  }
  if (mode === 'supabase') {
    const { buildStreamRuntimePatch } = await import('./streamPersistence.js');
    const { data, error } = await database.from('streams').update(buildStreamRuntimePatch(nextPatch))
      .eq('id', streamId).eq('user_id', ownerId).eq('status', current.status)
      .select('*').maybeSingle();
    if (error) throw error;
    return streamFromDatabase(data);
  }
  return updateStream(database, dataDir, filePath, streamId, ownerId, nextPatch, { mode });
}

export async function upsertStreamUiMetadata(database, streamId, ownerId, metadata) {
  const safe = Object.fromEntries(STREAM_UI_FIELDS
    .filter((field) => Object.hasOwn(metadata, field) && metadata[field] !== undefined)
    .map((field) => [field, metadata[field]]));
  const { data, error } = await database.from('streams').update({ ui_metadata: safe })
    .eq('id', streamId).eq('user_id', ownerId).select('id,user_id,ui_metadata').maybeSingle();
  if (error) throw error;
  return data;
}

export async function listStreams(database, filePath, mode = DATA_STORE, ownerId = null) {
  if (mode === 'json') {
    const rows = readJsonStore(filePath, []);
    return rows.filter((row) => !ownerId || row.user_id === ownerId);
  }
  let query = database.from('streams').select('*');
  if (ownerId) query = query.eq('user_id', ownerId);
  const { data, error } = await query;
  if (error) throw error;
  const result = [];
  for (const row of data || []) result.push(await getStream(database, filePath, row.id, mode, ownerId));
  return result;
}

export async function getStream(database, filePath, streamId, mode = DATA_STORE, ownerId = null) {
  if (mode === 'json') {
    return readJsonStore(filePath, []).find((row) => row.id === streamId && (!ownerId || row.user_id === ownerId)) || null;
  }
  let query = database.from('streams').select('*').eq('id', streamId);
  if (ownerId) query = query.eq('user_id', ownerId);
  const { data, error } = await query.maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const { data: destinations, error: destinationError } = await database.from('stream_destinations')
    .select('id,platform,destination_label,rtmp_server_url,stream_key,is_enabled').eq('stream_id', streamId);
  if (destinationError) throw destinationError;
  return { ...streamFromDatabase(data), destinations: (destinations || []).map((row) => ({
    id: row.id, platform: row.platform, label: row.destination_label,
    rtmpServerUrl: row.rtmp_server_url, streamKey: row.stream_key, isEnabled: row.is_enabled,
  })) };
}

export async function createStream(database, dataDir, filePath, stream, mode = DATA_STORE) {
  if (mode === 'json') {
    const rows = readJsonStore(filePath, []);
    if (rows.some((row) => row.id === stream.id)) throw new Error('Stream already exists.');
    rows.unshift(stream);
    writeJsonStore(dataDir, filePath, rows);
    return stream;
  }
  const row = streamToInsertPayload(stream);
  const destinations = Array.isArray(stream.destinations) ? stream.destinations.map((destination) => ({
    stream_id: stream.id,
    platform: destination.platform,
    destination_label: destination.label,
    rtmp_server_url: destination.rtmpServerUrl,
    stream_key: destination.streamKey,
    is_enabled: destination.isEnabled,
  })) : [];
  const { data, error } = await database.from('streams').insert(row).select('*').maybeSingle();
  if (error) throw error;
  if (destinations.length) {
    const { error: destinationError } = await database.from('stream_destinations').insert(destinations);
    if (destinationError) {
      await database.from('streams').delete().eq('id', stream.id).eq('user_id', stream.user_id);
      throw destinationError;
    }
  }
  return { ...streamFromDatabase(data), destinations: stream.destinations || [] };
}

export async function updateStream(database, dataDir, filePath, streamId, ownerId, patch, {
  mode = DATA_STORE, expectedStatus, expectedUpdatedAt, allowedStatuses,
} = {}) {
  if (mode === 'json') {
    const rows = readJsonStore(filePath, []);
    const index = rows.findIndex((row) => row.id === streamId && (!ownerId || row.user_id === ownerId));
    if (index < 0) return null;
    const current = rows[index];
    if ((expectedStatus !== undefined && current.status !== expectedStatus)
      || (expectedUpdatedAt !== undefined && current.updated_at !== expectedUpdatedAt)
      || (allowedStatuses && !allowedStatuses.includes(current.status))) return null;
    rows[index] = { ...current, ...patch, id: current.id, user_id: current.user_id };
    writeJsonStore(dataDir, filePath, rows);
    return rows[index];
  }
  const payload = streamToRuntimePatch(patch);
  if (Object.hasOwn(patch, 'ui_metadata')) payload.ui_metadata = patch.ui_metadata;
  const uiPatch = Object.fromEntries(STREAM_UI_FIELDS
    .filter((field) => Object.hasOwn(patch, field) && patch[field] !== undefined)
    .map((field) => [field, patch[field]]));
  if (Object.keys(uiPatch).length) {
    const { data: currentRow, error: currentError } = await database.from('streams')
      .select('ui_metadata').eq('id', streamId).eq('user_id', ownerId).maybeSingle();
    if (currentError) throw currentError;
    if (mode === 'supabase') payload.ui_metadata = { ...(currentRow?.ui_metadata || {}), ...uiPatch };
    else payload.ui_metadata = uiPatch;
  } else if (mode === 'supabase' && Object.hasOwn(patch, 'ui_metadata')) {
    payload.ui_metadata = Object.fromEntries(STREAM_UI_FIELDS
      .filter((field) => Object.hasOwn(patch.ui_metadata || {}, field))
      .map((field) => [field, patch.ui_metadata[field]]));
  }
  const destinations = Array.isArray(patch.destinations) ? patch.destinations : null;
  delete payload.destinations;
  let query = database.from('streams').update(payload).eq('id', streamId);
  if (ownerId) query = query.eq('user_id', ownerId);
  if (expectedStatus !== undefined) query = query.eq('status', expectedStatus);
  if (expectedUpdatedAt !== undefined) query = query.eq('updated_at', expectedUpdatedAt);
  if (allowedStatuses) query = query.in('status', allowedStatuses);
  const { data, error } = await query.select('*').maybeSingle();
  if (error) throw error;
  if (destinations && data) {
    const { error: deleteError } = await database.from('stream_destinations').delete().eq('stream_id', streamId);
    if (deleteError) throw deleteError;
    if (destinations.length) {
      const rows = destinations.map((destination) => ({
        stream_id: streamId, platform: destination.platform, destination_label: destination.label,
        rtmp_server_url: destination.rtmpServerUrl, stream_key: destination.streamKey, is_enabled: destination.isEnabled,
      }));
      const { error: insertError } = await database.from('stream_destinations').insert(rows);
      if (insertError) throw insertError;
    }
    data.destinations = destinations;
  } else if (data) {
    const { data: destinationRows, error: destinationError } = await database.from('stream_destinations')
      .select('id,platform,destination_label,rtmp_server_url,stream_key,is_enabled').eq('stream_id', streamId);
    if (destinationError) throw destinationError;
    data.destinations = (destinationRows || []).map((row) => ({
      id: row.id, platform: row.platform, label: row.destination_label,
      rtmpServerUrl: row.rtmp_server_url, streamKey: row.stream_key, isEnabled: row.is_enabled,
    }));
  }
  return streamFromDatabase(data);
}

export async function deleteStream(database, dataDir, filePath, streamId, ownerId, {
  mode = DATA_STORE, allowedStatuses,
} = {}) {
  if (mode === 'json') {
    const rows = readJsonStore(filePath, []);
    const index = rows.findIndex((row) => row.id === streamId && (!ownerId || row.user_id === ownerId));
    if (index < 0 || (allowedStatuses && !allowedStatuses.includes(rows[index].status))) return false;
    rows.splice(index, 1);
    writeJsonStore(dataDir, filePath, rows);
    return true;
  }
  let query = database.from('streams').delete().eq('id', streamId);
  if (ownerId) query = query.eq('user_id', ownerId);
  if (allowedStatuses) query = query.in('status', allowedStatuses);
  const { data, error } = await query.select('id').maybeSingle();
  if (error) throw error;
  return Boolean(data);
}

export function readJsonStore(filePath, fallback) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return fallback; }
}

export function writeJsonStore(dataDir, filePath, value) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
}

export async function listNotifications(database, filePath, userId, mode = DATA_STORE) {
  if (mode === 'json') {
    return (readJsonStore(filePath, []) || []).filter((row) => row.user_id === userId)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  }
  const { data, error } = await database.from('notifications').select('*').eq('user_id', userId).order('created_at', { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function markNotificationRead(database, dataDir, filePath, notificationId, userId, mode = DATA_STORE) {
  if (mode === 'json') {
    const rows = readJsonStore(filePath, []);
    const row = rows.find((item) => item.id === notificationId && item.user_id === userId);
    if (!row) return null;
    row.is_read = true;
    writeJsonStore(dataDir, filePath, rows);
    return row;
  }
  let query = database.from('notifications').update({ is_read: true }).eq('user_id', userId);
  query = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(notificationId)
    ? query.eq('id', notificationId)
    : query.eq('legacy_id', notificationId);
  const { data, error } = await query.select('*').maybeSingle();
  if (error) throw error;
  return data || null;
}

export async function getPaymentSettings(database, filePath, defaults, mode = DATA_STORE) {
  if (mode === 'json') return { ...defaults, ...readJsonStore(filePath, {}) };
  const { data, error } = await database.from('payment_gateway_settings')
    .select('bkash_personal,bkash_merchant,nagad_personal,nagad_merchant,rocket_personal,rocket_merchant,whatsapp_number,updated_at')
    .eq('key', 'primary').maybeSingle();
  if (error) throw error;
  return { ...defaults, ...(data || {}) };
}

export async function getPublicPaymentSettings(database, filePath, defaults, mode = DATA_STORE) {
  return getPaymentSettings(database, filePath, defaults, mode);
}

export async function getSiteContent(database, filePath, fallback, mode = DATA_STORE) {
  if (mode === 'json') return readJsonStore(filePath, fallback);
  const { data, error } = await database.from('platform_settings')
    .select('site_content,whatsapp_number,terms_notice,aup_notice,privacy_notice,updated_at')
    .eq('key', 'primary').maybeSingle();
  if (error) throw error;
  const content = data?.site_content && typeof data.site_content === 'object'
    ? { ...fallback, ...data.site_content }
    : { ...fallback };
  return {
    ...content,
    support_whatsapp: data?.whatsapp_number ?? content.support_whatsapp ?? '',
    terms_of_service: data?.terms_notice ?? content.terms_of_service,
    acceptable_use_policy: data?.aup_notice ?? content.acceptable_use_policy,
    privacy_policy: data?.privacy_notice ?? content.privacy_policy,
    last_updated: data?.updated_at ?? content.last_updated,
  };
}

export async function updatePaymentSettings(database, dataDir, filePath, patch, defaults, mode = DATA_STORE) {
  const settings = { ...(await getPaymentSettings(database, filePath, defaults, mode)), ...patch };
  if (mode === 'json') {
    writeJsonStore(dataDir, filePath, settings);
    return settings;
  }
  const { data, error } = await database.from('payment_gateway_settings')
    .upsert({ key: 'primary', ...settings, updated_at: new Date().toISOString() }, { onConflict: 'key' })
    .select('bkash_personal,bkash_merchant,nagad_personal,nagad_merchant,rocket_personal,rocket_merchant,whatsapp_number,updated_at')
    .single();
  if (error) throw error;
  return { ...defaults, ...(data || {}) };
}

export async function updateSiteContent(database, dataDir, filePath, patch, fallback, mode = DATA_STORE) {
  const content = { ...(await getSiteContent(database, filePath, fallback, mode)), ...patch };
  if (mode === 'json') {
    writeJsonStore(dataDir, filePath, content);
    return content;
  }
  const row = {
    key: 'primary',
    site_content: content,
    whatsapp_number: content.support_whatsapp || '',
    terms_notice: content.terms_of_service || '',
    aup_notice: content.acceptable_use_policy || '',
    privacy_notice: content.privacy_policy || '',
    updated_at: new Date().toISOString(),
  };
  const { data, error } = await database.from('platform_settings').upsert(row, { onConflict: 'key' })
    .select('site_content,whatsapp_number,terms_notice,aup_notice,privacy_notice,updated_at').single();
  if (error) throw error;
  return {
    ...content,
    ...(data?.site_content || {}),
    support_whatsapp: data?.whatsapp_number ?? content.support_whatsapp ?? '',
    terms_of_service: data?.terms_notice ?? content.terms_of_service,
    acceptable_use_policy: data?.aup_notice ?? content.acceptable_use_policy,
    privacy_policy: data?.privacy_notice ?? content.privacy_policy,
    last_updated: data?.updated_at ?? content.last_updated,
  };
}

export const ASSET_COLUMNS = [
  'id', 'user_id', 'title', 'file_name', 'mime_type', 'file_size', 'duration_seconds',
  'storage_provider', 'storage_key', 'bucket_name', 'public_url', 'status', 'created_at', 'updated_at',
  'key', 'owner_user_id', 'content_type', 'size_bytes', 'file_size_mb', 'expected_size_bytes',
  'expected_part_count', 'part_size_bytes', 'multipart_upload_id', 'multipart_status',
  'multipart_completed_at', 'url', 'source_url', 'source_object_key', 'normalized',
  'normalization_status', 'normalized_object_key', 'normalization_error', 'preprocess_profile',
  'preprocessing_started_at', 'preprocessing_encoding_started_at', 'preprocessing_ready_at',
  'preprocessing_failed_at', 'processed_at', 'deletion_started_at', 'deletion_error_at',
  'status_before_deletion', 'resolution', 'codec', 'title_suggestion', 'metadata', 'version',
];
const assetFieldMap = {
  id: 'id', key: 'key', ownerUserId: 'owner_user_id', owner_user_id: 'owner_user_id',
  userId: 'user_id', user_id: 'user_id', title: 'title', titleSuggestion: 'title_suggestion',
  fileName: 'file_name', file_name: 'file_name', mimeType: 'mime_type', mime_type: 'mime_type',
  contentType: 'content_type', content_type: 'content_type', fileSize: 'file_size', file_size: 'file_size',
  sizeBytes: 'size_bytes', size_bytes: 'size_bytes', fileSizeMb: 'file_size_mb', file_size_mb: 'file_size_mb',
  durationSeconds: 'duration_seconds', duration_seconds: 'duration_seconds',
  storageProvider: 'storage_provider', storage_provider: 'storage_provider',
  storageKey: 'storage_key', storage_key: 'storage_key', bucketName: 'bucket_name', bucket_name: 'bucket_name',
  publicUrl: 'public_url', public_url: 'public_url', url: 'url', status: 'status',
  createdAt: 'created_at', created_at: 'created_at', updatedAt: 'updated_at', updated_at: 'updated_at',
  expectedSizeBytes: 'expected_size_bytes', expected_size_bytes: 'expected_size_bytes',
  expectedPartCount: 'expected_part_count', expected_part_count: 'expected_part_count',
  partSizeBytes: 'part_size_bytes', part_size_bytes: 'part_size_bytes',
  multipartUploadId: 'multipart_upload_id', multipart_upload_id: 'multipart_upload_id',
  multipartStatus: 'multipart_status', multipart_status: 'multipart_status',
  multipartCompletedAt: 'multipart_completed_at', multipart_completed_at: 'multipart_completed_at',
  sourceUrl: 'source_url', source_url: 'source_url', sourceObjectKey: 'source_object_key', source_object_key: 'source_object_key',
  normalized: 'normalized', normalizationStatus: 'normalization_status', normalization_status: 'normalization_status',
  normalizedObjectKey: 'normalized_object_key', normalized_object_key: 'normalized_object_key',
  normalizationError: 'normalization_error', normalization_error: 'normalization_error',
  preprocessProfile: 'preprocess_profile', preprocess_profile: 'preprocess_profile',
  preprocessingStartedAt: 'preprocessing_started_at', preprocessing_started_at: 'preprocessing_started_at',
  preprocessingEncodingStartedAt: 'preprocessing_encoding_started_at', preprocessing_encoding_started_at: 'preprocessing_encoding_started_at',
  preprocessingReadyAt: 'preprocessing_ready_at', preprocessing_ready_at: 'preprocessing_ready_at',
  preprocessingFailedAt: 'preprocessing_failed_at', preprocessing_failed_at: 'preprocessing_failed_at',
  processedAt: 'processed_at', processed_at: 'processed_at', deletionStartedAt: 'deletion_started_at', deletion_started_at: 'deletion_started_at',
  deletionErrorAt: 'deletion_error_at', deletion_error_at: 'deletion_error_at',
  statusBeforeDeletion: 'status_before_deletion', status_before_deletion: 'status_before_deletion',
  resolution: 'resolution', codec: 'codec', version: 'version', metadata: 'metadata',
};

export function assetFromDatabase(row) {
  if (!row) return null;
  const asset = { ...(row.metadata || {}) };
  for (const [field, column] of Object.entries(assetFieldMap)) {
    if (row[column] !== undefined && row[column] !== null) asset[field] = row[column];
  }
  asset.ownerUserId ??= asset.owner_user_id;
  asset.userId ??= asset.user_id;
  asset.contentType ??= asset.content_type ?? asset.mime_type;
  asset.mimeType ??= asset.mime_type ?? asset.content_type;
  asset.sizeBytes ??= asset.size_bytes ?? asset.file_size;
  asset.fileSize ??= asset.file_size ?? asset.size_bytes;
  asset.storageKey ??= asset.storage_key ?? asset.key;
  asset.key ??= asset.storage_key;
  asset.url ??= asset.public_url;
  asset.titleSuggestion ??= asset.title_suggestion ?? asset.title;
  return asset;
}

export function assetToDatabase(asset) {
  const values = {};
  for (const [field, value] of Object.entries(asset)) {
    const column = assetFieldMap[field];
    if (column && value !== undefined) values[column] = value;
  }
  if (asset.ownerUserId !== undefined) values.user_id = asset.ownerUserId;
  if (asset.userId !== undefined) values.owner_user_id = asset.userId;
  if (asset.ownerUserId !== undefined) values.owner_user_id = asset.ownerUserId;
  if (asset.contentType !== undefined) values.mime_type = asset.contentType;
  if (asset.mimeType !== undefined) values.content_type = asset.mimeType;
  if (asset.contentType !== undefined) values.content_type = asset.contentType;
  if (asset.key !== undefined) values.storage_key = asset.key;
  if (asset.storageKey !== undefined) values.key = asset.storageKey;
  if (asset.key !== undefined) values.key = asset.key;
  if (asset.sizeBytes !== undefined) values.file_size = asset.sizeBytes;
  if (asset.fileSize !== undefined) values.size_bytes = asset.fileSize;
  if (asset.sizeBytes !== undefined) values.size_bytes = asset.sizeBytes;
  if (asset.url !== undefined) values.public_url = asset.url;
  if (asset.publicUrl !== undefined) values.url = asset.publicUrl;
  if (asset.sourceUrl !== undefined) values.source_url = asset.sourceUrl;
  if (asset.source_object_key !== undefined) values.storage_key = asset.source_object_key;
  if (asset.sourceObjectKey !== undefined) values.source_object_key = asset.sourceObjectKey;
  if (asset.titleSuggestion !== undefined) values.title = asset.titleSuggestion;
  if (asset.title !== undefined) values.title_suggestion = asset.title;
  const metadata = { ...(asset.metadata || {}) };
  for (const [field, value] of Object.entries(asset)) {
    if (!assetFieldMap[field] && field !== 'metadata') metadata[field] = value;
  }
  values.metadata = metadata;
  return values;
}

export async function listAssets(database, filePath, ownerId, mode = DATA_STORE) {
  if (mode === 'json') return readJsonStore(filePath, []).filter((asset) => !ownerId || asset.ownerUserId === ownerId);
  let query = database.from('uploaded_assets').select('*');
  if (ownerId) query = query.eq('owner_user_id', ownerId);
  const { data, error } = await query;
  if (error) throw error;
  return (data || []).map(assetFromDatabase);
}

export async function getAsset(database, filePath, key, ownerId, mode = DATA_STORE) {
  if (mode === 'json') return readJsonStore(filePath, []).find((asset) => asset.key === key && (!ownerId || asset.ownerUserId === ownerId)) || null;
  let query = database.from('uploaded_assets').select('*').eq('key', key);
  if (ownerId) query = query.eq('owner_user_id', ownerId);
  const { data, error } = await query.maybeSingle();
  if (error) throw error;
  return assetFromDatabase(data);
}

export async function createAsset(database, dataDir, filePath, asset, mode = DATA_STORE) {
  if (mode === 'json') {
    const rows = readJsonStore(filePath, []);
    if (rows.some((row) => row.key === asset.key)) throw new Error('Uploaded asset already exists.');
    rows.unshift(asset);
    writeJsonStore(dataDir, filePath, rows);
    return asset;
  }
  const payload = assetToDatabase({ ...asset, updatedAt: new Date().toISOString(), version: 1 });
  const { data, error } = await database.from('uploaded_assets').insert(payload).select('*').single();
  if (error) throw error;
  return assetFromDatabase(data);
}

export async function upsertAsset(database, dataDir, filePath, asset, mode = DATA_STORE) {
  if (mode === 'json') {
    const rows = readJsonStore(filePath, []);
    const index = rows.findIndex((row) => row.key === asset.key);
    if (index < 0) rows.unshift(asset); else rows[index] = asset;
    writeJsonStore(dataDir, filePath, rows);
    return asset;
  }
  const existing = await getAsset(database, filePath, asset.key, asset.ownerUserId, mode);
  if (!existing) return createAsset(database, dataDir, filePath, asset, mode);
  const saved = await patchAsset(database, dataDir, filePath, asset.key, asset.ownerUserId, asset, mode);
  if (!saved) throw new Error('Uploaded asset changed concurrently; retry the update.');
  return saved;
}

export async function patchAsset(database, dataDir, filePath, key, ownerId, patch, mode = DATA_STORE) {
  const current = await getAsset(database, filePath, key, ownerId, mode);
  if (!current) return null;
  const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
  if (mode === 'json') return upsertAsset(database, dataDir, filePath, next, mode);
  const values = assetToDatabase(next);
  const query = database.from('uploaded_assets').update({ ...values, version: (current.version || 1) + 1 }).eq('key', key)
    .eq('owner_user_id', current.ownerUserId).eq('version', current.version || 1);
  const { data, error } = await query.select('*').maybeSingle();
  if (error) throw error;
  if (!data) return null;
  return assetFromDatabase(data);
}

export async function claimAsset(database, filePath, key, ownerId, patch, expected = {}, mode = DATA_STORE) {
  if (mode === 'json') {
    const current = await getAsset(database, filePath, key, ownerId, mode);
    if (!current || Object.entries(expected).some(([field, value]) => current[field] !== value)) return null;
    return patchAsset(database, '', filePath, key, ownerId, patch, mode);
  }
  const current = await getAsset(database, filePath, key, ownerId, mode);
  if (!current || Object.entries(expected).some(([field, value]) => current[field] !== value)) return null;
  const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
  const values = assetToDatabase(next);
  let query = database.from('uploaded_assets').update({
    ...values,
    version: (current.version || 1) + 1,
  }).eq('key', key).eq('owner_user_id', current.ownerUserId).eq('version', current.version || 1);
  for (const [field, value] of Object.entries(expected)) {
    const column = assetFieldMap[field] || field;
    query = query.eq(column, value);
  }
  const { data, error } = await query.select('*').maybeSingle();
  if (error) throw error;
  return assetFromDatabase(data);
}

export async function deleteAsset(database, dataDir, filePath, key, ownerId, mode = DATA_STORE) {
  if (mode === 'json') {
    const rows = readJsonStore(filePath, []);
    const index = rows.findIndex((row) => row.key === key && row.ownerUserId === ownerId);
    if (index < 0) return false;
    rows.splice(index, 1);
    writeJsonStore(dataDir, filePath, rows);
    return true;
  }
  const { data, error } = await database.from('uploaded_assets').delete().eq('key', key).eq('owner_user_id', ownerId).select('key').maybeSingle();
  if (error) throw error;
  return Boolean(data);
}