import { getEffectiveQuotaTier } from './freeStreamQuota.js';
import { isStreamManuallyStopped, markStreamManuallyStopped } from './freeStreamStopIntent.js';

export function isFreeTierProfile(profile) {
  return profile?.role !== 'admin' && profile?.role !== 'super_admin'
    && getEffectiveQuotaTier(profile) === 'free';
}

export async function discardFreeStreamStartJobs(queue, streamId, logger = console) {
  if (!queue || !streamId) return 0;
  const states = ['active', 'wait', 'waiting', 'delayed', 'paused', 'waiting-children', 'prioritized', 'failed'];
  const jobs = await queue.getJobs(states, 0, -1);
  const matching = jobs.filter((job) => job.name === 'start-stream' && job.data?.streamId === streamId);
  let discarded = 0;
  for (const job of matching) {
    try {
      if (await job.getState() === 'active') {
        await job.discard();
        logger.warn(`[Free Stream Recovery] Active start job ${job.id} for ${streamId} marked unrecoverable.`);
        continue;
      }
      await job.remove();
      discarded++;
    } catch (error) {
      logger.warn(`[Free Stream Recovery] Could not discard start job ${job.id} for ${streamId}:`, error?.message || error);
    }
  }
  return discarded;
}

export async function stopFreeStreamRow({ database, row, now = new Date().toISOString() }) {
  const status = String(row?.status || '').toLowerCase();
  if (!['queued', 'starting', 'live', 'active', 'running', 'reconnecting', 'stopping', 'stopped', 'failed'].includes(status)) return false;
  let query = database.from('streams').update({
    status: 'stopped',
    ffmpeg_pid: null,
    worker_node_id: null,
    last_heartbeat: null,
    updated_at: now,
    last_stopped_at: now,
  }).eq('id', row.id).eq('user_id', row.user_id).eq('status', row.status);
  for (const column of ['worker_node_id', 'ffmpeg_pid', 'last_heartbeat', 'updated_at']) {
    query = row[column] == null ? query.is(column, null) : query.eq(column, row[column]);
  }
  const { data, error } = await query.select('id').maybeSingle();
  if (error) throw error;
  return Boolean(data);
}

