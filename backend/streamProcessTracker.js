/** Remove a stream only when the tracker still points at the expected owner. */
export function removeTrackedStream(activeStreams, streamId, expectedController) {
  if (activeStreams.get(streamId) !== expectedController) return false;
  return activeStreams.delete(streamId);
}

/** Serialize duplicate stop requests and keep the original result for all callers. */
export function stopControllerOnce(controller, stop) {
  if (controller.stopPromise) return controller.stopPromise;
  controller.stopPromise = Promise.resolve().then(stop);
  return controller.stopPromise;
}

/** Format a count from the process tracker after lifecycle mutations complete. */
export function formatActiveProcessCount(activeStreams, maximum) {
  return `${activeStreams.size}/${maximum}`;
}