# Supabase data-store cutover and rollback

## Before cutover

1. Take a recoverable backup of the current `DATA_DIR` JSON files and keep the API on `DATA_STORE=json`.
2. Apply `supabase_enterprise_schema.sql` and then `supabase_data_store_migration.sql` in the Supabase SQL editor. Confirm the service-role credentials and schema cache are healthy.
3. Run the importer dry-run against the exact data directory used by the API:

   ```sh
   cd backend
   node scripts/importJsonToSupabase.js --dry-run --data-dir=../data
   ```

   Review per-table counts and the `passwordResetRequired` list. Users without a supported bcrypt/scrypt hash will have no password imported and will need a reset.
4. Run the real import with the backend-only `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` configured:

   ```sh
   node scripts/importJsonToSupabase.js --data-dir=../data
   ```

   The importer uses row upserts and stable conflict keys, so it may be safely rerun after a partial failure. Validate counts and sample records in Supabase before switching traffic.

## Cutover

Change **API replicas only** to `DATA_STORE=supabase`, restart them gradually behind the load balancer, and verify health, login/reset flows, profiles, streams, notifications, uploads, and settings. Keep `backend/worker.js` and frontend `src/` untouched; this cutover changes the API store selection, not worker or frontend deployment behavior. Retain the JSON backup unchanged during the observation window.

## Instant rollback

If any issue occurs, set `DATA_STORE=json` on all API replicas and restart/roll back the API deployment behind the load balancer. Do not run the importer in reverse and do not delete Supabase rows. Since writes after cutover may exist only in Supabase, preserve them for reconciliation before a later retry; restore the pre-cutover JSON backup only if that is the desired rollback point. Keep workers and frontend unchanged.