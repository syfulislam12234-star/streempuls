import { FREE_QUOTA_EXHAUSTED_REASON, FREE_STREAM_LIMIT_SECONDS, FREE_TRIAL_EXPIRED_REASON, getEffectiveQuotaTier, getRollingFreeUsageSeconds, isFreeTrialExpired } from './freeStreamQuota.js';
import { isStreamManuallyStopped, markStreamManuallyStopped } from './freeStreamStopIntent.js';
import { getStreamLeaseKey } from './streamLeaseRunner.js';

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
      const state = typeof job.getState === 'function' ? await job.getState() : job.state;
      if (state === 'active') {
        // An active job is owned by a Worker and may already have spawned FFmpeg.
        // Discarding it from reconciliation corrupts normal BullMQ startup/recovery.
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

export async function stopFreeStreamRow({ database, row, redis, now = new Date().toISOString() }) {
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
  if (!data) return false;
  if (typeof redis?.publish === 'function') {
    const payload = JSON.stringify({
      streamId: row.id,
      status: 'stopped',
      health_status: 'warning',
      timestamp: now,
    });
    await Promise.all([
      redis.publish(`stream:telemetry:${row.id}`, payload).catch(() => {}),
      redis.publish('stream-telemetry-events', payload).catch(() => {}),
    ]);
  }
  return true;
}

export async function reconcileFreeStreamRows({ database, queue, redis, activeStreams = new Map(), pendingStreamStarts = new Map(), stopLocalStream, workerBootedAtMs = Date.now(), now = new Date().toISOString(), logger = console }) {
  const queuedJobs = queue ? await queue.getJobs(['active', 'wait', 'waiting', 'delayed', 'paused', 'waiting-children', 'prioritized', 'failed'], 0, -1) : [];
  for (const job of queuedJobs) {
    if (typeof job.getState === 'function') {
      try {
        job.state = await job.getState();
      } catch {
        // Keep an unknown/transitional state out of stale-start cleanup.
        job.state = 'unknown';
      }
    }
  }
  const freshExplicitStartByStream = new Map();
  for (const job of queuedJobs) {
    if (job.name !== 'start-stream' || !job.data?.streamId || !job.data?.userId) continue;
    const state = job.state || 'unknown';
    if (state === 'active') continue;
    const requestedAt = Date.parse(job.data.manualStartRequestedAt || '');
    if (redis) {
      try {
        const stopped = await isStreamManuallyStopped(redis, job.data.streamId, job.data.manualStartRequestedAt);
        if (stopped) {
          await discardFreeStreamStartJobs(queue, job.data.streamId, logger);
          continue;
        }
        if (Number.isFinite(requestedAt) && requestedAt >= workerBootedAtMs) {
          freshExplicitStartByStream.set(job.data.streamId, job.data.manualStartRequestedAt);
        }
      } catch (intentError) {
        logger.warn(`[Free Stream Recovery] Could not verify stop intent for queued job ${job.id}; leaving it unchanged:`, intentError?.message || intentError);
        continue;
      }
    } else if (Number.isFinite(requestedAt) && requestedAt >= workerBootedAtMs) {
      freshExplicitStartByStream.set(job.data.streamId, job.data.manualStartRequestedAt);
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
    const activeStartJob = queuedJobs.some((job) => job.name === 'start-stream'
      && job.data?.streamId === row.id && job.state === 'active');
    if (redis) {
      try {
        if (!activeStartJob && await isStreamManuallyStopped(redis, row.id)) {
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
    const freshStartup = rowStatus === 'starting' && (activeStartJob
      || (Number.isFinite(updatedAt) && updatedAt >= cutoff));
    const hasPendingStartJob = queuedJobs.some((job) => job.name === 'start-stream'
      && job.data?.streamId === row.id
      && ['active', 'wait', 'waiting', 'delayed', 'paused', 'waiting-children', 'prioritized'].includes(job.state));
    const hasValidOwnerHeartbeat = Boolean(row.worker_node_id)
      && Number.isFinite(heartbeat) && heartbeat >= cutoff;
    const locallyOwnedProcess = row.ffmpeg_pid != null && activeStreams.has(row.id);
    const startupInProgress = rowStatus === 'starting'
      && (pendingStreamStarts.has(row.id) || locallyOwnedProcess || hasPendingStartJob || hasValidOwnerHeartbeat);
    const reconnectInProgress = rowStatus === 'reconnecting'
      && (pendingStreamStarts.has(row.id) || activeStreams.has(row.id) || hasPendingStartJob || hasValidOwnerHeartbeat);
    const liveProcessInProgress = ['live', 'active', 'running'].includes(rowStatus) && locallyOwnedProcess;
    if (liveProcessInProgress) {
      try {
        const { data: profile, error: profileError } = await database.from('profiles')
          .select('role,plan_tier,subscription_tier,expires_at,subscription_status,paid_plan_tier,paid_plan_expires_at')
          .eq('id', row.user_id).maybeSingle();
        if (profileError) throw profileError;
        if (profile && isFreeTierProfile(profile)) {
          const nowMs = Date.parse(now) || Date.now();
          const { data: events, error: usageError } = await database.from('free_stream_usage_events')
            .select('seconds_used, recorded_at').eq('user_id', row.user_id);
          if (usageError) throw usageError;
          const usedSeconds = getRollingFreeUsageSeconds(events || [], nowMs);
          const trialExpired = Boolean(profile?.free_plan_claimed) && isFreeTrialExpired(profile, nowMs);
          if (usedSeconds >= FREE_STREAM_LIMIT_SECONDS || trialExpired) {
            await discardFreeStreamStartJobs(queue, row.id, logger);
            const controller = activeStreams.get(row.id);
            if (controller) {
              controller.isIntentionalStop = true;
              controller.cancelRestart?.();
              const stopped = stopLocalStream
                ? await stopLocalStream(controller, row)
                : await controller.stop(trialExpired ? FREE_TRIAL_EXPIRED_REASON : FREE_QUOTA_EXHAUSTED_REASON);
              if (!stopped) {
                logger.warn(`[Free Stream Recovery] Could not confirm quota process stop for live stream ${row.id}.`);
              }
            }
            continue;
          }
        }
      } catch (quotaError) {
        logger.warn(`[Free Stream Recovery] Could not verify exhausted quota for live stream ${row.id}; preserving it:`, quotaError?.message || quotaError);
      }
    }
    const stale = !startupInProgress && !reconnectInProgress && !freshStartup && !liveProcessInProgress
      && (!Number.isFinite(heartbeat) || heartbeat < cutoff);
    if (rowStatus === 'idle') continue;
    const isStopped = rowStatus === 'stopped';
    const isFailed = rowStatus === 'failed';
    const explicitlyTerminal = isStopped || isFailed;
    const freshExplicitStart = freshExplicitStartByStream.has(row.id)
      || queuedJobs.some((job) => job.name === 'start-stream'
        && job.data?.streamId === row.id
        && Date.parse(job.data?.manualStartRequestedAt || '') >= workerBootedAtMs);
    // The row list is a snapshot from before profile/quota/Redis lookups. A
    // fresh explicit start may have claimed this ID while those lookups ran;
    // never let an old terminal snapshot stop or clear that new owner.
    if (freshExplicitStart && explicitlyTerminal && !isStopping) continue;
    const hasNoProcessOrJob = row.ffmpeg_pid == null
      && !activeStreams.has(row.id)
      && !pendingStreamStarts.has(row.id)
      && !queuedJobs.some((job) => job.name === 'start-stream' && job.data?.streamId === row.id && ['active', 'wait', 'waiting', 'delayed', 'paused', 'waiting-children', 'prioritized'].includes(job.state));
    if (rowStatus === 'starting' && stale && hasNoProcessOrJob && !redis) {
      logger.warn(`[Free Stream Recovery] Cannot verify Redis lease for stale starting row ${row.id}; preserving it.`);
      continue;
    }
    if (rowStatus === 'starting' && stale && hasNoProcessOrJob && redis) {
      try {
        const leaseOwner = await redis.get(getStreamLeaseKey(row.id));
        if (leaseOwner) {
          logger.warn(`[Free Stream Recovery] Preserving stale starting row ${row.id}; Redis lease is still held.`);
          continue;
        }
        if (row.worker_node_id) {
          const { data: currentOwner, error: ownerError } = await database.from('streams')
            .select('worker_node_id,last_heartbeat,updated_at,status')
            .eq('id', row.id).maybeSingle();
          if (ownerError) throw ownerError;
          if (!currentOwner || currentOwner.status !== 'starting'
            || currentOwner.worker_node_id !== row.worker_node_id
            || currentOwner.last_heartbeat !== row.last_heartbeat
            || currentOwner.updated_at !== row.updated_at) {
            logger.warn(`[Free Stream Recovery] Ownership snapshot changed for stale starting row ${row.id}; preserving it.`);
            continue;
          }
        }
      } catch (leaseError) {
        logger.warn(`[Free Stream Recovery] Could not verify Redis lease for stale starting row ${row.id}; preserving it:`, leaseError?.message || leaseError);
        continue;
      }
    }
    if (!stale && !isStopped && !isFailed && !isStopping) continue;
    if (freshExplicitStart && ['queued', 'starting', 'reconnecting'].includes(rowStatus) && !explicitlyTerminal && !isStopping) continue;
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

    // Profile/quota lookups above can yield while a fresh start claims this
    // stream. Revalidate the observed row and local startup state immediately
    // before cancelling anything; the earlier row snapshot is not authority
    // to abort a newly active FFmpeg start.
    const { data: latestRow, error: latestRowError } = await database.from('streams')
      .select('status,ffmpeg_pid,worker_node_id,last_heartbeat,updated_at')
      .eq('id', row.id).maybeSingle();
    if (latestRowError) {
      logger.warn(`[Free Stream Recovery] Could not revalidate stream ${row.id} before recovery; preserving it:`, latestRowError?.message || latestRowError);
      continue;
    }
    if (!latestRow || ['status', 'ffmpeg_pid', 'worker_node_id', 'last_heartbeat', 'updated_at']
      .some((column) => latestRow[column] !== row[column])) continue;
    if (['queued', 'starting', 'reconnecting'].includes(rowStatus)
      && (pendingStreamStarts.has(row.id) || activeStreams.has(row.id)
        || queuedJobs.some((job) => job.name === 'start-stream' && job.data?.streamId === row.id && job.state === 'active'))) continue;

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
    if (explicitlyTerminal && activeStreams.get(row.id) !== controller) continue;
    const stopped = await stopFreeStreamRow({ database, row, redis, now });
    if (stopped || isStopped) await discardFreeStreamStartJobs(queue, row.id, logger);
  }
}