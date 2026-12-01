-- StreamPulse Phase 1: per-stream monotonic database fencing.
-- Apply only in a reviewed staging database. The checked-in schemas disagree:
-- src/data/supabase_schema.sql uses UUID, while supabase_enterprise_schema.sql
-- uses TEXT. This RPC accepts TEXT at its API boundary, validates/converts it
-- for UUID schemas, and refuses unexpected id types. Production still must be
-- checked against the catalog before applying; this migration does not infer it.
ALTER TABLE public.streams
  ADD COLUMN IF NOT EXISTS fencing_generation BIGINT NOT NULL DEFAULT 0;

-- Fail on a schema with unexpected pre-existing null generations instead of
-- silently resetting any existing ownership state.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.streams WHERE fencing_generation IS NULL) THEN
    RAISE EXCEPTION 'streams.fencing_generation contains NULL values; inspect and repair staging data before applying';
  END IF;
END;
$$;

DROP FUNCTION IF EXISTS public.claim_stream_ownership(TEXT, TEXT, TIMESTAMPTZ, JSONB);
CREATE FUNCTION public.claim_stream_ownership(
  p_stream_id TEXT,
  p_token TEXT,
  p_now TIMESTAMPTZ,
  p_updates JSONB DEFAULT '{}'::JSONB
)
RETURNS TABLE(fencing_generation BIGINT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  current_row public.streams%ROWTYPE;
  stream_id_type TEXT;
BEGIN
  IF p_token IS NULL OR p_token = '' THEN
    RAISE EXCEPTION 'A non-empty stream owner token is required';
  END IF;
  SELECT pg_catalog.format_type(a.atttypid, a.atttypmod) INTO stream_id_type
  FROM pg_catalog.pg_attribute AS a
  WHERE a.attrelid = 'public.streams'::regclass
    AND a.attname = 'id'
    AND NOT a.attisdropped;
  IF stream_id_type = 'uuid' THEN
    BEGIN
      PERFORM p_stream_id::UUID;
    EXCEPTION WHEN invalid_text_representation THEN
      RETURN;
    END;
    EXECUTE 'SELECT * FROM public.streams WHERE id = $1 FOR UPDATE'
      INTO current_row USING p_stream_id::UUID;
  ELSIF stream_id_type IN ('text', 'character varying', 'character') THEN
    SELECT * INTO current_row FROM public.streams WHERE id::text = p_stream_id FOR UPDATE;
  ELSE
    RAISE EXCEPTION 'Unsupported public.streams.id type: %; expected uuid or text-compatible', stream_id_type;
  END IF;
  IF NOT FOUND THEN RETURN; END IF;

  -- The unique row lock serializes concurrent claims. Phase 1 intentionally
  -- does not permit stale/expired foreign-owner takeover.
  -- A stale heartbeat or Redis TTL expiry is not proof the old publisher stopped.
  IF current_row.worker_node_id IS NOT NULL
     AND current_row.worker_node_id <> p_token THEN
    RETURN;
  END IF;

  IF stream_id_type = 'uuid' THEN
    UPDATE public.streams AS s SET
      status = COALESCE(p_updates->>'status', s.status),
      ffmpeg_pid = CASE WHEN p_updates ? 'ffmpeg_pid' THEN NULLIF(p_updates->>'ffmpeg_pid', '')::INTEGER ELSE s.ffmpeg_pid END,
      last_heartbeat = CASE WHEN p_updates ? 'last_heartbeat' THEN NULLIF(p_updates->>'last_heartbeat', '')::TIMESTAMPTZ ELSE s.last_heartbeat END,
      last_error = CASE WHEN p_updates ? 'last_error' THEN p_updates->>'last_error' ELSE s.last_error END,
      updated_at = CASE WHEN p_updates ? 'updated_at' THEN (p_updates->>'updated_at')::TIMESTAMPTZ ELSE p_now END,
      worker_node_id = p_token,
      fencing_generation = s.fencing_generation + 1
    WHERE s.id = p_stream_id::UUID
    RETURNING s.fencing_generation INTO fencing_generation;
  ELSE
    UPDATE public.streams AS s SET
    status = COALESCE(p_updates->>'status', s.status),
    ffmpeg_pid = CASE WHEN p_updates ? 'ffmpeg_pid' THEN NULLIF(p_updates->>'ffmpeg_pid', '')::INTEGER ELSE s.ffmpeg_pid END,
    last_heartbeat = CASE WHEN p_updates ? 'last_heartbeat' THEN NULLIF(p_updates->>'last_heartbeat', '')::TIMESTAMPTZ ELSE s.last_heartbeat END,
    last_error = CASE WHEN p_updates ? 'last_error' THEN p_updates->>'last_error' ELSE s.last_error END,
    updated_at = CASE WHEN p_updates ? 'updated_at' THEN (p_updates->>'updated_at')::TIMESTAMPTZ ELSE p_now END,
    worker_node_id = p_token,
    fencing_generation = s.fencing_generation + 1
    WHERE s.id::text = p_stream_id
  RETURNING s.fencing_generation INTO fencing_generation;
  END IF;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.claim_stream_ownership(TEXT, TEXT, TIMESTAMPTZ, JSONB)
  OWNER TO postgres;

REVOKE ALL ON FUNCTION public.claim_stream_ownership(TEXT, TEXT, TIMESTAMPTZ, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_stream_ownership(TEXT, TEXT, TIMESTAMPTZ, JSONB) TO service_role;

-- Rollback (only after deploying code that no longer calls this RPC):
-- ROLLBACK WARNING: dropping fencing_generation destroys its monotonic history
-- and can make stale processes appear current. Do not drop the column after any
-- fenced process has run. Roll back code first; revoke/drop only the RPC if
-- safe, and retain the generation column permanently.
-- REVOKE EXECUTE ON FUNCTION public.claim_stream_ownership(TEXT, TEXT, TIMESTAMPTZ, JSONB) FROM service_role;
-- DROP FUNCTION public.claim_stream_ownership(TEXT, TEXT, TIMESTAMPTZ, JSONB);

-- Staging-only verification (expect one streams.id row, monotonically increasing
-- generation on each controlled claim, and no access for anon/authenticated):
-- SELECT data_type, udt_name FROM information_schema.columns
--   WHERE table_schema='public' AND table_name='streams' AND column_name='id';
-- SELECT id, worker_node_id, fencing_generation FROM public.streams WHERE id = '<staging-stream-id>';
-- SELECT has_function_privilege('service_role', 'public.claim_stream_ownership(text,text,timestamp with time zone,jsonb)', 'EXECUTE');
-- SELECT has_function_privilege('anon', 'public.claim_stream_ownership(text,text,timestamp with time zone,jsonb)', 'EXECUTE');
-- SELECT has_function_privilege('authenticated', 'public.claim_stream_ownership(text,text,timestamp with time zone,jsonb)', 'EXECUTE');
-- SELECT pg_get_userbyid(p.proowner) AS function_owner, p.prosecdef AS security_definer,
--        p.proconfig AS function_settings
--   FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
--   WHERE n.nspname='public' AND p.proname='claim_stream_ownership';
-- SELECT id, fencing_generation FROM public.streams WHERE id::text='<staging-stream-id>';