import { DATA_STORE, createAsset, deleteAsset, getAsset, listAssets, patchAsset } from './dataStore.js';

export function createUploadedAssetStore({ database, dataDir, filePath, mode = DATA_STORE }) {
  return {
    mode,
    list: (ownerId) => listAssets(database, filePath, ownerId, mode),
    get: (key, ownerId) => getAsset(database, filePath, key, ownerId, mode),
    create: (asset) => createAsset(database, dataDir, filePath, asset, mode),
    patch: (key, ownerId, changes) => patchAsset(database, dataDir, filePath, key, ownerId, changes, mode),
    delete: (key, ownerId) => deleteAsset(database, dataDir, filePath, key, ownerId, mode),
    find: async (ownerId, predicate) => (await listAssets(database, filePath, ownerId, mode))
      .find((asset) => (!ownerId || asset.ownerUserId === ownerId) && predicate(asset)) || null,
  };
}