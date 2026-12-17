/** Persist stop intent before any best-effort queue cleanup or worker signal. */
export async function requestStreamStop({ redis, streamId, markStopped, discardJobs, publishStop }) {
  await markStopped(redis, streamId);

  let discardError = null;
  try {
    await discardJobs(streamId);
  } catch (error) {
    // The durable stop marker prevents queued/recovered jobs from starting.
    // Active jobs are stopped by the control message below.
    discardError = error;
  }

  await publishStop(streamId);
  return { discardError };
}