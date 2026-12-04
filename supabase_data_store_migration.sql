-- Notifications, settings, and uploaded-assets cutover only. Apply separately
-- before setting DATA_STORE=supabase. Does not change streams or users/auth.

ALTER TABLE public.notifications ADD COLUMN IF NOT EXISTS legacy_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS notifications_user_legacy_id_uidx
  ON public.notifications(user_id, legacy_id) WHERE legacy_id IS NOT NULL;
ALTER TABLE public.notifications ALTER COLUMN id SET DEFAULT gen_random_uuid();

ALTER TABLE public.platform_settings ADD COLUMN IF NOT EXISTS site_content JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.platform_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.notifications FROM anon, authenticated;
GRANT ALL ON TABLE public.notifications TO service_role;

CREATE TABLE IF NOT EXISTS public.uploaded_assets (
  key TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  file_name TEXT,
  content_type TEXT,
  status TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  size_bytes BIGINT,
  file_size_mb NUMERIC,
  expected_size_bytes BIGINT,
  expected_part_count INTEGER,
  part_size_bytes BIGINT,
  multipart_upload_id TEXT,
  multipart_status TEXT,
  multipart_completed_at TIMESTAMPTZ,
  url TEXT,
  source_url TEXT,
  source_object_key TEXT,
  storage_provider TEXT,
  normalized BOOLEAN,
  normalization_status TEXT,
  normalized_object_key TEXT,
  normalization_error TEXT,
  preprocess_profile TEXT,
  preprocessing_started_at TIMESTAMPTZ,
  preprocessing_encoding_started_at TIMESTAMPTZ,
  preprocessing_ready_at TIMESTAMPTZ,
  preprocessing_failed_at TIMESTAMPTZ,
  processed_at TIMESTAMPTZ,
  deletion_started_at TIMESTAMPTZ,
  deletion_error_at TIMESTAMPTZ,
  status_before_deletion TEXT,
  resolution TEXT,
  codec TEXT,
  title_suggestion TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  version BIGINT NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS uploaded_assets_owner_created_idx
  ON public.uploaded_assets(owner_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS uploaded_assets_source_object_key_idx
  ON public.uploaded_assets(source_object_key) WHERE source_object_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS uploaded_assets_owner_status_idx
  ON public.uploaded_assets(owner_user_id, status);
CREATE INDEX IF NOT EXISTS uploaded_assets_owner_multipart_idx
  ON public.uploaded_assets(owner_user_id, multipart_upload_id)
  WHERE multipart_upload_id IS NOT NULL;

ALTER TABLE public.uploaded_assets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.uploaded_assets FROM anon, authenticated;
GRANT ALL ON TABLE public.uploaded_assets TO service_role;

-- Stream catalog/runtime cutover. UI presentation metadata is isolated from
-- worker runtime columns; telemetry and cache/progress data are never stored here.
ALTER TABLE public.streams
  ADD COLUMN IF NOT EXISTS ui_metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS streams_owner_created_idx
  ON public.streams(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS streams_owner_status_idx
  ON public.streams(user_id, status);
CREATE INDEX IF NOT EXISTS streams_ui_metadata_gin_idx
  ON public.streams USING GIN (ui_metadata);

COMMENT ON COLUMN public.streams.ui_metadata IS
  'Persistent UI fields only: title, description, category, visibility, scheduled_for, orientation, audience, thumbnail_url.';

-- Custom-auth user-store cutover. Legacy users without a supported hash must
-- complete a password reset before they can authenticate from Supabase.
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS needs_password_reset BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS storage_limit_gb NUMERIC;

CREATE UNIQUE INDEX IF NOT EXISTS profiles_email_lower_uidx
  ON public.profiles (lower(email));