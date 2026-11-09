-- Remove YouTube OAuth credentials and Data API broadcast IDs.
-- Run once against the existing Supabase database after deploying the RTMP-key-only app.
-- This permanently deletes saved Google access/refresh tokens.
DROP TABLE IF EXISTS public.youtube_oauth_tokens;

ALTER TABLE IF EXISTS public.streams
  DROP COLUMN IF EXISTS youtube_broadcast_id,
  DROP COLUMN IF EXISTS youtube_live_stream_id;
