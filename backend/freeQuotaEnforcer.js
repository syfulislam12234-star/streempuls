export const FREE_LIFETIME_LIMIT_SECONDS = 3600;
export const FREE_QUOTA_EXHAUSTED_REASON = 'Free lifetime streaming quota exhausted';
export const FREE_QUOTA_EXHAUSTED_MESSAGE = 'Free lifetime streaming quota exhausted. Upgrade to a paid plan to continue streaming.';

import { getEffectiveQuotaTier } from './freePlanQuota.js';

function profileWithAdminRole(profile) {
  return profile && (profile.role === 'admin' || profile.role === 'super_admin')
    ? { ...profile, role: 'admin' }
    : profile;
}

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
  const tier = getEffectiveQuotaTier(profileWithAdminRole(profile), nowMs);
  const usedSeconds = Math.max(0, Math.floor(Number(profile?.free_seconds_used) || 0));
  return {
    tier,
    allowed: tier === 'admin' || tier !== 'free' || (profile?.free_plan_claimed === true && usedSeconds < FREE_LIFETIME_LIMIT_SECONDS),
    usedSeconds,
    maxSeconds: FREE_LIFETIME_LIMIT_SECONDS,
  };
}

export function createFreeQuotaStartAuthorizer({ getProfile, isAdmin = false, now = Date.now }) {
  return async () => {
    if (isAdmin) return { allowed: true };
    const profile = await getProfile();
    if (!profile) return { allowed: true };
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
  rpc,
  stop,
  clock = Date.now,
  schedule = setInterval,
  cancel = clearInterval,
  logger = console,
  limitSeconds = FREE_LIFETIME_LIMIT_SECONDS,
}) {
  let timer = null;
  let fired = false;
  let stopping = false;
  let cleared = false;
  let inactive = false;
  const used = Math.max(0, Math.floor(Number(usedAtStart) || 0));
  const startedAtMs = typeof startedAt === 'number' ? startedAt : Date.parse(startedAt);
  const stopOnce = async () => {
    if (fired || stopping || cleared) return;
    stopping = true;
    if (timer !== null) cancel(timer);
    timer = null;
    logger.error(`[Free Quota] Hard limit reached for stream ${streamId}; stopping FFmpeg.`);
    try {
      const result = await rpc('consume_free_stream_seconds', {
        p_user_id: userId,
        p_seconds: limitSeconds,
        p_max_seconds: limitSeconds,
      });
      const error = result?.error || (result?.code ? result : null);
      if (error) logger.error(`[Free Quota] consume_free_stream_seconds RPC failed: ${error.code || 'unknown'} ${error.message || error}`);
    } catch (error) {
      logger.error(`[Free Quota] consume_free_stream_seconds RPC failed: ${error?.code || 'unknown'} ${error?.message || error}`);
    }
    try {
      await stop(FREE_QUOTA_EXHAUSTED_REASON);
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
    const elapsed = Math.max(0, Math.floor((clock() - startedAtMs) / 1000));
    if (used + elapsed >= limitSeconds) {
      void stopOnce().catch((error) => logger.error(`[Free Quota] Enforcement failed for stream ${streamId}: ${error?.message || error}`));
    }
  };
  timer = schedule(tick, 1000);
  timer?.unref?.();
  return {
    tick,
    clear() {
      cleared = true;
      if (timer !== null) cancel(timer);
      timer = null;
    },
    get fired() { return fired; },
  };
}

export async function reconcileExhaustedFreeStreams({
  rows,
  loadProfile,
  activeStreams,
  stop,
  nowMs = Date.now(),
  limitSeconds = FREE_LIFETIME_LIMIT_SECONDS,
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
    const quota = inspectFreeQuotaAtWorkerEntry(profileWithAdminRole(profile), nowMs);
    if (quota.tier !== 'free' || quota.usedSeconds < limitSeconds) continue;
    const controller = activeStreams.get(row.id);
    if (!controller || stoppedIds.has(row.id)) continue;
    stoppedIds.add(row.id);
    pending.push(Promise.resolve().then(() => stop(row.id, controller, FREE_QUOTA_EXHAUSTED_REASON)));
  }
  await Promise.all(pending);
  return pending.length;
}