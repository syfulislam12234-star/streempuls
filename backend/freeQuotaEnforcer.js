export const FREE_LIFETIME_LIMIT_SECONDS = 3600;
export const FREE_QUOTA_EXHAUSTED_MESSAGE = 'The Free streaming limit of 1 hour (3,600 seconds) in the rolling 72-hour (3-day) window has been reached. Upgrade to a paid plan to continue streaming.';

import { FREE_STREAM_LIMIT_SECONDS, FREE_QUOTA_EXHAUSTED_REASON, FREE_TRIAL_EXPIRED_REASON, getEffectiveQuotaTier as getQuotaTier, getRollingFreeUsageSeconds, isFreeTrialExpired, loadFreeQuotaUsageEvents, loadQuotaProfile, recordFreeQuotaUsageWithLimit } from './freeStreamQuota.js';

export function createQuotaFlushStopCallback({ stop, setStopPending, logger = console }) {
  return (reason) => {
    setStopPending?.(true);
    try {
      void Promise.resolve().then(() => stop(reason)).catch((error) => {
        logger.error(`[Free Quota] Stop failed: ${error?.message || error}`);
      });
    } catch (error) {
      logger.error(`[Free Quota] Stop failed: ${error?.message || error}`);
    }
    return Promise.resolve();
  };
}

export function inspectFreeQuotaAtWorkerEntry(profile, nowMs = Date.now()) {
  const tier = profile?.role === 'admin' || profile?.role === 'super_admin'
    ? 'admin'
    : getQuotaTier(profile, nowMs);
  const usedSeconds = getRollingFreeUsageSeconds(profile?.free_stream_usage_events, nowMs);
  return {
    tier,
    allowed: tier !== 'free' || usedSeconds < FREE_STREAM_LIMIT_SECONDS,
    usedSeconds,
    maxSeconds: FREE_STREAM_LIMIT_SECONDS,
  };
}

export function createFreeQuotaUsageLoader(database) {
  return async (profileOrUserId, nowMs = Date.now()) => {
    const userId = typeof profileOrUserId === 'string' ? profileOrUserId : profileOrUserId?.id;
    const profile = await loadQuotaProfile(database, userId);
    if (profile?.role === 'admin' || profile?.role === 'super_admin' || getQuotaTier(profile, nowMs) !== 'free') return { paid: true };
    return loadFreeQuotaUsageEvents(database, userId, nowMs);
  };
}

export function createFreeQuotaProfileLoader(database) {
  return (userId) => loadQuotaProfile(database, userId);
}

export function createFreeQuotaUsageRecorder(database) {
  return async ({ userId, streamId, seconds, nowMs = Date.now() }) => {
    const profile = await loadQuotaProfile(database, userId);
    if (profile?.role === 'admin' || profile?.role === 'super_admin' || getQuotaTier(profile, nowMs) !== 'free') {
      return { paid: true, tracked: false, exhausted: false };
    }
    return recordFreeQuotaUsageWithLimit(database, { userId, streamId, seconds, nowMs });
  };
}

export function createFreeQuotaStartAuthorizer({ getProfile, loadUsage, isAdmin = false, now = Date.now }) {
  return async () => {
    if (isAdmin) return { allowed: true };
    let profile = await getProfile();
    if (!profile) return { allowed: true };
    if (profile.role === 'admin' || profile.role === 'super_admin') return { allowed: true };
    if (getQuotaTier(profile, now()) !== 'free') return { allowed: true };
    if (loadUsage) {
      profile = { ...profile, free_stream_usage_events: await loadUsage(profile, now()) };
    }
    const quota = inspectFreeQuotaAtWorkerEntry(profile, now());
    if (quota.tier !== 'free') return { allowed: true };
    const result = {
      ...quota,
      remainingSeconds: Math.max(0, quota.maxSeconds - quota.usedSeconds),
    };
    if (quota.allowed) result.freePlan = true;
    return result;
  };
}

