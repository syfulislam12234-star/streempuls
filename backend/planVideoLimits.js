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
 * Unknown metadata is reported as a warning and deliberately fails open.
 */
export function validateVideoPlanLimits(metadata, { maxHeight, maxBitrateKbps } = {}) {
  const warnings = [];
  const width = Number.isInteger(metadata?.width) && metadata.width > 0 ? metadata.width : null;
  const height = Number.isInteger(metadata?.height) && metadata.height > 0 ? metadata.height : null;
  const validMaxHeight = isPositiveFinite(maxHeight) ? maxHeight : null;
  const validMaxBitrateKbps = isPositiveFinite(maxBitrateKbps) ? maxBitrateKbps : null;
  const totalBitrate = getTotalBitrate(metadata);

  if (!width || !height) warnings.push('Video dimensions are unavailable.');
  if (!totalBitrate) warnings.push('Total video bitrate is unavailable.');
  if (!validMaxHeight || !validMaxBitrateKbps) warnings.push('Plan video limits are unavailable.');

  let exceedsResolution = false;
  if (width && height && validMaxHeight) {
    const shortSide = Math.min(width, height);
    const longSide = Math.max(width, height);
    exceedsResolution = shortSide > validMaxHeight || longSide > Math.round(validMaxHeight * 16 / 9);
  }

  const exceedsBitrate = Boolean(totalBitrate && validMaxBitrateKbps
    && totalBitrate > validMaxBitrateKbps * 1000 * 1.1);

  if (!exceedsResolution && !exceedsBitrate) {
    return { allowed: true, error: null, warnings, totalBitrate };
  }

  const actual = width && height ? `${width}x${height}` : 'video';
  const atBitrate = totalBitrate ? ` at ${formatBitrate(totalBitrate / 1_000_000)}` : '';
  return {
    allowed: false,
    error: `Your video is ${actual}${atBitrate}. Your plan allows up to ${validMaxHeight}p and ${validMaxBitrateKbps / 1000} Mbps. Re-encode the video or upgrade your plan.`,
    warnings,
    totalBitrate,
  };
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
