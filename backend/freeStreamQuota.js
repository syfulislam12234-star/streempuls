/** Serially account live Free-stream seconds and stop at the lifetime limit. */
export function isFreeQuotaExhausted(profile, maxSeconds = 3600) {
  return Math.max(0, Number(profile?.free_seconds_used) || 0) >= maxSeconds;
}

export function createFreeStreamQuota({ consumeSeconds, stop, maxSeconds = 3600 }) {
  let pendingSeconds = 0;
  let flushPromise = null;
  let stopped = false;

  const flush = () => {
    if (flushPromise) return flushPromise;
    flushPromise = (async () => {
      while (pendingSeconds > 0 && !stopped) {
        const seconds = pendingSeconds;
        pendingSeconds = 0;
        let result;
        try {
          result = await consumeSeconds(seconds);
        } catch (error) {
          pendingSeconds += seconds;
          throw error;
        }
        if (result?.tracked === false) {
          stopped = true;
          pendingSeconds = 0;
          void stop('Free quota account changed');
        } else if (result?.exhausted === true || Number(result?.used_seconds) >= maxSeconds) {
          stopped = true;
          pendingSeconds = 0;
          void stop('Free lifetime streaming quota exhausted');
        } else if (seconds > 0 && Number.isFinite(Number(result?.used_seconds))
          && Number(result.used_seconds) < maxSeconds) {
          const remaining = maxSeconds - Number(result.used_seconds);
          if (pendingSeconds >= remaining) pendingSeconds = remaining;
        }
      }
    })().finally(() => { flushPromise = null; });
    return flushPromise;
  };

  return {
    addSeconds(seconds) {
      if (stopped) return Promise.resolve();
      pendingSeconds += Math.max(0, Math.floor(Number(seconds) || 0));
      return flush();
    },
    get stopped() { return stopped; },
  };
}