export function createFreeQuotaEnforcer({
  streamId,
  userId,
  usedAtStart,
  startedAt = Date.now(),
  isActive = () => true,
  getUsage = async () => [],
  getProfile = async () => null,
  recordUsage = async () => {},
  stop,
  clock = Date.now,
  schedule = setInterval,
  cancel = clearInterval,
  logger = console,
  limitSeconds = FREE_STREAM_LIMIT_SECONDS,
}) {
  let timer = null;
  let fired = false;
  let stopping = false;
  let cleared = false;
  let inactive = false;
  let tickPromise = Promise.resolve();
  let usedSecondsAtStart = Math.max(0, Math.floor(Number(usedAtStart) || 0));
  const stopOnce = async (reason = FREE_QUOTA_EXHAUSTED_REASON) => {
    if (fired || stopping || cleared) return;
    stopping = true;
    if (timer !== null) cancel(timer);
    timer = null;
    logger.error(`[Free Quota] ${reason} for stream ${streamId}; stopping FFmpeg.`);
    try {
      await stop(reason);
    } catch (error) {
      logger.error(`[Free Quota] Stop failed for stream ${streamId}: ${error?.message || error}`);
    } finally {
      fired = true;
    }
  };
  const tick = () => {
    if (fired || stopping || cleared || inactive) return;
    if (!isActive()) {
      if (timer !== null) cancel(timer);
      timer = null;
      cleared = true;
      fired = true;
      inactive = true;
      return;
    }
    tickPromise = tickPromise.then(async () => {
      const latestProfile = await getProfile(userId);
      if ((latestProfile?.role === 'admin' || latestProfile?.role === 'super_admin')
        || getQuotaTier(latestProfile, clock()) !== 'free') { cleared = true; if (timer !== null) cancel(timer); timer = null; return; }
      if (latestProfile?.free_plan_claimed && isFreeTrialExpired(latestProfile, clock())) return stopOnce(FREE_TRIAL_EXPIRED_REASON);
      const currentEvents = await getUsage(userId, clock());
      if (currentEvents?.paid === true) { cleared = true; if (timer !== null) cancel(timer); timer = null; return; }
      const currentUsed = getRollingFreeUsageSeconds(currentEvents, clock());
      usedSecondsAtStart = currentUsed;
      if (currentUsed >= limitSeconds) return stopOnce();
      const result = await recordUsage({ userId, streamId, seconds: 1, nowMs: clock() });
      if (result?.paid) { cleared = true; if (timer !== null) cancel(timer); timer = null; return; }
      if (result?.expired) return stopOnce(FREE_TRIAL_EXPIRED_REASON);
      usedSecondsAtStart = Number(result?.used_seconds ?? result?.usedSeconds) || currentUsed + 1;
      if (result?.exhausted || usedSecondsAtStart >= limitSeconds) {
        const finalProfile = await getProfile(userId);
        if (finalProfile?.role === 'admin' || finalProfile?.role === 'super_admin'
          || getQuotaTier(finalProfile, clock()) !== 'free') { cleared = true; if (timer !== null) cancel(timer); timer = null; return; }
        await stopOnce();
      }
    }).catch((error) => logger.error(`[Free Quota] Usage accounting failed for stream ${streamId}: ${error?.message || error}`));
  };
  timer = schedule(tick, 1000);
  timer?.unref?.();
  return {
    tick,
    get usedSeconds() { return usedSecondsAtStart; },
    get tickPromise() { return tickPromise; },
    clear() {
      cleared = true;
      if (timer !== null) cancel(timer);
      timer = null;
      return tickPromise;
    },
    get fired() { return fired; },
  };
}

export async function reconcileExhaustedFreeStreams({
  rows,
  loadProfile,
  loadUsage,
  activeStreams,
  stop,
  nowMs = Date.now(),
  limitSeconds = FREE_STREAM_LIMIT_SECONDS,
}) {
  const pending = [];
  const profiles = new Map();
  const stoppedIds = new Set();
  for (const row of rows || []) {
    if (!['live', 'active', 'reconnecting', 'starting'].includes(String(row.status).toLowerCase())) continue;
    let profile = profiles.get(row.user_id);
    if (profile === undefined) {
      profile = await loadProfile(row.user_id);
      profiles.set(row.user_id, profile || null);
    }
    if (profile?.role === 'admin' || profile?.role === 'super_admin') continue;
    const quota = inspectFreeQuotaAtWorkerEntry(profile, nowMs);
    const usageEvents = loadUsage ? await loadUsage(row.user_id, nowMs) : profile?.free_stream_usage_events || [];
    if (usageEvents?.paid === true) continue;
    quota.usedSeconds = getRollingFreeUsageSeconds(usageEvents, nowMs);
    if (quota.tier !== 'free' || (quota.usedSeconds < limitSeconds && !(profile?.free_plan_claimed && isFreeTrialExpired(profile, nowMs)))) continue;
    const controller = activeStreams.get(row.id);
    if (!controller || stoppedIds.has(row.id)) continue;
    stoppedIds.add(row.id);
    pending.push(Promise.resolve().then(() => stop(row.id, controller,
      profile?.free_plan_claimed && isFreeTrialExpired(profile, nowMs) ? FREE_TRIAL_EXPIRED_REASON : FREE_QUOTA_EXHAUSTED_REASON)));
  }
  await Promise.all(pending);
  return pending.length;
}