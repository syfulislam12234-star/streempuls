import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesR2AssetReference, resolveR2AssetObjectKey } from '../mediaReference.js';

const options = {
  bucket: 'stream-assets',
  endpoint: 'https://account.r2.cloudflarestorage.com',
  publicDomain: 'https://cdn.example.test',
};
const asset = {
  ownerUserId: 'owner-1',
  key: 'media/a video.mp4',
  url: 'https://cdn.example.test/media/a%20video.mp4',
  source_url: 'https://stream-assets.account.r2.cloudflarestorage.com/media/a%20video.mp4',
};

test('R2 catalog reference matching accepts equivalent public, endpoint, and raw-key forms', () => {
  for (const reference of [
    asset.url,
    asset.source_url,
    'media/a video.mp4',
    'https://account.r2.cloudflarestorage.com/stream-assets/media/a%20video.mp4',
    'https://cdn.example.test/media/a%20video.mp4',
  ]) {
    assert.equal(matchesR2AssetReference(reference, asset, options), true, reference);
  }
});

test('R2 catalog reference matching rejects unrelated keys and URLs', () => {
  assert.equal(matchesR2AssetReference('media/other.mp4', asset, options), false);
  assert.equal(matchesR2AssetReference('https://unknown.test/media/a%20video.mp4', asset, options), false);
  assert.equal(matchesR2AssetReference('', asset, options), false);
});

test('R2 catalog reference matching can resolve an owner catalog thumbnail key', () => {
  const thumbnailAsset = { ...asset, thumbnail_url: 'media/poster.jpg' };
  assert.equal(matchesR2AssetReference('media/poster.jpg', thumbnailAsset, options), true);
  assert.equal(resolveR2AssetObjectKey('media/poster.jpg', thumbnailAsset, options), 'media/poster.jpg');
  assert.equal(resolveR2AssetObjectKey('https://cdn.example.test/media/a%20video.mp4', asset, options), 'media/a video.mp4');
});
