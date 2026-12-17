import { DATA_STORE, getStream, updateStream, listStreams, deleteStream } from './dataStore.js';
import { buildStreamRuntimePatch } from './streamPersistence.js';
import { getStreamOwnerMappingKey } from './streamLeaseRunner.js';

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
  mode = DATA_STORE,
  dataDir,
  streamsFile,
} = {}) {
  if (!database?.from || typeof userId !== 'string' || !userId) return 0;

  if (mode === 'json' && dataDir && streamsFile) {
    const rows = await listStreams(database, streamsFile, mode, userId);
    let count = 0;
    for (const row of rows) {
      if (row.id === exceptStreamId || !['queued', 'starting', 'active', 'live', 'reconnecting', 'stopping'].includes(row.status)
        || !isStaleHeartbeat(row.last_heartbeat, { now, staleAfterMs })) continue;
      const updated = await updateStream(database, dataDir, streamsFile, row.id, userId, {
        status: 'idle', ffmpeg_pid: null, worker_node_id: null,
        last_error: 'Previous stream owner heartbeat expired; stale state reclaimed.', updated_at: new Date(now).toISOString(),
      }, { mode, expectedStatus: row.status });
      if (updated) count++;
    }
    return count;
  }

  const { data: rows, error: lookupError } = await database
    .from('streams')
    .select('id,user_id,status,worker_node_id,last_heartbeat')
    .eq('user_id', userId)
    .in('status', ['queued', 'starting', 'active', 'live', 'reconnecting', 'stopping']);
  if (lookupError) throw lookupError;

  let cleared = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row.id === exceptStreamId || !isStaleHeartbeat(row.last_heartbeat, { now, staleAfterMs })) continue;

    const resetPayload = {
      status: 'idle',
      ffmpeg_pid: null,
      worker_node_id: null,
      last_error: 'Previous stream owner heartbeat expired; stale state reclaimed.',
      updated_at: new Date(now).toISOString(),
    };
    let query = database.from('streams').update(mode === 'supabase' ? buildStreamRuntimePatch(resetPayload) : resetPayload)
      .eq('id', row.id).eq('user_id', userId).eq('status', row.status);
    query = row.worker_node_id
      ? query.eq('worker_node_id', row.worker_node_id)
      : query.is('worker_node_id', null);
    query = row.last_heartbeat
      ? query.eq('last_heartbeat', row.last_heartbeat)
      : query.is('last_heartbeat', null);

    const { data, error } = await query.select('id').maybeSingle();
    if (error) throw error;
    if (data) cleared++;
  }
  return cleared;
}

/**
 * Atomically claim a persisted stream record. The conditional update prevents
 * two runtimes that observed the same row from both becoming owners.
 *
 * Ownership is stored in the existing worker_node_id column as an opaque
 * fencing token. Node identity remains available in worker logs/heartbeats;
 * the database field must be a token so every future write can be fenced.
 */
/**
 * @param {any} database
 * @param {{ streamId: string, token: string, updates?: Record<string, unknown>, now?: number, staleAfterMs?: number, redis?: any }} options
 */
export async function claimStreamOwnership(database, {
  streamId,
  token,
  updates = {},
  now = Date.now(),
  staleAfterMs = DEFAULT_STALE_AFTER_MS,
  mode = DATA_STORE,
  ownerId,
  dataDir,
  streamsFile,
  redis,
} = {}) {
  if (!database?.from || typeof streamId !== 'string' || !streamId || typeof token !== 'string' || !token) {
    throw new TypeError('A database client, stream ID, and ownership token are required.');
  }

  if (mode === 'json' && dataDir && streamsFile) {
    const current = await getStream(database, streamsFile, streamId, mode, ownerId);
    if (!current) return false;
    if (current.worker_node_id && current.worker_node_id !== token && current.status !== 'idle'
      && hasFreshHeartbeat(current.last_heartbeat, { now, staleAfterMs })) return false;
    return Boolean(await updateStream(database, dataDir, streamsFile, streamId, ownerId, {
      ...updates, worker_node_id: token,
    }, { mode, expectedStatus: current.status, expectedUpdatedAt: current.updated_at }));
  }

  const { data: current, error: readError } = await database
    .from('streams')
    .select('id,status,worker_node_id,last_heartbeat,updated_at')
    .eq('id', streamId)
    .maybeSingle();
  if (readError) throw readError;
  if (!current) return false;

  const currentToken = typeof current.worker_node_id === 'string' && current.worker_node_id
    ? current.worker_node_id
    : null;
  if (currentToken && currentToken !== token && hasFreshHeartbeat(current.last_heartbeat, { now, staleAfterMs }) && current.status !== 'idle') {
    // A fresh DB heartbeat normally protects a live owner. During redeploy,
    // use the lease-token mapping to verify its worker process is still alive.
    if (!redis || typeof redis.get !== 'function') return false;
    let previousWorkerNodeId;
    try {
      previousWorkerNodeId = await redis.get(getStreamOwnerMappingKey(currentToken));
      if (!previousWorkerNodeId) return false;
      if (await redis.get(`worker:heartbeat:${previousWorkerNodeId}`)) return false;
    } catch {
      return false;
    }
  }

  // Fenced atomic claim: only update if the row still matches the ownership
  // state we observed. If another worker claimed it between our SELECT and this
  // UPDATE, the WHERE clause matches no rows and we do not become the owner.
  const claimPayload = { ...updates, worker_node_id: token };
  let query = database
    .from('streams')
    .update(mode === 'supabase' ? buildStreamRuntimePatch(claimPayload) : claimPayload)
    .eq('id', streamId);
  if (currentToken) {
    query = query.eq('worker_node_id', currentToken);
  } else {
    query = query.is('worker_node_id', null);
  }

  // Compare the value that was read. This is the fencing step: if another
  // caller wins between SELECT and UPDATE, this conditional update affects no
  // rows and the caller must not launch or continue FFmpeg.
  if (current.status === null || current.status === undefined) query = query.is('status', null);
  else query = query.eq('status', current.status);

  for (const column of ['last_heartbeat', 'updated_at']) {
    query = current[column] == null ? query.is(column, null) : query.eq(column, current[column]);
  }

  const { data, error } = await query.select('id').maybeSingle();
  if (error) throw error;
  return Boolean(data);
}

