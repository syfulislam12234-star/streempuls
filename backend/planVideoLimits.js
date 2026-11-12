const isPositiveFinite = (value) => Number.isFinite(value) && value > 0;

function getTotalBitrate(metadata) {
  if (isPositiveFinite(metadata?.containerBitrate)) return metadata.containerBitrate;
  if (!isPositiveFinite(metadata?.videoBitrate)) return null;
  if (metadata.hasAudio && !isPositiveFinite(metadata.audioBitrate)) return null;
  return metadata.videoBitrate + (isPositiveFinite(metadata.audioBitrate) ? metadata.audioBitrate : 0);
}

function formatBitrate(mbps) {
  return `${Number(mbps.toFixed(1))} Mbps`;
}

/**
 * Validate probed source metadata against the stream owner's plan limits.
 *
 * Video plan limits (resolution / bitrate) are intentionally NOT enforced:
 * any plan may stream any resolution and bitrate. Unknown metadata is
 * reported as a warning and the check deliberately fails open so a stream
 * is never blocked by plan restrictions.
 */
export function validateVideoPlanLimits(metadata, { maxHeight, maxBitrateKbps } = {}) {
  const warnings = [];
  const width = Number.isInteger(metadata?.width) && metadata.width > 0 ? metadata.width : null;
  const height = Number.isInteger(metadata?.height) && metadata.height > 0 ? metadata.height : null;
  const totalBitrate = getTotalBitrate(metadata);

  if (!width || !height) warnings.push('Video dimensions are unavailable.');
  if (!totalBitrate) warnings.push('Total video bitrate is unavailable.');

  // maxHeight / maxBitrateKbps are accepted for signature compatibility but
  // deliberately ignored — resolution and bitrate restrictions are removed.
  return { allowed: true, error: null, warnings, totalBitrate };
}

/** Probe wrapper used by the worker; probe failures and unknown metadata fail open. */
export async function inspectVideoPlanLimits({ probe, source, maxHeight, maxBitrateKbps, warn = console.warn }) {
  let metadata;
  try {
    metadata = await probe(source);
  } catch (error) {
    warn(`[Video Plan Limits] Metadata probe failed; allowing stream start: ${error?.message || error}`);
    return { allowed: true, error: null, warnings: ['Video metadata probe failed.'], totalBitrate: null };
  }

  const result = validateVideoPlanLimits(metadata, { maxHeight, maxBitrateKbps });
  for (const warning of result.warnings) {
    warn(`[Video Plan Limits] ${warning} Allowing stream start for this check.`);
  }
  return result;
}
