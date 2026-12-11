-- StreamPulse subscription catalog and lifetime Free Plan quota migration.
-- Run once in Supabase SQL Editor. Safe to re-run.

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS free_seconds_used BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS discounted_price_bdt NUMERIC(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS free_plan_claimed BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS plan_tier TEXT DEFAULT 'free',
  ADD COLUMN IF NOT EXISTS subscription_tier TEXT NOT NULL DEFAULT 'free',
  ADD COLUMN IF NOT EXISTS subscription_status TEXT NOT NULL DEFAULT 'unpaid',
  ADD COLUMN IF NOT EXISTS channel_limit INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS video_limit INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS hour_limit INTEGER,
  ADD COLUMN IF NOT EXISTS has_watermark BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS is_brand_free BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS price_bdt NUMERIC(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS max_stream_seconds INTEGER,
  ADD COLUMN IF NOT EXISTS duration_days INTEGER,
  ADD COLUMN IF NOT EXISTS storage_limit_gb NUMERIC(8,2),
  ADD COLUMN IF NOT EXISTS max_height INTEGER,
  ADD COLUMN IF NOT EXISTS max_bitrate_kbps INTEGER,
  ADD COLUMN IF NOT EXISTS paid_plan_tier TEXT,
  ADD COLUMN IF NOT EXISTS paid_plan_expires_at TIMESTAMPTZ;

DO $$
DECLARE constraint_row RECORD;
BEGIN
  FOR constraint_row IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.profiles'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%subscription_tier%'
  LOOP
    EXECUTE format('ALTER TABLE public.profiles DROP CONSTRAINT %I', constraint_row.conname);
  END LOOP;
END;
$$;

ALTER TABLE public.profiles ALTER COLUMN duration_days DROP NOT NULL;
ALTER TABLE public.profiles ALTER COLUMN subscription_tier TYPE TEXT USING subscription_tier::text;
ALTER TABLE public.profiles ALTER COLUMN subscription_status TYPE TEXT USING subscription_status::text;
ALTER TABLE public.profiles ALTER COLUMN plan_tier DROP DEFAULT;
ALTER TABLE public.profiles ALTER COLUMN plan_tier TYPE TEXT USING plan_tier::text;
ALTER TABLE public.profiles ALTER COLUMN plan_tier SET DEFAULT 'free';

UPDATE public.profiles
SET subscription_tier = CASE LOWER(subscription_tier::text)
  WHEN 'starter' THEN 'free'
  WHEN 'enterprise' THEN 'business'
  ELSE LOWER(subscription_tier::text)
END
WHERE LOWER(subscription_tier::text) IN ('starter', 'enterprise');

ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_subscription_tier_check;
ALTER TABLE public.profiles
  ADD CONSTRAINT profiles_subscription_tier_check
  CHECK (subscription_tier IN ('free', 'weekly', 'basic', 'pro', 'business'));
ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_plan_tier_check;
ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_plan_tier_enum_check;
ALTER TABLE public.profiles
  ADD CONSTRAINT profiles_plan_tier_check
  CHECK (plan_tier IN ('free', 'weekly', 'basic', 'pro', 'business'));

UPDATE public.profiles
SET free_plan_claimed = TRUE
WHERE free_seconds_used > 0
   OR (subscription_status IN ('active', 'paid')
       AND LOWER(COALESCE(plan_tier::text, subscription_tier::text, '')) = 'free')
   OR (LOWER(COALESCE(plan_tier::text, subscription_tier::text, '')) <> ''
       AND LOWER(COALESCE(plan_tier::text, subscription_tier::text, '')) <> 'free');

CREATE TABLE IF NOT EXISTS public.app_plans (
  tier TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  price_bdt NUMERIC(10,2) NOT NULL DEFAULT 0,
  duration_days INTEGER,
  channel_limit INTEGER NOT NULL DEFAULT 1,
  video_limit INTEGER NOT NULL DEFAULT 1,
  hour_limit INTEGER,
  max_stream_seconds INTEGER,
  storage_limit_gb NUMERIC(8,2),
  max_height INTEGER,
  max_bitrate_kbps INTEGER,
  has_watermark BOOLEAN NOT NULL DEFAULT FALSE,
  is_brand_free BOOLEAN NOT NULL DEFAULT TRUE,
  badge_text TEXT NOT NULL DEFAULT '',
  price_note TEXT NOT NULL DEFAULT '',
  is_popular BOOLEAN NOT NULL DEFAULT FALSE,
  features JSONB NOT NULL DEFAULT '[]'::jsonb,
  display_order INTEGER NOT NULL DEFAULT 100,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  is_visible BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT app_plans_nonnegative_price CHECK (price_bdt >= 0),
  CONSTRAINT app_plans_positive_channels CHECK (channel_limit >= 1),
  CONSTRAINT app_plans_positive_videos CHECK (video_limit >= 1),
  CONSTRAINT app_plans_positive_max_stream_seconds CHECK (max_stream_seconds IS NULL OR max_stream_seconds > 0)
);

DO $$
DECLARE constraint_row RECORD;
BEGIN
  FOR constraint_row IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.app_plans'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%tier%'
  LOOP
    EXECUTE format('ALTER TABLE public.app_plans DROP CONSTRAINT %I', constraint_row.conname);
  END LOOP;
END;
$$;

ALTER TABLE public.app_plans
  ALTER COLUMN tier TYPE TEXT USING tier::text,
  ADD COLUMN IF NOT EXISTS display_name TEXT,
  ADD COLUMN IF NOT EXISTS price_bdt NUMERIC(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS discounted_price_bdt NUMERIC(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS duration_days INTEGER,
  ADD COLUMN IF NOT EXISTS channel_limit INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS video_limit INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS hour_limit INTEGER,
  ADD COLUMN IF NOT EXISTS max_stream_seconds INTEGER,
  ADD COLUMN IF NOT EXISTS max_height INTEGER,
  ADD COLUMN IF NOT EXISTS max_bitrate_kbps INTEGER,
  ADD COLUMN IF NOT EXISTS storage_limit_gb NUMERIC(8,2),
  ADD COLUMN IF NOT EXISTS has_watermark BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS is_brand_free BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS badge_text TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS price_note TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS is_popular BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS features JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS display_order INTEGER NOT NULL DEFAULT 100,
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS is_visible BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE public.app_plans DROP CONSTRAINT IF EXISTS app_plans_nonnegative_price;
ALTER TABLE public.app_plans DROP CONSTRAINT IF EXISTS app_plans_positive_channels;
ALTER TABLE public.app_plans DROP CONSTRAINT IF EXISTS app_plans_positive_videos;
ALTER TABLE public.app_plans DROP CONSTRAINT IF EXISTS app_plans_positive_max_stream_seconds;
ALTER TABLE public.app_plans
  ADD CONSTRAINT app_plans_nonnegative_price CHECK (price_bdt >= 0),
  ADD CONSTRAINT app_plans_positive_channels CHECK (channel_limit >= 1),
  ADD CONSTRAINT app_plans_positive_videos CHECK (video_limit >= 1),
  ADD CONSTRAINT app_plans_positive_max_stream_seconds CHECK (max_stream_seconds IS NULL OR max_stream_seconds > 0);

ALTER TABLE public.payments
  ALTER COLUMN plan_tier TYPE TEXT USING plan_tier::text,
  ADD COLUMN IF NOT EXISTS paid_amount INTEGER,
  ADD COLUMN IF NOT EXISTS amount_bdt INTEGER,
  ADD COLUMN IF NOT EXISTS user_email TEXT,
  ADD COLUMN IF NOT EXISTS user_id TEXT,
  ADD COLUMN IF NOT EXISTS plan_tier TEXT,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending';

INSERT INTO public.app_plans
  (tier, display_name, price_bdt, duration_days, channel_limit, video_limit, hour_limit,
   max_stream_seconds, storage_limit_gb, max_height, max_bitrate_kbps, has_watermark,
   is_brand_free, badge_text, price_note, is_popular, features, display_order, is_active, is_visible)
VALUES
  ('free', 'Free Plan', 0, NULL, 1, 1, 1, 3600, 2, 720, 4000, TRUE, FALSE,
    '60 Minutes Lifetime', '2 GB storage · 60 minutes of lifetime streaming · 720p HD', FALSE,
    '["1 Stream Slot live broadcast","1 Video live loop","2 GB video storage","60 minutes of lifetime streaming (never resets)","Crystal-clear 720p HD quality","No live backup","Automated Power of StreamPulse watermark & app link in description"]'::jsonb, 1, TRUE, TRUE),
  ('weekly', '7-Day Plan', 300, 7, 1, 1, NULL, NULL, 5, 1080, 6000, FALSE, TRUE,
    '7 Days', '7-day subscription · 1 stream slot · 5 GB storage', FALSE,
    '["1 Stream Slot live broadcast","1 Video live loop","720p HD or 1080p Full HD quality","Secure 5 GB video storage","7 days from manual activation","Brand-Free (No Watermark)"]'::jsonb, 2, TRUE, TRUE),
  ('basic', 'Basic Plan', 1200, 30, 1, 1, NULL, NULL, 10, 1080, 6000, FALSE, TRUE,
    '30 Days', '1 stream slot · 10 GB storage · continuous streaming', FALSE,
    '["1 Stream Slot live broadcast","1 Video live loop","720p HD or 1080p Full HD quality","Secure 10 GB video storage","Free live backup","Non-stop 24/7 continuous streaming","Brand-Free (No Watermark)"]'::jsonb, 3, TRUE, TRUE),
  ('pro', 'Pro Plan', 3500, 30, 3, 3, NULL, NULL, 30, 1080, 8000, FALSE, TRUE,
    '30 Days', '3 stream slots · 30 GB storage · continuous streaming', TRUE,
    '["3 Stream Slots live broadcast","3 Videos live loops","720p HD or 1080p Full HD quality","Secure 30 GB video storage","Free live backup","Non-stop 24/7 continuous streaming","Brand-Free (No Watermark)"]'::jsonb, 4, TRUE, TRUE),
  ('business', 'Business Plan', 8000, 30, 5, 5, NULL, NULL, 50, 1080, 8000, FALSE, TRUE,
    '30 Days', '5 stream slots · 50 GB storage · continuous streaming', FALSE,
    '["5 Stream Slots live broadcast","5 Videos live loops","1080p Full HD quality","Secure 50 GB video storage","Free live backup","Non-stop 24/7 continuous streaming","Brand-Free (No Watermark)"]'::jsonb, 5, TRUE, TRUE)
ON CONFLICT (tier) DO UPDATE SET
  display_name = EXCLUDED.display_name,
  price_bdt = EXCLUDED.price_bdt,
  duration_days = EXCLUDED.duration_days,
  channel_limit = EXCLUDED.channel_limit,
  video_limit = EXCLUDED.video_limit,
  hour_limit = EXCLUDED.hour_limit,
  max_stream_seconds = EXCLUDED.max_stream_seconds,
  storage_limit_gb = EXCLUDED.storage_limit_gb,
  max_height = EXCLUDED.max_height,
  max_bitrate_kbps = EXCLUDED.max_bitrate_kbps,
  has_watermark = EXCLUDED.has_watermark,
  is_brand_free = EXCLUDED.is_brand_free,
  badge_text = EXCLUDED.badge_text,
  price_note = EXCLUDED.price_note,
  is_popular = EXCLUDED.is_popular,
  features = EXCLUDED.features,
  display_order = EXCLUDED.display_order,
  is_active = EXCLUDED.is_active,
  is_visible = EXCLUDED.is_visible,
  updated_at = now();

UPDATE public.app_plans
SET discounted_price_bdt = CASE tier
  WHEN 'free' THEN 0
  WHEN 'weekly' THEN 300
  WHEN 'basic' THEN 800
  WHEN 'pro' THEN 2345
  WHEN 'business' THEN 5360
  ELSE price_bdt
END
WHERE (discounted_price_bdt = 0 AND tier <> 'free')
   OR (tier = 'basic' AND discounted_price_bdt = 804);

ALTER TABLE public.app_plans ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.app_plans FROM anon, authenticated;
GRANT SELECT ON TABLE public.app_plans TO service_role;
GRANT ALL ON TABLE public.app_plans TO service_role;

CREATE OR REPLACE FUNCTION public.claim_free_plan(
  p_user_id TEXT,
  p_channel_limit INTEGER,
  p_video_limit INTEGER,
  p_max_stream_seconds INTEGER,
  p_max_height INTEGER,
  p_max_bitrate_kbps INTEGER,
  p_storage_limit_gb NUMERIC,
  p_has_watermark BOOLEAN,
  p_is_brand_free BOOLEAN
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_profile public.profiles%ROWTYPE;
BEGIN
  UPDATE public.profiles
  SET plan_tier = 'free', subscription_tier = 'free', subscription_status = 'active',
      free_plan_claimed = TRUE, channel_limit = p_channel_limit, video_limit = p_video_limit,
      max_stream_seconds = p_max_stream_seconds, max_height = p_max_height,
      max_bitrate_kbps = p_max_bitrate_kbps, has_watermark = p_has_watermark,
      is_brand_free = p_is_brand_free, storage_limit_gb = p_storage_limit_gb,
      duration_days = 0, expires_at = NULL,
      updated_at = now()
  WHERE id::text = p_user_id
    AND free_seconds_used < p_max_stream_seconds
    AND (paid_plan_expires_at IS NULL OR paid_plan_expires_at <= now())
    AND subscription_status IN ('unpaid', 'pending', 'active', 'expired');

  IF NOT FOUND THEN
    RETURN jsonb_build_object('claimed', FALSE);
  END IF;
  SELECT * INTO v_profile FROM public.profiles WHERE id::text = p_user_id;
  RETURN jsonb_build_object('claimed', TRUE, 'profile', to_jsonb(v_profile));
END;
$$;

CREATE OR REPLACE FUNCTION public.consume_free_stream_seconds(
  p_user_id TEXT,
  p_seconds INTEGER,
  p_max_seconds INTEGER DEFAULT 3600
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_used BIGINT;
  v_increment INTEGER;
  v_found BOOLEAN;
BEGIN
  IF p_seconds IS NULL OR p_seconds <= 0 OR p_max_seconds IS NULL OR p_max_seconds <= 0 THEN
    RAISE EXCEPTION 'Invalid Free Plan usage increment';
  END IF;
  v_increment := LEAST(p_seconds, p_max_seconds);
  UPDATE public.profiles
  SET free_seconds_used = LEAST(3600, free_seconds_used + v_increment),
      free_plan_claimed = TRUE,
      updated_at = now()
  WHERE id::text = p_user_id
    AND lower(COALESCE(plan_tier, 'free')) IN ('free', 'starter')
    AND lower(COALESCE(subscription_tier, 'free')) IN ('free', 'starter')
    AND (paid_plan_tier IS NULL OR paid_plan_expires_at IS NULL OR paid_plan_expires_at <= now())
  RETURNING free_seconds_used INTO v_used;
  v_found := FOUND;
  IF NOT v_found THEN
    PERFORM 1 FROM public.profiles WHERE id::text = p_user_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Free Plan profile not found'; END IF;
    RETURN jsonb_build_object('tracked', FALSE, 'used_seconds', NULL, 'exhausted', FALSE);
  END IF;
  RETURN jsonb_build_object('tracked', TRUE, 'used_seconds', v_used, 'remaining_seconds', GREATEST(0, 3600 - v_used), 'exhausted', v_used >= 3600);
END;
$$;

REVOKE ALL ON FUNCTION public.claim_free_plan(TEXT, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, NUMERIC, BOOLEAN, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.consume_free_stream_seconds(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_free_plan(TEXT, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, NUMERIC, BOOLEAN, BOOLEAN) TO service_role;
GRANT EXECUTE ON FUNCTION public.consume_free_stream_seconds(TEXT, INTEGER, INTEGER) TO service_role;

COMMENT ON COLUMN public.profiles.free_seconds_used IS 'Lifetime Free Plan streamed seconds; intentionally never reset when subscription tier changes.';
COMMENT ON COLUMN public.profiles.free_plan_claimed IS 'One-time Free Plan claim marker; remains true after upgrades.';
COMMENT ON COLUMN public.app_plans.is_active IS 'Plan is available to users and selectable in the app.';
COMMENT ON COLUMN public.app_plans.is_visible IS 'Display visibility flag for plan-management tooling.';

-- Extend the existing manual-payment approval workflow to support Weekly and
-- use configured plan limits/duration instead of hard-coded tier branches.
DO $$
DECLARE constraint_row RECORD;
BEGIN
  FOR constraint_row IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.payments'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%plan_tier%'
  LOOP
    EXECUTE format('ALTER TABLE public.payments DROP CONSTRAINT %I', constraint_row.conname);
  END LOOP;
END;
$$;
ALTER TABLE public.payments
  ADD CONSTRAINT payments_plan_tier_check
  CHECK (plan_tier IN ('free', 'weekly', 'basic', 'pro', 'business'));

CREATE OR REPLACE FUNCTION public.activate_profile_for_successful_payment()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  target_profile_id TEXT;
  tier_config public.app_plans%ROWTYPE;
  expiry_base TIMESTAMPTZ;
  new_expiry TIMESTAMPTZ;
  existing_paid_tier TEXT;
BEGIN
  IF NEW.status NOT IN ('approved', 'completed', 'active') THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND OLD.status IN ('approved', 'completed', 'active') THEN RETURN NEW; END IF;

  SELECT id::text INTO target_profile_id
  FROM public.profiles
  WHERE id::text = NEW.user_id::text OR lower(email) = lower(NEW.user_email)
  ORDER BY (id::text = NEW.user_id::text) DESC
  LIMIT 1;
  IF target_profile_id IS NULL THEN
    RAISE EXCEPTION 'Cannot activate payment %: matching profile was not found', NEW.id;
  END IF;

  SELECT * INTO tier_config FROM public.app_plans WHERE tier = NEW.plan_tier AND is_active = TRUE;
  IF NOT FOUND OR tier_config.duration_days IS NULL OR tier_config.duration_days < 1 THEN
    RAISE EXCEPTION 'Cannot activate payment %: configured paid plan % is unavailable', NEW.id, NEW.plan_tier;
  END IF;

  SELECT paid_plan_tier,
         CASE WHEN paid_plan_tier = NEW.plan_tier
              THEN GREATEST(COALESCE(paid_plan_expires_at, expires_at, now()), now())
              ELSE now() END
    INTO existing_paid_tier, expiry_base
  FROM public.profiles WHERE id::text = target_profile_id;
  new_expiry := expiry_base + make_interval(days => tier_config.duration_days);

  UPDATE public.profiles SET
    plan_tier = NEW.plan_tier,
    subscription_tier = NEW.plan_tier,
    subscription_status = 'active',
    channel_limit = tier_config.channel_limit,
    video_limit = tier_config.video_limit,
    duration_days = tier_config.duration_days,
    hour_limit = tier_config.hour_limit,
    max_stream_seconds = tier_config.max_stream_seconds,
    storage_limit_gb = tier_config.storage_limit_gb,
    max_height = tier_config.max_height,
    max_bitrate_kbps = tier_config.max_bitrate_kbps,
    has_watermark = tier_config.has_watermark,
    is_brand_free = tier_config.is_brand_free,
    price_bdt = COALESCE(NEW.paid_amount, NEW.amount_bdt, tier_config.price_bdt),
    expires_at = new_expiry,
    paid_plan_tier = NEW.plan_tier,
    paid_plan_expires_at = new_expiry,
    free_plan_claimed = TRUE,
    updated_at = now()
  WHERE id::text = target_profile_id;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_activate_profile_on_payment_insert ON public.payments;
DROP TRIGGER IF EXISTS trg_activate_profile_on_payment_status_update ON public.payments;
DROP TRIGGER IF EXISTS payments_activate_profile_on_success ON public.payments;
DO $$
DECLARE trigger_row RECORD;
BEGIN
  FOR trigger_row IN
    SELECT tgname FROM pg_trigger
    WHERE tgrelid = 'public.payments'::regclass
      AND NOT tgisinternal
      AND tgfoid = 'public.activate_profile_for_successful_payment()'::regprocedure
  LOOP
    EXECUTE format('DROP TRIGGER %I ON public.payments', trigger_row.tgname);
  END LOOP;
END;
$$;
CREATE TRIGGER payments_activate_profile_on_success
  AFTER INSERT OR UPDATE OF status ON public.payments
  FOR EACH ROW
  WHEN (NEW.status IN ('approved', 'completed', 'active'))
  EXECUTE FUNCTION public.activate_profile_for_successful_payment();