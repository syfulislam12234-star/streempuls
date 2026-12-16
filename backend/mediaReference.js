import { normalizeR2ObjectKey, parseR2ObjectUrl } from './r2ObjectUrl.js';

/** Match a saved media URL or R2 key to an owner-scoped catalog asset. */
export function matchesR2AssetReference(reference, asset, { bucket, endpoint, publicDomain } = {}) {
  if (typeof reference !== 'string' || !reference.trim() || !asset) return false;
  const value = reference.trim();
  const candidates = [asset.url, asset.publicUrl, asset.source_url, asset.source_object_key,
    asset.normalized_object_key, asset.key, asset.thumbnail_url, asset.thumbnailUrl]
    .filter((candidate) => typeof candidate === 'string' && candidate.trim());
  if (candidates.some((candidate) => candidate.trim() === value)) return true;

  const objectKey = (candidate) => {
    if (!candidate) return null;
    try {
      const parsed = parseR2ObjectUrl(candidate, { bucket, endpoint, publicDomain });
      if (parsed) return parsed.key;
    } catch {}
    try {
      if (!/^[a-z][a-z\d+.-]*:\/\//i.test(candidate)) {
        const pathOnly = candidate.split(/[?#]/, 1)[0].replace(/^\/uploads\//, '');
        if (pathOnly.includes('%')) {
          try { return normalizeR2ObjectKey(decodeURIComponent(pathOnly), bucket); } catch {}
        }
        return normalizeR2ObjectKey(pathOnly, bucket);
      }
    } catch {}
    return null;
  };
  const referenceKey = objectKey(value);
  if (!referenceKey) return false;
  const isConfiguredUrl = (candidate) => {
    try {
      return Boolean(parseR2ObjectUrl(candidate, { bucket, endpoint, publicDomain }));
    } catch {
      return false;
    }
  };
  return candidates.some((candidate) => objectKey(candidate) === referenceKey
    && (isConfiguredUrl(value) || isConfiguredUrl(candidate)
      || [asset.key, asset.source_object_key, asset.normalized_object_key, asset.thumbnail_url, asset.thumbnailUrl]
        .includes(value)));
}

export function resolveR2AssetObjectKey(reference, asset, options = {}) {
  if (!matchesR2AssetReference(reference, asset, options)) return null;
  const candidates = [asset.normalized_object_key, asset.source_object_key,
    asset.key, asset.url, asset.source_url, asset.publicUrl, asset.thumbnail_url, asset.thumbnailUrl]
    .filter((candidate) => typeof candidate === 'string' && candidate.trim());
  const objectKey = (candidate) => {
    try {
      return parseR2ObjectUrl(candidate, options)?.key || normalizeR2ObjectKey(candidate, options.bucket);
    } catch {
      return null;
    }
  };
  const referenceKey = objectKey(reference);
  if (!referenceKey) return null;
  const authorizedRawKey = [asset.key, asset.source_object_key, asset.normalized_object_key,
    asset.thumbnail_url, asset.thumbnailUrl].includes(reference);
  const configuredReferenceUrl = (() => {
    try { return Boolean(parseR2ObjectUrl(reference, options)); } catch { return false; }
  })();
  if (!authorizedRawKey && !configuredReferenceUrl) return null;
  return candidates.some((candidate) => objectKey(candidate) === referenceKey) ? referenceKey : null;
}