/**
 * Apply a state transition only when this process still owns the stream. A
 * release is also fenced before clearing the token, so an old owner cannot
 * clear a newer owner's claim.
 */
/**
 * @param {any} database
 * @param {{ streamId: string, token: string, updates?: Record<string, unknown>, release?: boolean }} options
 */
export async function updateStreamWhenOwned(database, {
  streamId,
  token,
  updates = {},
  release = false,
  mode = DATA_STORE,
  ownerId,
  dataDir,
  streamsFile,
} = {}) {
  if (!database?.from || typeof streamId !== 'string' || !streamId || typeof token !== 'string' || !token) {
    throw new TypeError('A database client, stream ID, and ownership token are required.');
  }

  const payload = release
    ? { ...updates, worker_node_id: null, last_heartbeat: null }
    : updates;
  if (mode === 'json' && dataDir && streamsFile) {
    const current = await getStream(database, streamsFile, streamId, mode, ownerId);
    if (!current || current.worker_node_id !== token) return false;
    return Boolean(await updateStream(database, dataDir, streamsFile, streamId, ownerId, payload, {
      mode, expectedStatus: current.status, expectedUpdatedAt: current.updated_at,
    }));
  }
  const { data, error } = await database
    .from('streams')
    .update(mode === 'supabase' ? buildStreamRuntimePatch(payload) : payload)
    .eq('id', streamId)
    .eq('worker_node_id', token)
    .select('id')
    .maybeSingle();
  if (error) throw error;
  return Boolean(data);
}

/**
 * Reconcile a user's stream records before a new start.
 *
 * - Deletes terminal records (status 'failed' / 'stopped') owned by the user,
 *   except the stream being started, so stale stopped records cannot cause
 *   split ownership or distributed stream lock conflicts.
 * - Reclaims stale active records (expired heartbeat) owned by the user,
 *   except the stream being started, setting them back to 'idle'.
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
  mode = DATA_STORE,
  dataDir,
  streamsFile,
} = {}) {
  if (!database?.from || typeof userId !== 'string' || !userId) {
    return { deleted: 0, reclaimed: 0 };
  }

  if (mode === 'json' && dataDir && streamsFile) {
    const rows = await listStreams(database, streamsFile, mode, userId);
    let deleted = 0;
    for (const row of rows) {
      if (row.id === exceptStreamId || !['failed', 'stopped'].includes(row.status)) continue;
      if (await deleteStream(database, dataDir, streamsFile, row.id, userId, { mode, allowedStatuses: ['failed', 'stopped'] })) deleted++;
    }
    const reclaimed = await reconcileStaleStreamRecords(database, { userId, exceptStreamId, now, staleAfterMs, mode, dataDir, streamsFile });
    return { deleted, reclaimed };
  }

  let deleted = 0;

  // Delete terminal (stopped/failed) records for this user except the stream being started.
  const { data: terminalRows, error: terminalError } = await database
    .from('streams')
    .select('id')
    .eq('user_id', userId)
    .in('status', ['failed', 'stopped']);
  if (terminalError) throw terminalError;

  for (const row of Array.isArray(terminalRows) ? terminalRows : []) {
    if (row.id === exceptStreamId) continue;
    const { error } = await database
      .from('streams')
      .delete()
      .eq('id', row.id)
      .eq('user_id', userId)
      .in('status', ['failed', 'stopped']);
    if (error) throw error;
    deleted++;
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
