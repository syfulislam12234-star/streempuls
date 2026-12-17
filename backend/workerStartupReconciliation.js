import { getStreamLeaseKey } from './streamLeaseRunner.js';

const DEFAULT_STOP_STALE_AFTER_MS = 10_000;

function addObservedValueFilter(query, column, value) {
  return value === null || value === undefined
    ? query.is(column, null)
    : query.eq(column, value);
}

function applyObservedRowFilters(query, row) {
  let update = query.eq('id', row.id);
  for (const column of ['status', 'worker_node_id', 'last_heartbeat', 'updated_at']) {
    update = addObservedValueFilter(update, column, row[column]);
  }
  return update;
}

/**
 * Persist startup recovery only when the current Worker proves the stream is
 * in its local activeStreams map and still owns the matching lease token and child.
 */
export async function reconcileStaleStartupRow({
  database,
  redis,
  activeStreams,
  stopLocalStream,
  row,
  staleCutoff,
  now = new Date().toISOString(),
  redisLookupTimeoutMs = 3_000,
  logger = console,
}) {
  const controller = activeStreams?.get(row.id);
  const child = controller?.child;
  if (!controller || !controller.leaseToken || controller.leaseToken !== row.worker_node_id
    || !child || !Number.isInteger(child.pid) || child.pid !== row.ffmpeg_pid
    || child.exitCode != null || child.signalCode != null) {
    logger.warn(`[Worker Boot] Cannot prove local FFmpeg ownership for ${row.id}; preserving its stream state for verification.`);
    return false;
  }

  // Redis is a conflict check only; a missing/expired lease never proves that
  // an FFmpeg process has exited. The local controller and child are decisive.
  let redisRead;
  let timeout;
  try {
    redisRead = redis.get(getStreamLeaseKey(row.id));
    const leaseOwner = await Promise.race([
      redisRead,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Redis lease lookup timed out.')), redisLookupTimeoutMs);
        timeout.unref?.();
      }),
    ]);
    if (leaseOwner && leaseOwner !== controller.leaseToken) {
      logger.warn(`[Worker Boot] Redis lease for ${row.id} belongs to another owner; preserving its stream state.`);
      return false;
    }
  } catch (error) {
    logger.warn(`[Worker Boot] Could not verify Redis conflict state for ${row.id}; preserving its stream state:`, error?.message || error);
    return false;
  } finally {
    if (timeout) clearTimeout(timeout);
  }

  if (activeStreams.get(row.id) !== controller || controller.leaseToken !== row.worker_node_id) {
    logger.warn(`[Worker Boot] Local stream ownership for ${row.id} changed during reconciliation; preserving its stream state.`);
    return false;
  }

  try {
    if (activeStreams.get(row.id) !== controller || controller.child !== child) return false;
    const stopped = await stopLocalStream(controller, row, child);
    if (!stopped || activeStreams.has(row.id) || controller.child !== child
      || (child.exitCode == null && child.signalCode == null)) {
      logger.warn(`[Worker Boot] Local FFmpeg stop for ${row.id} was not confirmed; preserving its stream state.`);
      return false;
    }

    let update = database.from('streams').update({
      status: 'stopped',
      ffmpeg_pid: null,
      worker_node_id: null,
      last_heartbeat: null,
      updated_at: now,
      last_stopped_at: now,
    });
    update = applyObservedRowFilters(update, row);
    const { data, error } = await update.select('id').maybeSingle();
    if (error) throw error;
    return Boolean(data);
  } catch (error) {
    logger.warn(`[Worker Boot] Could not complete local recovery for ${row.id}; preserving its stream state:`, error?.message || error);
    return false;
  }
}

