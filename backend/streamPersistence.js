import { DATA_STORE, STREAM_UI_FIELDS, streamToInsertPayload } from './dataStore.js';
const STREAM_COLUMNS = [
  'id', 'user_id', 'video_url', 'stream_key', 'rtmp_server_url',
  'is_looping', 'direct_copy_mode', 'status', 'ffmpeg_pid', 'worker_node_id', 'last_heartbeat',
  'uptime_seconds', 'current_bitrate_kbps', 'fps', 'cpu_usage_pct', 'mem_usage_mb', 'last_error',
  'logs', 'last_started_at', 'last_stopped_at', 'created_at', 'updated_at',
  'normalized', 'normalization_status', 'normalized_object_key', 'normalization_error',
];
const DESTINATION_PLATFORMS = new Set(['youtube', 'twitch', 'kick', 'custom']);
const LEGACY_DATA_STORE = DATA_STORE === 'json';
// A stream record must not be changed while a worker may still be using its
// source or destination configuration. `active` is retained for compatibility
// with older deployments that used it instead of `live`.
const RUNNING_STREAM_STATUSES = new Set(['queued', 'starting', 'active', 'live', 'running', 'reconnecting', 'stopping']);
const STREAM_STATUSES = new Set(['idle', 'queued', 'starting', 'active', 'live', 'running', 'reconnecting', 'stopping', 'stopped', 'failed', 'ERROR']);

export class StreamPersistenceError extends Error {
  constructor(code, message, databaseCode = null, diagnostics = null) {
    super(message);
    this.name = 'StreamPersistenceError';
    this.code = code;
    this.databaseCode = databaseCode;
    this.missingColumn = diagnostics?.missingColumn || null;
    this.attemptedQuery = diagnostics?.attemptedQuery || null;
    this.checkedColumns = diagnostics?.checkedColumns || [];
    this.streamStatus = diagnostics?.streamStatus || null;
    this.lastHeartbeat = diagnostics?.lastHeartbeat || null;
    this.requiresStop = diagnostics?.requiresStop === true;
  }
}

