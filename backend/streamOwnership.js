const DEFAULT_STALE_AFTER_MS = 30_000;

function asTimestamp(value) {
  if (typeof value !== 'string') return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

/**
 * A stream owner is considered current only while it is refreshing its
 * heartbeat. This is intentionally conservative: missing or malformed
 * heartbeats are never stolen automatically.
 */
/**
 * @param {unknown} value
 * @param {{ now?: number, staleAfterMs?: number }} [options]
 */
export function hasFreshHeartbeat(value, {
  now = Date.now(),
  staleAfterMs = DEFAULT_STALE_AFTER_MS,
} = {}) {
  const timestamp = asTimestamp(value);
  return timestamp !== null && timestamp >= now - staleAfterMs;
}

export function isStaleHeartbeat(value, options = {}) {
  return !hasFreshHeartbeat(value, options);
}

function addObservedFilter(query, column, value) {
  return value === null || value === undefined ? query.is(column, null) : query.eq(column, value);
}

/**
 * Claim by advancing the row generation in Postgres itself (not by a read-then-write counter).
 * @param {any} database
 * @param {{ streamId: string, token: string, updates?: Record<string, unknown>, now?: number }} options
 */
export async function claimStreamOwnership(database, {
  streamId, token, updates = {}, now = Date.now(),
} = {}) {
  if (!database?.rpc || typeof streamId !== 'string' || !streamId || typeof token !== 'string' || !token) {
    throw new TypeError('A database client supporting the atomic stream claim RPC, stream ID, and ownership token are required.');
  }
  const { data, error } = await database.rpc('claim_stream_ownership', {
    p_stream_id: streamId,
    p_token: token,
    p_now: new Date(now).toISOString(),
    p_updates: updates,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : data;
  if (!row) return null;
  const generation = Number(row.fencing_generation);
  return Number.isSafeInteger(generation) && generation > 0 ? { generation, token } : null;
}

export function applyOwnershipFilters(query, { token, generation }) {
  if (typeof token !== 'string' || !token || !Number.isSafeInteger(generation) || generation < 1) {
    throw new TypeError('A current owner token and positive fencing generation are required.');
  }
  return query.eq('worker_node_id', token).eq('fencing_generation', generation);
}

export async function updateStreamFromObservedOwnership(database, { row, updates } = {}) {
  if (!database?.from || !row?.id) throw new TypeError('A database client and observed stream row are required.');
  let query = database.from('streams').update(updates).eq('id', row.id);
  for (const column of ['status', 'worker_node_id', 'fencing_generation', 'last_heartbeat', 'updated_at']) {
    query = addObservedFilter(query, column, row[column]);
  }
  query = addObservedFilter(query, 'fencing_generation', row.fencing_generation ?? 0);
  const { data, error } = await query.select('id').maybeSingle();
  if (error) throw error;
  return Boolean(data);
}

/**
 * Clear only stale active records for one owner. Each update is fenced by the
 * exact row state observed, so a fresh worker cannot be released accidentally.
 * @param {any} database
 * @param {{ userId: string, exceptStreamId?: string | null, now?: number, staleAfterMs?: number }} options
 */
export async function reconcileStaleStreamRecords(database, {
  userId,
  exceptStreamId = null,
  now = Date.now(),
  staleAfterMs = DEFAULT_STALE_AFTER_MS,
} = {}) {
  if (!database?.from || typeof userId !== 'string' || !userId) return 0;

  const { data: rows, error: lookupError } = await database
    .from('streams')
    .select('id,user_id,status,worker_node_id,fencing_generation,last_heartbeat,updated_at')
    .eq('user_id', userId)
    .in('status', ['queued', 'starting', 'active', 'live', 'reconnecting', 'stopping']);
  if (lookupError) throw lookupError;

  let cleared = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    // Heartbeat age is not proof that a remote process stopped. Leave every
    // token-bearing claim for explicit process verification.
    if (row.id === exceptStreamId || row.worker_node_id != null || Number(row.fencing_generation ?? 0) > 0
      || !isStaleHeartbeat(row.last_heartbeat, { now, staleAfterMs })) continue;

    let query = database.from('streams').update({
      status: 'idle',
      ffmpeg_pid: null,
      worker_node_id: null,
      last_error: 'Previous stream owner heartbeat expired; stale state reclaimed.',
      updated_at: new Date(now).toISOString(),
    }).eq('id', row.id).eq('user_id', userId).eq('status', row.status);
    query = row.worker_node_id
      ? query.eq('worker_node_id', row.worker_node_id)
      : query.is('worker_node_id', null);
    query = addObservedFilter(query, 'fencing_generation', row.fencing_generation ?? 0);
    query = addObservedFilter(query, 'last_heartbeat', row.last_heartbeat);
    query = addObservedFilter(query, 'updated_at', row.updated_at);

    const { data, error } = await query.select('id').maybeSingle();
    if (error) throw error;
    if (data) cleared++;
  }
  return cleared;
}

/**
 * Apply a state transition only when this process still owns the stream. A
 * release is also fenced before clearing the token, so an old owner cannot
 * clear a newer owner's claim.
 */
/**
 * @param {any} database
 * @param {{ streamId: string, token: string, generation: number, updates?: Record<string, unknown>, release?: boolean }} options
 */
export async function updateStreamWhenOwned(database, {
  streamId,
  token,
  generation,
  updates = {},
  release = false,
} = {}) {
  if (!database?.from || typeof streamId !== 'string' || !streamId) {
    throw new TypeError('A database client and stream ID are required.');
  }

  const { __expectedState, ...runtimeUpdates } = updates;
  const payload = release
    ? { ...runtimeUpdates, worker_node_id: null, last_heartbeat: null }
    : runtimeUpdates;
  let query = database
    .from('streams')
    .update(payload)
    .eq('id', streamId);
  query = applyOwnershipFilters(query, { token, generation });
  // Runtime callers may also provide the row state they observed. When set,
  // include it in the same atomic UPDATE predicate to fence delayed callbacks.
  const expected = __expectedState;
  if (expected && typeof expected === 'object') {
    for (const column of ['status', 'ffmpeg_pid', 'last_heartbeat', 'updated_at']) {
      query = addObservedFilter(query, column, expected[column]);
    }
  }
  const { data, error } = await query.select('id').maybeSingle();
  if (error) throw error;
  return Boolean(data);
}

/**
 * Reconcile a user's stream records before a new start.
 * Token-bearing rows and previously fenced generations remain untouched until
 * an operator or process supervisor verifies the publisher has stopped.
 *
 * @param {any} database
 * @param {{ userId: string, exceptStreamId?: string | null, now?: number, staleAfterMs?: number }} options
 * @returns {{ deleted: number, reclaimed: number }}
 */
export async function reconcileUserStreamsForStart(database, {
  userId,
  exceptStreamId = null,
  now = Date.now(),
  staleAfterMs = DEFAULT_STALE_AFTER_MS,
} = {}) {
  if (!database?.from || typeof userId !== 'string' || !userId) {
    return { deleted: 0, reclaimed: 0 };
  }

  let deleted = 0;

  // Delete terminal (stopped/failed) records for this user except the stream being started.
  const { data: terminalRows, error: terminalError } = await database
    .from('streams')
    .select('id,status,worker_node_id,fencing_generation,updated_at')
    .eq('user_id', userId)
    .in('status', ['failed', 'stopped']);
  if (terminalError) throw terminalError;

  for (const row of Array.isArray(terminalRows) ? terminalRows : []) {
    if (row.id === exceptStreamId || row.worker_node_id != null || Number(row.fencing_generation ?? 0) > 0) continue;
    const { data: deletedRows, error } = await database
      .from('streams')
      .delete()
      .eq('id', row.id)
      .eq('user_id', userId)
      .eq('status', row.status)
      .is('worker_node_id', null)
      .eq('fencing_generation', row.fencing_generation ?? 0)
      .eq('updated_at', row.updated_at)
      .select('id');
    if (error) throw error;
    if (deletedRows?.length) deleted++;
  }
  // Reclaim stale active records (expired heartbeat) for this user except the stream being started.
  const reclaimed = await reconcileStaleStreamRecords(database, {
    userId,
    exceptStreamId,
    now,
    staleAfterMs,
  });

  return { deleted, reclaimed };
}

export { DEFAULT_STALE_AFTER_MS };