/** Reconcile stale startup rows without stopping processes from another Worker. */
export async function reconcileWorkerStartup({
  database,
  redis,
  nowMs = Date.now(),
  staleAfterMs = DEFAULT_STOP_STALE_AFTER_MS,
  onStaleStopping,
  activeStreams,
  stopLocalStream,
  loadProfile,
  getEffectiveQuotaTier = (profile) => String(profile?.plan_tier || profile?.subscription_tier || 'free').toLowerCase(),
  redisLookupTimeoutMs = 3_000,
  logger = console,
}) {
  const now = new Date(nowMs).toISOString();
  const staleCutoff = new Date(nowMs - staleAfterMs).toISOString();

  try {
    const { data: transitional, error: transitionalError } = await database.from('streams')
      .select('id,status,worker_node_id,last_heartbeat,updated_at,ffmpeg_pid')
      .in('status', ['stopping', 'starting']);
    if (transitionalError) throw transitionalError;

    for (const row of transitional || []) {
      const heartbeat = Date.parse(row.last_heartbeat || '');
      const updatedAt = Date.parse(row.updated_at || '');
      if ((Number.isFinite(heartbeat) && heartbeat >= nowMs - staleAfterMs)
        || (row.status === 'starting' && !Number.isFinite(heartbeat)
          && Number.isFinite(updatedAt) && updatedAt >= nowMs - staleAfterMs)) continue;
      if (row.status === 'stopping') {
        if (!activeStreams?.has(row.id)) {
          if (row.ffmpeg_pid == null && row.worker_node_id == null) {
            let update = database.from('streams').update({
              status: 'stopped',
              ffmpeg_pid: null,
              worker_node_id: null,
              last_heartbeat: null,
              updated_at: now,
              last_stopped_at: now,
            }).eq('id', row.id).eq('status', 'stopping')
              .is('ffmpeg_pid', null).is('worker_node_id', null);
            update = addObservedValueFilter(update, 'last_heartbeat', row.last_heartbeat);
            update = addObservedValueFilter(update, 'updated_at', row.updated_at);
            const { error } = await update;
            if (error) throw error;
            continue;
          }
          logger.warn(`[Worker Boot] No local FFmpeg controller for stale stopping stream ${row.id}; preserving state for verification.`);
          continue;
        }
        await (onStaleStopping || reconcileStaleStartupRow)({
          database,
          redis,
          activeStreams,
          stopLocalStream,
          row,
          staleCutoff,
          now,
          redisLookupTimeoutMs,
          logger,
        });
        continue;
      }

      if (!activeStreams?.has(row.id)) {
        logger.warn(`[Worker Boot] No local FFmpeg controller for stale ${row.status} stream ${row.id}; preserving state for verification.`);
        continue;
      }
      await reconcileStaleStartupRow({ database, redis, activeStreams, stopLocalStream, row, staleCutoff, now, redisLookupTimeoutMs, logger });
    }

    const { data: liveRows, error: liveError } = await database.from('streams')
        .select('id,user_id,status,ffmpeg_pid,worker_node_id,last_heartbeat,updated_at')
      .in('status', ['live', 'active', 'reconnecting']);
    if (liveError) throw liveError;

    for (const row of liveRows || []) {
      const heartbeat = Date.parse(row.last_heartbeat || '');
      if (!Number.isFinite(heartbeat) || heartbeat < nowMs - staleAfterMs) {
        if (!activeStreams?.has(row.id)) {
          let leaseOwner;
          try {
            leaseOwner = await redis.get(getStreamLeaseKey(row.id));
          } catch (error) {
            logger.warn(`[Worker Boot] Could not verify lease for stale stream ${row.id}; preserving its state:`, error?.message || error);
            continue;
          }
          if (leaseOwner) continue;
          let tier = 'free';
          try {
            const profile = await loadProfile?.(row.user_id);
            tier = String(getEffectiveQuotaTier(profile) || 'free').toLowerCase();
          } catch (error) {
            logger.warn(`[Worker Boot] Could not verify plan for stale stream ${row.id}; preserving its state:`, error?.message || error);
            continue;
          }
          if (!['weekly', 'basic', 'pro', 'business'].includes(tier)) continue;
          let update = database.from('streams').update({
            status: 'idle', ffmpeg_pid: null, worker_node_id: null,
            last_heartbeat: null, updated_at: now,
          }).eq('id', row.id).eq('status', row.status);
          for (const column of ['worker_node_id', 'ffmpeg_pid', 'last_heartbeat', 'updated_at']) {
            update = addObservedValueFilter(update, column, row[column]);
          }
          const { data: reclaimed, error: reclaimError } = await update.select('id').maybeSingle();
          if (reclaimError) throw reclaimError;
          if (!reclaimed) continue;
          logger.warn(`[Worker Boot] Reclaimed stale paid ${row.status} stream ${row.id}; no local controller or Redis lease exists.`);
          continue;
        }
        await reconcileStaleStartupRow({ database, redis, activeStreams, stopLocalStream, row, staleCutoff, now, redisLookupTimeoutMs, logger });
      }
    }
  } catch (error) {
    logger.error('[Worker Boot] Stream reconciliation failed:', error?.message || error);
  }
}