export async function reconcileFreeStreamRows({ database, queue, redis, activeStreams = new Map(), pendingStreamStarts = new Map(), stopLocalStream, workerBootedAtMs = Date.now(), now = new Date().toISOString(), logger = console }) {
  const queuedJobs = queue ? await queue.getJobs(['active', 'wait', 'waiting', 'delayed', 'paused', 'waiting-children', 'prioritized', 'failed'], 0, -1) : [];
  for (const job of queuedJobs) {
    if (job.name !== 'start-stream' || !job.data?.streamId || !job.data?.userId) continue;
    if (redis) {
      try {
        if (await isStreamManuallyStopped(redis, job.data.streamId)) {
          await discardFreeStreamStartJobs(queue, job.data.streamId, logger);
          continue;
        }
      } catch (intentError) {
        logger.warn(`[Free Stream Recovery] Could not verify stop intent for queued job ${job.id}; leaving it unchanged:`, intentError?.message || intentError);
        continue;
      }
    }
    const requestedAtMs = Date.parse(job.data.manualStartRequestedAt || '');
    if (Number.isFinite(requestedAtMs) && requestedAtMs >= workerBootedAtMs) continue;
    try {
      const { data: profile, error: profileError } = await database.from('profiles')
        .select('role,plan_tier,subscription_tier,expires_at,subscription_status,paid_plan_tier,paid_plan_expires_at')
        .eq('id', job.data.userId).maybeSingle();
      if (profileError) throw profileError;
      if (profile && isFreeTierProfile(profile)) await discardFreeStreamStartJobs(queue, job.data.streamId, logger);
    } catch (profileError) {
      logger.warn(`[Free Stream Recovery] Could not verify queued job ${job.id}; leaving it unchanged:`, profileError?.message || profileError);
    }
  }
  const { data: rows, error } = await database.from('streams')
    .select('id,user_id,status,ffmpeg_pid,worker_node_id,last_heartbeat,updated_at')
    .in('status', ['idle', 'queued', 'starting', 'live', 'active', 'running', 'reconnecting', 'stopping', 'stopped', 'failed']);
  if (error) throw error;

  const cutoff = Date.now() - 10_000;
  for (const row of rows || []) {
    const rowStatus = String(row.status).toLowerCase();
    const isStopping = rowStatus === 'stopping';
    if (redis) {
      try {
        if (await isStreamManuallyStopped(redis, row.id)) {
          await discardFreeStreamStartJobs(queue, row.id, logger);
          // A stop marker suppresses ordinary recovery, not finalization of a
          // row already committed to stopping.
          if (!isStopping) continue;
        }
      } catch (intentError) {
        logger.warn(`[Free Stream Recovery] Could not verify stop intent for ${row.id}; skipping recovery:`, intentError?.message || intentError);
        continue;
      }
    }
    const heartbeat = Date.parse(row.last_heartbeat || '');
    const updatedAt = Date.parse(row.updated_at || '');
    // During startup, the worker claims the row before it downloads/probes media;
    // its periodic heartbeat is not installed until FFmpeg spawns. Treat a
    // recent updated_at as the startup heartbeat during that window so a slow
    // cache download is not stopped by the 5-second Free-row reconciler.
    const freshStartup = rowStatus === 'starting' && Number.isFinite(updatedAt) && updatedAt >= cutoff;
    const hasPendingStartJob = queuedJobs.some((job) => job.name === 'start-stream'
      && job.data?.streamId === row.id
      && ['active', 'wait', 'waiting', 'delayed', 'paused', 'waiting-children', 'prioritized'].includes(job.state));
    const startupInProgress = rowStatus === 'starting'
      && (pendingStreamStarts.has(row.id) || hasPendingStartJob);
    const stale = !startupInProgress && !freshStartup
      && (!Number.isFinite(heartbeat) || heartbeat < cutoff);
    if (rowStatus === 'idle') continue;
    const isStopped = rowStatus === 'stopped';
    const isFailed = rowStatus === 'failed';
    const explicitlyTerminal = isStopped || isFailed;
    const freshExplicitStart = queuedJobs.some((job) => job.name === 'start-stream'
      && job.data?.streamId === row.id
      && Date.parse(job.data?.manualStartRequestedAt || '') >= workerBootedAtMs);
    const hasNoProcessOrJob = row.ffmpeg_pid == null
      && !activeStreams.has(row.id)
      && !pendingStreamStarts.has(row.id)
      && !queuedJobs.some((job) => job.name === 'start-stream' && job.data?.streamId === row.id && ['active', 'wait', 'waiting', 'delayed', 'paused', 'waiting-children', 'prioritized'].includes(job.state));
    if (!stale && !isStopped && !isFailed && !isStopping) continue;
    if (freshExplicitStart && !explicitlyTerminal) continue;
    let profile;
    try {
      const { data, error: profileError } = await database.from('profiles')
        .select('role,plan_tier,subscription_tier,expires_at,subscription_status,paid_plan_tier,paid_plan_expires_at')
        .eq('id', row.user_id).maybeSingle();
      if (profileError) throw profileError;
      profile = data;
    } catch (profileError) {
      logger.warn(`[Free Stream Recovery] Could not verify profile for ${row.id}; leaving stream unchanged:`, profileError?.message || profileError);
      continue;
    }
    if (!profile || !isFreeTierProfile(profile)) continue;

    const pending = pendingStreamStarts.get(row.id);
    if (pending && isStopped && redis) {
      try { await markStreamManuallyStopped(redis, row.id); }
      catch (intentError) {
        logger.warn(`[Free Stream Recovery] Could not persist terminal stop intent for ${row.id}; skipping cancellation:`, intentError?.message || intentError);
        continue;
      }
    }
    pending?.abortController?.abort();
    await discardFreeStreamStartJobs(queue, row.id, logger);

    const controller = activeStreams.get(row.id);
    if (explicitlyTerminal && controller) {
      controller.isIntentionalStop = true;
      controller.cancelRestart?.();
      const stopped = stopLocalStream
        ? await stopLocalStream(controller, row)
        : await controller.stop('Free stream terminal-state enforcement');
      if (!stopped) {
        logger.warn(`[Free Stream Recovery] Could not confirm process stop for terminal stream ${row.id}.`);
        continue;
      }
    }
    if (controller && !explicitlyTerminal) {
      controller.isIntentionalStop = true;
      controller.cancelRestart?.();
      const stopped = stopLocalStream
        ? await stopLocalStream(controller, row)
        : await controller.stop('Free stream recovery enforcement');
      if (!stopped) {
        logger.warn(`[Free Stream Recovery] Could not confirm local process stop for ${row.id}; retrying on heartbeat.`);
        continue;
      }
    }
    const stopped = await stopFreeStreamRow({ database, row, now });
    if (stopped || isStopped) await discardFreeStreamStartJobs(queue, row.id, logger);
  }
}