function extractMissingColumn(error) {
  const text = [error?.message, error?.details, error?.hint].filter(Boolean).join(' ');
  const patterns = [
    { regex: /Could not find the ['"]([^'"]+)['"] column of ['"]([^'"]+)['"] in the schema cache/i, columnIndex: 1 },
    { regex: /column\s+["']?([a-z_][\w$]*)["']?\s+of relation\s+["']?([a-z_][\w$]*)["']?\s+does not exist/i, columnIndex: 1 },
    { regex: /column\s+["']?([a-z_][\w$]*)\.([a-z_][\w$]*)["']?\s+does not exist/i, columnIndex: 2 },
    { regex: /column\s+["']([a-z_][\w$]*)["']\s+does not exist/i, columnIndex: 1 },
  ];
  for (const { regex, columnIndex } of patterns) {
    const match = text.match(regex);
    if (match) return match[columnIndex];
  }
  return null;
}

function describePostgrestQuery({ table, operation, columns = [], filters = [] }) {
  const checkedColumns = [...new Set(columns)];
  const where = filters.length > 0
    ? ` WHERE ${filters.map(([column]) => `${column} = <redacted>`).join(' AND ')}`
    : '';
  if (operation === 'select') {
    return {
      checkedColumns,
      attemptedQuery: `SELECT ${checkedColumns.join(', ')} FROM public.${table}${where};`,
    };
  }
  if (operation === 'insert') {
    return {
      checkedColumns,
      attemptedQuery: `INSERT INTO public.${table} (${checkedColumns.join(', ')}) VALUES (<redacted>);`,
    };
  }
  if (operation === 'upsert') {
    return {
      checkedColumns,
      attemptedQuery: `UPSERT INTO public.${table} (${checkedColumns.join(', ')}) VALUES (<redacted>);`,
    };
  }
  if (operation === 'update') {
    return {
      checkedColumns,
      attemptedQuery: `UPDATE public.${table} SET ${checkedColumns.map((column) => `${column} = <redacted>`).join(', ')}${where};`,
    };
  }
  return { checkedColumns, attemptedQuery: `${operation.toUpperCase()} public.${table}${where};` };
}

function databaseFailure(error, code, fallbackMessage, queryContext = null) {
  const databaseCode = typeof error?.code === 'string' ? error.code : null;
  let message = fallbackMessage;
  let diagnostics = null;
  if (databaseCode === '42P01' || databaseCode === 'PGRST205') {
    message = 'The Supabase stream schema is missing a required table. Apply supabase_enterprise_schema.sql.';
  } else if (databaseCode === '42703' || databaseCode === 'PGRST204') {
    message = 'The Supabase stream schema is missing a required column. Apply the latest schema migration.';
    const query = queryContext ? describePostgrestQuery(queryContext) : null;
    const missingColumn = extractMissingColumn(error);
    diagnostics = query ? { ...query, missingColumn } : { missingColumn };
    if (missingColumn) message += ` Missing column: ${missingColumn}.`;
    if (query?.attemptedQuery) message += ` Attempted query: ${query.attemptedQuery}`;
    console.error('[Supabase Schema Error]', {
      code: databaseCode,
      missingColumn,
      checkedColumns: query?.checkedColumns || [],
      attemptedQuery: query?.attemptedQuery || 'Query context unavailable.',
    });
  } else if (databaseCode === '42501') {
    message = 'Supabase denied stream persistence. Configure the backend with the service-role key and do not FORCE RLS on worker tables.';
  } else if (databaseCode === 'P0001') {
    // PL/pgSQL exception raised by a Postgres trigger/function (e.g. a
    // CHECK constraint or custom validation RAISE). Log the exact error so the
    // failing column or constraint is visible in server diagnostics.
    console.error('[Supabase PL/pgSQL Exception P0001]', {
      message: error?.message,
      details: error?.details,
      hint: error?.hint,
      code: error?.code,
      table: queryContext?.table || null,
      operation: queryContext?.operation || null,
      attemptedQuery: queryContext ? describePostgrestQuery(queryContext).attemptedQuery : null,
    });
    message = `Postgres rejected the stream persistence: ${error?.message || fallbackMessage}`;
    if (error?.details) message += ` Details: ${error.details}.`;
    if (error?.hint) message += ` Hint: ${error.hint}.`;
    diagnostics = {
      ...(queryContext ? describePostgrestQuery(queryContext) : { checkedColumns: [], attemptedQuery: null }),
      pgMessage: error?.message || null,
      pgDetails: error?.details || null,
      pgHint: error?.hint || null,
    };
  }
  else {
    // Any other database or network error (e.g. a numeric unique-violation
    // code such as 23505, or a transient Supabase error) has no known
    // mapping, so surface the raw diagnostic fields and append the real
    // cause to the user-facing message instead of a generic fallback.
    console.error('[Supabase Unclassified Error]', {
      code: databaseCode,
      message: error?.message,
      details: error?.details,
      hint: error?.hint,
      table: queryContext?.table || null,
      operation: queryContext?.operation || null,
    });
    message += ` [DB error ${databaseCode}: ${error?.message || 'unknown'} | details: ${error?.details || 'none'} | hint: ${error?.hint || 'none'}]`;
  }

  return new StreamPersistenceError(code, message, databaseCode, diagnostics);
}

/** Project only base streams-table columns; destinations use stream_destinations. */
export function buildStreamInsertPayload(stream) {
  if (!LEGACY_DATA_STORE) return streamToInsertPayload(stream);
  const columns = Object.fromEntries(STREAM_COLUMNS
    .filter((column) => Object.hasOwn(stream, column) && stream[column] !== undefined)
    .map((column) => [column, stream[column]]));
  if (LEGACY_DATA_STORE) return columns;
  return { ...columns, ui_metadata: Object.fromEntries(STREAM_UI_FIELDS
    .filter((field) => Object.hasOwn(stream, field) && stream[field] !== undefined)
    .map((field) => [field, stream[field]])) };
}

export function buildStreamRuntimePatch(stream, { includeUiMetadata = false } = {}) {
  const payload = Object.fromEntries(STREAM_COLUMNS
    .filter((column) => column !== 'status' && Object.hasOwn(stream, column) && stream[column] !== undefined)
    .map((column) => [column, stream[column]]));
  if (Object.hasOwn(stream, 'status') && STREAM_STATUSES.has(stream.status)) payload.status = stream.status;
  if (includeUiMetadata) {
    payload.ui_metadata = Object.fromEntries(STREAM_UI_FIELDS
      .filter((field) => Object.hasOwn(stream, field) && stream[field] !== undefined)
      .map((field) => [field, stream[field]]));
  }
  return payload;
}

function normalizedDestinations(stream) {
  if (!Array.isArray(stream.destinations)) return [];
  return stream.destinations.flatMap((destination) => {
    const hasRequiredValues = DESTINATION_PLATFORMS.has(destination?.platform)
      && typeof destination?.label === 'string' && destination.label.trim()
      && typeof destination?.rtmpServerUrl === 'string' && destination.rtmpServerUrl.trim()
      && typeof destination?.streamKey === 'string' && destination.streamKey.trim()
      && typeof destination?.isEnabled === 'boolean';
    // Disabled, incomplete placeholder entries were historically ignored by
    // stream destination construction and cannot satisfy the relational NOT NULL columns.
    if (!destination?.isEnabled && !hasRequiredValues) return [];
    if (!hasRequiredValues) {
      throw new StreamPersistenceError('INVALID_DESTINATION', 'A destination is missing valid platform, label, server, key, or enabled values.');
    }
    return [{
      stream_id: stream.id,
      platform: destination.platform,
      destination_label: destination.label.trim(),
      rtmp_server_url: destination.rtmpServerUrl.trim(),
      stream_key: destination.streamKey.trim(),
      is_enabled: destination.isEnabled,
    }];
  });
}

function sameStream(existing, stream, profileId) {
  return existing.user_id === profileId
    && existing.video_url === stream.video_url
    && existing.stream_key === stream.stream_key
    && existing.rtmp_server_url === stream.rtmp_server_url;
}

function isValueChanged(current, incoming) {
  if (typeof current === 'string' && typeof incoming === 'string') {
    return current.trim() !== incoming.trim();
  }
  return current !== incoming && current !== undefined && current !== null && incoming !== undefined && incoming !== null;
}



function sameDestination(left, right) {
  return left.platform === right.platform
    && left.destination_label === right.destination_label
    && left.rtmp_server_url === right.rtmp_server_url
    && left.stream_key === right.stream_key
    && left.is_enabled === right.is_enabled;
}

function destinationsMatch(rows, destinations) {
  if (rows.length !== destinations.length) return false;
  const unmatched = [...destinations];
  for (const row of rows) {
    const index = unmatched.findIndex((destination) => sameDestination(row, destination));
    if (index < 0) return false;
    unmatched.splice(index, 1);
  }
  return unmatched.length === 0;
}

async function persistDestinations(database, destinations, streamId) {
  const columns = 'id,stream_id,platform,destination_label,rtmp_server_url,stream_key,is_enabled';
  const { data: existing, error: lookupError } = await database
    .from('stream_destinations').select(columns).eq('stream_id', streamId);
  if (lookupError) {
    throw databaseFailure(lookupError, 'DESTINATION_STORAGE_UNAVAILABLE', 'Could not verify Supabase stream destinations or permissions.', {
      table: 'stream_destinations', operation: 'select',
      columns: columns.split(','), filters: [['stream_id', streamId]],
    });
  }

  const rows = Array.isArray(existing) ? existing : [];
  const rowsMatch = destinationsMatch(rows, destinations);
  if (!rowsMatch) {
    const unmatched = [...destinations];
    const stale = [];
    for (const row of rows) {
      const index = unmatched.findIndex((destination) => sameDestination(row, destination));
      if (index < 0) stale.push(row);
      else unmatched.splice(index, 1);
    }

    for (const row of stale) {
      const { error: deleteError } = await database.from('stream_destinations')
        .delete()
        .eq('stream_id', streamId)
        .eq('id', row.id);
      if (deleteError) {
        throw databaseFailure(deleteError, 'DESTINATION_PERSISTENCE_FAILED', 'Could not remove stale Supabase stream destinations.', {
          table: 'stream_destinations', operation: 'delete',
          filters: [['stream_id', streamId], ['id', row.id]],
        });
      }
    }

    if (unmatched.length > 0) {
      const { error: insertError } = await database.from('stream_destinations').insert(unmatched);
      if (insertError) {
        const { data: confirmed, error: confirmError } = await database
          .from('stream_destinations').select(columns).eq('stream_id', streamId);
        const confirmedRows = Array.isArray(confirmed) ? confirmed : [];
        const confirmedMatch = !confirmError && destinationsMatch(confirmedRows, destinations);
        if (!confirmedMatch) {
          throw databaseFailure(insertError || confirmError, 'DESTINATION_PERSISTENCE_FAILED', 'Could not persist all configured stream destinations.', {
            table: 'stream_destinations', operation: 'insert',
            columns: [...new Set(unmatched.flatMap((row) => Object.keys(row)))],
          });
        }
      }
    }

    const { data: confirmed, error: confirmError } = await database
      .from('stream_destinations').select(columns).eq('stream_id', streamId);
    const confirmedRows = Array.isArray(confirmed) ? confirmed : [];
    const confirmedMatch = !confirmError && destinationsMatch(confirmedRows, destinations);
    if (!confirmedMatch) {
      throw new StreamPersistenceError('DESTINATION_PERSISTENCE_FAILED', 'Could not verify the synchronized Supabase stream destinations.');
    }
    return true;
  }
  return false;
}

export function isFreshlyActive(row, now = Date.now()) {
  const status = String(row?.status || '').toLowerCase();
  const heartbeat = typeof row?.last_heartbeat === 'string' ? Date.parse(row.last_heartbeat) : NaN;
  return RUNNING_STREAM_STATUSES.has(status)
    && Number.isFinite(heartbeat)
    && heartbeat >= now - 30_000;
}

function activeStreamSyncError(row) {
  const status = String(row?.status || 'active').toLowerCase();
  return new StreamPersistenceError(
    'STREAM_ALREADY_ACTIVE',
    'This stream is still running. Stop it and wait until its status is Ready before synchronizing or changing its configuration.',
    null,
    {
      streamStatus: status,
      lastHeartbeat: typeof row?.last_heartbeat === 'string' ? row.last_heartbeat : null,
      requiresStop: true,
    },
  );
}

/**
 * Check the worker-owned record before changing the local stream definition.
 * This detects the short period after a stop request where the local catalog
 * may say idle but the worker is still publishing a fresh Supabase heartbeat.
 */
export async function getRunningStreamSynchronizationState(database, streamId, profileId) {
  if (!database?.from || typeof streamId !== 'string' || !streamId
    || typeof profileId !== 'string' || !profileId) {
    return null;
  }

  const { data: stream, error } = await database
    .from('streams')
    .select('id,user_id,status,last_heartbeat')
    .eq('id', streamId)
    .eq('user_id', profileId)
    .maybeSingle();
  if (error) {
    throw databaseFailure(error, 'STREAM_LOOKUP_FAILED', 'Could not verify the stream status in Supabase.', {
      table: 'streams', operation: 'select',
      columns: ['id', 'user_id', 'status', 'last_heartbeat'],
      filters: [['id', streamId], ['user_id', profileId]],
    });
  }

  if (!isFreshlyActive(stream)) return null;
  return {
    status: String(stream.status).toLowerCase(),
    lastHeartbeat: stream.last_heartbeat,
  };
}

async function updateExistingStream(database, existing, values, profileId, changedFields) {
  const updates = Object.fromEntries(changedFields.map((field) => [field, values[field]]));
  updates.updated_at = new Date().toISOString();
  const { error: updateError } = await database.from('streams')
    .update(LEGACY_DATA_STORE ? updates : buildStreamRuntimePatch(updates))
    .eq('id', values.id)
    .eq('user_id', profileId);
  if (updateError) {
    throw databaseFailure(updateError, 'STREAM_SYNC_FAILED', 'Could not synchronize the existing Supabase stream.', {
      table: 'streams', operation: 'update',
      columns: [...Object.keys(updates)],
      filters: [['id', values.id], ['user_id', profileId]],
    });
  }

  const { data: synchronized, error: lookupError } = await database.from('streams')
    .select('id,user_id,video_url,stream_key,rtmp_server_url,status,last_heartbeat')
    .eq('id', values.id)
    .eq('user_id', profileId)
    .maybeSingle();
  if (lookupError || !synchronized
    || !sameStream(synchronized, { ...values, user_id: profileId }, profileId)
    || changedFields.some((field) => synchronized[field] !== values[field])) {
    throw databaseFailure(lookupError, 'STREAM_SYNC_FAILED', 'Could not verify the synchronized Supabase stream.', {
      table: 'streams', operation: 'select',
      columns: ['id', 'user_id', 'video_url', 'stream_key', 'rtmp_server_url', 'status', 'last_heartbeat'],
      filters: [['id', values.id], ['user_id', profileId]],
    });
  }
  return synchronized;
}

function profileDefaults(owner) {
  return {
    id: owner.id,
    email: owner.email.trim().toLowerCase(),
    full_name: typeof owner.full_name === 'string' ? owner.full_name : null,
    role: 'user',
    subscription_tier: 'free',
    subscription_status: 'unpaid',
    channel_limit: 1,
    video_limit: 1,
    duration_days: 3,
    hour_limit: 10,
    has_watermark: true,
    is_brand_free: false,
    price_bdt: 0,
  };
}

function isUnknownProfileColumn(error) {
  return error?.code === 'PGRST204' || error?.code === '42703';
}

async function findProfile(database, owner) {
  const { data: byId, error: idError } = await database
    .from('profiles').select('id,email').eq('id', owner.id).maybeSingle();
  // A local account ID may be non-UUID in the TEXT-ID deployment, while the
  // alternate schema casts profile IDs to UUID. In that case, still try the
  // exact verified email mapping instead of failing before resolving identity.
  if (idError && idError.code !== '22P02') {
    throw databaseFailure(idError, 'PROFILE_LOOKUP_FAILED', 'Could not verify the user profile in Supabase.');
  }
  if (byId) {
    if (byId.email && byId.email.trim().toLowerCase() !== owner.email.trim().toLowerCase()) {
      throw new StreamPersistenceError('PROFILE_ID_CONFLICT', 'The local user ID belongs to a different Supabase profile.');
    }
    return byId;
  }

  const { data: byEmail, error: emailError } = await database
    .from('profiles').select('id,email').eq('email', owner.email.trim().toLowerCase()).maybeSingle();
  if (emailError) {
    throw databaseFailure(emailError, 'PROFILE_LOOKUP_FAILED', 'Could not verify the user profile in Supabase.');
  }
  return byEmail || null;
}

async function insertProfile(database, profile) {
  return database.from('profiles').insert(profile).select('id,email').maybeSingle();
}

/**
 * Provision only the application profile from a verified local session.
 * For the UUID/auth.users schema, require a matching existing Supabase Auth
 * identity; never invent or create a second authentication identity here.
 */
export async function ensureProfileRecord(database, owner) {
  if (typeof owner?.id !== 'string' || !owner.id
    || typeof owner.email !== 'string' || !owner.email.trim()) {
    throw new StreamPersistenceError('PROFILE_IDENTITY_REQUIRED', 'A verified local account ID and email are required to provision a Supabase profile.');
  }

  const existing = await findProfile(database, owner);
  if (existing) return existing;

  let result = await insertProfile(database, profileDefaults(owner));
  if (result.error && isUnknownProfileColumn(result.error)) {
    if (typeof database.auth?.admin?.getUserById !== 'function') {
      throw new StreamPersistenceError('PROFILE_SCHEMA_UNSUPPORTED', 'The deployed profile schema requires a matching Supabase Auth user.');
    }
    const { data: authData, error: authError } = await database.auth.admin.getUserById(owner.id);
    const authUser = authData?.user;
    if (authError || !authUser
      || authUser.email?.trim().toLowerCase() !== owner.email.trim().toLowerCase()) {
      throw new StreamPersistenceError('SUPABASE_AUTH_USER_REQUIRED', 'A matching Supabase Auth user is required by the deployed profile schema.');
    }
    result = await insertProfile(database, {
      id: authUser.id,
      email: authUser.email,
      full_name: typeof owner.full_name === 'string' ? owner.full_name : null,
      role: 'user',
    });
  }

  if (result.error) {
    const concurrent = await findProfile(database, owner).catch(() => null);
    if (concurrent) return concurrent;
    if (result.error.code === '23503') {
      throw databaseFailure(
        result.error,
        'PROFILE_NOT_FOUND',
        'Supabase rejected the profile foreign key. The UUID/Auth-linked schema requires a matching auth.users identity; this custom-auth backend requires the text-ID enterprise profile schema.',
      );
    }
    throw databaseFailure(result.error, 'PROFILE_PROVISION_FAILED', 'Could not create the default Supabase profile.');
  }

  if (result.data) return result.data;
  const confirmed = await findProfile(database, owner);
  if (!confirmed) {
    throw new StreamPersistenceError('PROFILE_PROVISION_UNCONFIRMED', 'The Supabase profile insert could not be confirmed.');
  }
  return confirmed;
}

/** Insert a missing parent and relational destinations; never update an existing parent. */
export async function ensureStreamRecord(database, stream, owner) {
  if (!database?.from || typeof stream?.id !== 'string' || !stream.id) {
    throw new TypeError('A database client and stream ID are required.');
  }

  const destinations = normalizedDestinations(stream);
  const profile = await ensureProfileRecord(database, owner);
  const profileId = profile.id;
  const databaseStream = { ...stream, user_id: profileId };

  // The streams table enforces NOT NULL on the owner, source, and stream key.
  // Validate up front so a missing required field is reported clearly instead of
  // surfacing as a cryptic database constraint violation.
  for (const field of ['user_id', 'video_url', 'stream_key']) {
    const value = databaseStream[field];
    if (typeof value !== 'string' || !value.trim()) {
      throw new StreamPersistenceError(
        'MISSING_REQUIRED_FIELD',
        `The stream record is missing a required ${field} value; the stream was not persisted.`,
      );
    }
  }

  const { data: existing, error: lookupError } = await database
    .from('streams')
    .select(LEGACY_DATA_STORE
      ? 'id,user_id,video_url,stream_key,rtmp_server_url,status,last_heartbeat'
      : 'id,user_id,video_url,stream_key,rtmp_server_url,status,last_heartbeat,ui_metadata')
    .eq('id', stream.id)
    .maybeSingle();
  if (lookupError) {
    throw databaseFailure(lookupError, 'STREAM_LOOKUP_FAILED', 'Could not verify the stream record in Supabase.', {
      table: 'streams', operation: 'select',
      columns: LEGACY_DATA_STORE
        ? ['id', 'user_id', 'video_url', 'stream_key', 'rtmp_server_url', 'status', 'last_heartbeat']
        : ['id', 'user_id', 'video_url', 'stream_key', 'rtmp_server_url', 'status', 'last_heartbeat', 'ui_metadata'],
      filters: [['id', stream.id]],
    });
  }
  if (existing) {
    if (existing.user_id !== profileId) {
      throw new StreamPersistenceError('STREAM_CONFIGURATION_MISMATCH', 'The existing Supabase stream differs in owner or source; no data was overwritten.');
    }
    if (isFreshlyActive(existing)) {
      throw activeStreamSyncError(existing);
    }
    const changedFields = ['video_url', 'stream_key', 'rtmp_server_url']
      .filter((field) => isValueChanged(existing[field], databaseStream[field]));
    if (changedFields.length > 0 && LEGACY_DATA_STORE) {
      await updateExistingStream(database, existing, databaseStream, profileId, changedFields);
    }
    if (changedFields.length > 0 && !LEGACY_DATA_STORE) {
      const changedUpdate = database.from('streams')
        .update(Object.fromEntries(changedFields.map((field) => [field, databaseStream[field]])))
        .eq('id', stream.id).eq('user_id', profileId).in('status', ['idle', 'failed', 'stopped', 'ERROR']);
      const { error } = await changedUpdate;
      if (error) throw databaseFailure(error, 'STREAM_SYNC_FAILED', 'Could not synchronize stream source configuration.');
    }
    if (!LEGACY_DATA_STORE) {
      const uiMetadata = Object.fromEntries(STREAM_UI_FIELDS
        .filter((field) => Object.hasOwn(stream, field) && stream[field] !== undefined)
        .map((field) => [field, stream[field]]));
      if (Object.keys(uiMetadata).length) {
        const metadataQuery = database.from('streams').update({ ui_metadata: uiMetadata })
          .eq('id', stream.id).eq('user_id', profileId)
          .in('status', ['idle', 'failed', 'stopped', 'ERROR']);
        const { error } = await metadataQuery;
        if (error) throw databaseFailure(error, 'STREAM_SYNC_FAILED', 'Could not synchronize stream display metadata.');
      }
    }
    const destinationsChanged = await persistDestinations(database, destinations, stream.id);
    const syncedFields = [
      ...changedFields,
      ...(destinationsChanged ? ['destinations'] : []),
    ];
    if (syncedFields.length > 0) {
      console.info(`[Stream Persistence] Synchronized stream ${stream.id}: ${syncedFields.join(', ')}`);
    }
    return false;
  }

  const insertPayload = buildStreamInsertPayload(databaseStream);
  const streamWrite = database.from('streams');
  const { error: insertError } = LEGACY_DATA_STORE
    ? await streamWrite.upsert(insertPayload)
    : await streamWrite.insert(insertPayload);
  let inserted = !insertError;
  if (insertError) {
    const { data: concurrent, error: confirmError } = await database
      .from('streams').select('id,user_id,video_url,stream_key,rtmp_server_url').eq('id', stream.id).maybeSingle();
    if (confirmError || !concurrent || !sameStream(concurrent, databaseStream, profileId)) {
      if (insertError.code === '23503') {
        throw databaseFailure(insertError, 'PROFILE_NOT_FOUND', 'The stream owner profile is missing from Supabase; the stream was not queued.');
      }
      throw databaseFailure(insertError || confirmError, 'STREAM_INSERT_FAILED', 'Could not persist the stream record in Supabase.', {
        table: 'streams', operation: LEGACY_DATA_STORE ? 'upsert' : 'insert',
        columns: Object.keys(insertPayload),
      });
    }
    inserted = false;
  }

  await persistDestinations(database, destinations, stream.id);
  return inserted;
}
