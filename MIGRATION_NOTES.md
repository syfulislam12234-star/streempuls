# Cluster scaling and data-store migration notes

## Current JSON file inventory (Task 4 investigation)

All paths below resolve under `DATA_DIR` (default `../data`). The default remains local JSON.

| File | Current code paths | Existing Supabase overlap / concern |
|---|---|---|
| `users.json` | `backend/server.js`: synchronous reads through `readUsers()` and writes through `writeUsers()` in registration/profile flows; `backend/streamAccess.js`: legacy bearer authentication reads the whole file synchronously. | `public.profiles` already stores credentials/profile fields and configured auth fetches profiles. The no-Supabase legacy-auth path is synchronous; moving it needs an async API contract change, so it is not safe to switch independently. |
| `streams.json` | `backend/server.js`: list, create, edit, start/stop, telemetry bridge, websocket snapshots; full-array synchronous rewrites. `backend/videoAssetCatalog.js`: locked async rewrites and updates stream URLs during preprocessing. `backend/streamStart.js`: local stream lookup. | Supabase `streams` and `stream_destinations` are authoritative for worker ownership/runtime and are already written via per-stream operations. The local catalog also carries UI-only fields not represented in SQL. A dual-store migration needs a conflict policy and a complete caller migration. |
| `uploaded_assets.json` | `backend/server.js`: upload presign, multipart lifecycle, listing/deletion and synchronous full-array rewrites. `backend/videoAssetCatalog.js`: async catalog-locked full-array updates for upload confirmation and preprocessing. | No corresponding catalog table was found in either current SQL schema. Asset ownership, deletion state, and preprocessing claims must be mapped exactly before switching. |
| `payment_settings.json` | Accessor `readPaymentSettings()` in `backend/server.js`, surfaced in the admin websocket snapshot. | Payment receiver configuration is already read from `payment_gateway_settings`; this file is an older/local fallback and has no observed writer in the current backend. Moving it risks changing fallback behavior. |
| `site_content.json` | Accessor `readSiteContent()` in `backend/server.js`, used by `/api/site-content` and websocket snapshots. | `platform_settings` stores social/contact and legal/tutorial notice content but not all legacy site-content fields/tier limits. The file currently has no observed writer. |
| `notifications.json` | `/api/notifications` reads and marks entries read with a synchronous whole-array write in `backend/server.js`. | `public.notifications` already exists with user-scoped rows and is also written by referral triggers. The local JSON shape and operations need a tested mapping before cutover. |

Related readers/writers inspected: `backend/server.js`, `backend/streamAccess.js`, `backend/streamStart.js`, `backend/streamPersistence.js`, and `backend/videoAssetCatalog.js`. Schemas inspected: `supabase_enterprise_schema.sql` and `src/data/supabase_schema.sql`. No schema file is changed here.

## Task 4 migration plan and safety decision

The six stores cannot safely be moved in this change without first changing synchronous authentication and route call contracts, resolving conflicts between local stream metadata and worker-owned Supabase rows, and deciding whether payment/site settings files are retained as fallback or superseded by their existing tables. A flag that selects Supabase while some readers/writers remain JSON would create split-brain data and lost updates. Therefore Task 4 is intentionally **not implemented**: no `DATA_STORE=supabase` option, migration DDL, or import script is provided until those contracts can be implemented and integration-tested as one coherent change. JSON remains the only supported data store and no user data is deleted.

## Cluster deployment notes

- Keep `/health` or `/healthz` for cheap container liveness. Configure load-balancer readiness against `/ready` (or `/api/ready`), which checks Redis and returns 503 when unavailable.
- The backend Compose file keeps its existing `container_name` values so the default deployment remains unchanged. To scale API replicas with `docker compose up --scale backend-api=N`, make a deployment-specific Compose override that removes `container_name` from `backend-api`; use a load balancer to distribute requests. Do not scale Redis as an ordinary replica.
- Each worker replica should have its own `video-cache` volume (do not share a single writable cache volume across replicas).