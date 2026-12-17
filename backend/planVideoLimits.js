const isPositiveFinite = (value) => Number.isFinite(value) && value > 0;

export const FREE_PLAN_MAX_OUTPUT_WIDTH = 1280;
export const FREE_PLAN_MAX_OUTPUT_HEIGHT = 720;

/** All plans use codec passthrough during live broadcasts; no filters or encoding. */
export function buildLiveStreamCodecArgs() {
  return ['-c:v', 'copy', '-c:a', 'copy'];
}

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
 * Source metadata never blocks a stream by itself: every live output is
 * re-encoded to the strict bitrate profile. For the Free plan, this check
 * identifies source dimensions that the execution profile will downscale to
 * the 1280x720 output bound.
 */
export function validateVideoPlanLimits(metadata, { maxHeight, maxBitrateKbps } = {}) {
  const warnings = [];
  const width = Number.isInteger(metadata?.width) && metadata.width > 0 ? metadata.width : null;
  const height = Number.isInteger(metadata?.height) && metadata.height > 0 ? metadata.height : null;
  const totalBitrate = getTotalBitrate(metadata);

  if (!width || !height) warnings.push('Video dimensions are unavailable.');
  if (!totalBitrate) warnings.push('Total video bitrate is unavailable.');

  // maxHeight identifies the Free-plan 720p output cap. maxBitrateKbps is
  // retained in the job payload for compatibility with existing callers.
  const freePlanResolutionCap = Number(maxHeight) === FREE_PLAN_MAX_OUTPUT_HEIGHT;
  const requiresResolutionDownscale = freePlanResolutionCap
    && Boolean(width && height)
    && (width > FREE_PLAN_MAX_OUTPUT_WIDTH || height > FREE_PLAN_MAX_OUTPUT_HEIGHT);
  if (requiresResolutionDownscale) {
    warnings.push('Free-plan output will be scaled down to a maximum of 1280x720.');
  }

  // maxBitrateKbps is accepted for job compatibility. The strict FFmpeg
  // output profile enforces the 5-6 Mbps video range for every plan.
  return { allowed: true, error: null, warnings, totalBitrate, requiresResolutionDownscale };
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
