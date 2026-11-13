-- StreamPulse tutorial video library
-- Apply this file in the Supabase SQL Editor before publishing tutorial rows.

CREATE TABLE IF NOT EXISTS public.tutorial_videos (
  id TEXT PRIMARY KEY,
  title VARCHAR(255) NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  video_url TEXT NOT NULL,
  youtube_id VARCHAR(50),
  category VARCHAR(50) NOT NULL DEFAULT 'getting_started'
    CHECK (category IN ('getting_started', 'youtube_setup', 'stream_keys', 'troubleshooting', 'pro_tips')),
  duration_minutes INTEGER,
  thumbnail_url TEXT,
  created_by TEXT NOT NULL DEFAULT 'StreamPulse',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tutorial_videos_category
  ON public.tutorial_videos (category);

CREATE INDEX IF NOT EXISTS idx_tutorial_videos_created_at
  ON public.tutorial_videos (created_at DESC);

ALTER TABLE public.tutorial_videos ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'tutorial_videos'
      AND policyname = 'Public read tutorial videos'
  ) THEN
    CREATE POLICY "Public read tutorial videos"
      ON public.tutorial_videos
      FOR SELECT
      USING (TRUE);
  END IF;
END
$$;
