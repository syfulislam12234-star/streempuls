-- ============================================================================
-- StreamPulse Enterprise PostgreSQL & Supabase Database Migration
-- Covers:
-- 1. User Profiles & Subscriptions (with Expiry Tracking & Referral Balances)
-- 2. Referral & Affiliate Tracking
-- 3. Promo Codes & Discount Coupons
-- 4. In-App Automated Expiry & Renewal Notifications
-- 5. Multi-Platform Multi-Casting Stream Destinations (Restreaming)
-- 6. Real-Time Telemetry & Health Metrics Logs
-- ============================================================================

-- Enable UUID extension
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ----------------------------------------------------------------------------
-- 1. PROFILES TABLE
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.profiles (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  full_name TEXT,
  role VARCHAR(20) DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  subscription_tier VARCHAR(20) DEFAULT 'free' CHECK (subscription_tier IN ('free', 'basic', 'pro', 'business')),
  subscription_status VARCHAR(20) DEFAULT 'unpaid' CHECK (subscription_status IN ('pending', 'unpaid', 'active', 'paid', 'cancelled', 'expired')),
  channel_limit INT DEFAULT 1,
  video_limit INT DEFAULT 1,
  duration_days INT DEFAULT 3,
  hour_limit INT DEFAULT 10,
  has_watermark BOOLEAN DEFAULT TRUE,
  is_brand_free BOOLEAN DEFAULT FALSE,
  price_bdt NUMERIC(10, 2) DEFAULT 0,
  expires_at TIMESTAMPTZ,
  referral_code VARCHAR(30) UNIQUE,
  referred_by_code VARCHAR(30),
  reward_credits_bdt NUMERIC(10, 2) DEFAULT 0,
  trial_days_bonus INT DEFAULT 0,
  -- Custom API authentication credentials. These hashes are never returned to clients.
  password_hash TEXT,
  password_salt TEXT,
  auth_token_hash TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Upgrade existing profiles without replacing the table or its application data.
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS password_hash TEXT,
  ADD COLUMN IF NOT EXISTS password_salt TEXT,
  ADD COLUMN IF NOT EXISTS auth_token_hash TEXT,
  ADD COLUMN IF NOT EXISTS plan_tier TEXT,
  ADD COLUMN IF NOT EXISTS paid_plan_tier VARCHAR(20),
  ADD COLUMN IF NOT EXISTS paid_plan_expires_at TIMESTAMPTZ;

-- Keep the paid entitlement apart from the currently selected tier. A free
-- fallback or stale client must not replace a purchased plan before expiry.
UPDATE public.profiles
SET paid_plan_tier = subscription_tier,
    paid_plan_expires_at = expires_at
WHERE paid_plan_tier IS NULL
  AND subscription_tier IN ('basic', 'pro', 'business')
  AND subscription_status IN ('active', 'paid')
  AND expires_at IS NOT NULL;

-- Payment plans use the same public tier labels (basic/pro/business). Older
-- installs may still have the legacy plan_tier_enum (starter/pro/enterprise),
-- so make this profile field text before syncing directly from payments.plan_tier.
DROP POLICY IF EXISTS "profiles_update_self_policy" ON public.profiles;
ALTER TABLE public.profiles ALTER COLUMN plan_tier DROP DEFAULT;
ALTER TABLE public.profiles ALTER COLUMN plan_tier TYPE TEXT USING plan_tier::TEXT;
ALTER TABLE public.profiles ALTER COLUMN plan_tier SET DEFAULT 'starter';
CREATE POLICY "profiles_update_self_policy"
  ON public.profiles
  FOR UPDATE
  USING (auth.uid()::text = id)
  WITH CHECK (
    auth.uid()::text = id
    AND role = (SELECT role FROM public.profiles WHERE id = auth.uid()::text)
    AND plan_tier = (SELECT plan_tier FROM public.profiles WHERE id = auth.uid()::text)
  );

-- Index for speedy lookups
CREATE INDEX IF NOT EXISTS idx_profiles_email ON public.profiles(email);
CREATE INDEX IF NOT EXISTS idx_profiles_ref_code ON public.profiles(referral_code);
CREATE INDEX IF NOT EXISTS idx_profiles_sub_status ON public.profiles(subscription_status);
CREATE INDEX IF NOT EXISTS idx_profiles_expires_at ON public.profiles(expires_at);

-- ----------------------------------------------------------------------------
-- 1b. LEGACY USERS TABLE
-- Retained for compatibility with existing installs; auth now reads/writes
-- profiles and the migration below copies existing records. Never store the
-- submitted plaintext password.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  full_name TEXT,
  role VARCHAR(20) DEFAULT 'user' NOT NULL,
  admin BOOLEAN NOT NULL DEFAULT FALSE,
  subscription_tier VARCHAR(20) DEFAULT 'free' NOT NULL,
  subscription_status VARCHAR(20) DEFAULT 'unpaid' NOT NULL,
  business BOOLEAN NOT NULL DEFAULT FALSE,
  channel_limit INT DEFAULT 1 NOT NULL,
  video_limit INT DEFAULT 1 NOT NULL,
  duration_days INT DEFAULT 3 NOT NULL,
  hour_limit INT DEFAULT 10 NOT NULL,
  has_watermark BOOLEAN DEFAULT TRUE NOT NULL,
  is_brand_free BOOLEAN DEFAULT FALSE NOT NULL,
  price_bdt NUMERIC(10, 2) DEFAULT 0 NOT NULL,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  auth_token_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ,
  referral_code VARCHAR(30),
  reward_credits_bdt NUMERIC(10, 2) DEFAULT 0 NOT NULL,
  trial_days_bonus INT DEFAULT 0 NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

-- Upgrade pre-existing users tables in place. The custom-auth API creates its
-- own account IDs, so public.users.id must not require a matching auth.users
-- row. Existing UUID columns remain valid because the API IDs are UUIDs.
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS id TEXT,
  ADD COLUMN IF NOT EXISTS email TEXT,
  ADD COLUMN IF NOT EXISTS full_name TEXT,
  ADD COLUMN IF NOT EXISTS role VARCHAR(20) DEFAULT 'user',
  ADD COLUMN IF NOT EXISTS admin BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS subscription_tier VARCHAR(20) DEFAULT 'free',
  ADD COLUMN IF NOT EXISTS subscription_status VARCHAR(20) DEFAULT 'unpaid',
  ADD COLUMN IF NOT EXISTS business BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS channel_limit INT DEFAULT 1,
  ADD COLUMN IF NOT EXISTS video_limit INT DEFAULT 1,
  ADD COLUMN IF NOT EXISTS duration_days INT DEFAULT 3,
  ADD COLUMN IF NOT EXISTS hour_limit INT DEFAULT 10,
  ADD COLUMN IF NOT EXISTS has_watermark BOOLEAN DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS is_brand_free BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS price_bdt NUMERIC(10, 2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS password_hash TEXT,
  ADD COLUMN IF NOT EXISTS password_salt TEXT,
  ADD COLUMN IF NOT EXISTS auth_token_hash TEXT,
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS referral_code VARCHAR(30),
  ADD COLUMN IF NOT EXISTS referred_by_code VARCHAR(30),
  ADD COLUMN IF NOT EXISTS reward_credits_bdt NUMERIC(10, 2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS trial_days_bonus INT DEFAULT 0,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

DO $$
DECLARE
  id_attnum SMALLINT;
  fk RECORD;
BEGIN
  SELECT attnum INTO id_attnum
  FROM pg_attribute
  WHERE attrelid = 'public.users'::regclass AND attname = 'id' AND NOT attisdropped;

  FOR fk IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.users'::regclass
      AND contype = 'f'
      AND confrelid = 'auth.users'::regclass
      AND conkey @> ARRAY[id_attnum]
  LOOP
    EXECUTE format('ALTER TABLE public.users DROP CONSTRAINT %I', fk.conname);
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS users_id_upsert_uidx ON public.users(id);

-- Move legacy custom-auth accounts into profiles so new auth reads and writes
-- use the application profile table. Existing profile rows take precedence.
INSERT INTO public.profiles (
  id, email, full_name, role, subscription_tier, subscription_status,
  channel_limit, video_limit, duration_days, hour_limit, has_watermark,
  is_brand_free, price_bdt, expires_at, referral_code, referred_by_code,
  reward_credits_bdt, trial_days_bonus, password_hash, password_salt, auth_token_hash,
  created_at, updated_at
)
SELECT
  id, email, full_name, CASE WHEN role = 'admin' THEN 'admin' ELSE 'user' END,
  subscription_tier, subscription_status, channel_limit, video_limit,
  duration_days, hour_limit, has_watermark, is_brand_free, price_bdt,
  expires_at, referral_code, referred_by_code, reward_credits_bdt,
  trial_days_bonus, password_hash, password_salt, auth_token_hash, created_at, updated_at
FROM public.users
ON CONFLICT DO NOTHING;

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.users FROM anon, authenticated;
GRANT ALL ON TABLE public.users TO service_role;

-- ----------------------------------------------------------------------------
-- 1c. STREAMS TABLE
-- Worker/API persistence uses a service-role Supabase client. TEXT identifiers
-- match the custom-auth account IDs and local stream catalog used by backend.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.streams (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  video_url TEXT NOT NULL,
  stream_key TEXT NOT NULL,
  rtmp_server_url TEXT NOT NULL DEFAULT 'rtmp://a.rtmp.youtube.com/live2',
  is_looping BOOLEAN NOT NULL DEFAULT TRUE,
  direct_copy_mode BOOLEAN NOT NULL DEFAULT TRUE,
  status TEXT NOT NULL DEFAULT 'idle',
  ffmpeg_pid INTEGER,
  worker_node_id TEXT,
  last_heartbeat TIMESTAMPTZ,
  uptime_seconds BIGINT NOT NULL DEFAULT 0,
  current_bitrate_kbps INTEGER NOT NULL DEFAULT 0,
  fps NUMERIC(5, 2) NOT NULL DEFAULT 0,
  cpu_usage_pct NUMERIC(5, 2) NOT NULL DEFAULT 0,
  mem_usage_mb NUMERIC(8, 2) NOT NULL DEFAULT 0,
  last_error TEXT,
  logs JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_started_at TIMESTAMPTZ,
  last_stopped_at TIMESTAMPTZ,
  normalized BOOLEAN NOT NULL DEFAULT FALSE,
  normalization_status VARCHAR(20) NOT NULL DEFAULT 'pending',
  normalized_object_key TEXT,
  normalization_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Bring an existing streams table up to the worker persistence contract too.
ALTER TABLE public.streams
  ADD COLUMN IF NOT EXISTS video_url TEXT,
  ADD COLUMN IF NOT EXISTS stream_key TEXT,
  ADD COLUMN IF NOT EXISTS rtmp_server_url TEXT NOT NULL DEFAULT 'rtmp://a.rtmp.youtube.com/live2',
  ADD COLUMN IF NOT EXISTS is_looping BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS direct_copy_mode BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'idle',
  ADD COLUMN IF NOT EXISTS ffmpeg_pid INTEGER,
  ADD COLUMN IF NOT EXISTS worker_node_id TEXT,
  ADD COLUMN IF NOT EXISTS last_heartbeat TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS uptime_seconds BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS current_bitrate_kbps INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fps NUMERIC(5, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cpu_usage_pct NUMERIC(5, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS mem_usage_mb NUMERIC(8, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_error TEXT,
  ADD COLUMN IF NOT EXISTS logs JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS last_started_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_stopped_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS normalized BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS normalization_status VARCHAR(20) NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS normalized_object_key TEXT,
  ADD COLUMN IF NOT EXISTS normalization_error TEXT,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  DROP COLUMN IF EXISTS title,
  DROP COLUMN IF EXISTS description,
  DROP COLUMN IF EXISTS category,
  DROP COLUMN IF EXISTS visibility,
  DROP COLUMN IF EXISTS scheduled_for,
  DROP COLUMN IF EXISTS orientation,
  DROP COLUMN IF EXISTS audience,
  DROP COLUMN IF EXISTS thumbnail_url;

CREATE INDEX IF NOT EXISTS idx_streams_user_id ON public.streams(user_id);
CREATE INDEX IF NOT EXISTS idx_streams_status ON public.streams(status);
CREATE INDEX IF NOT EXISTS idx_streams_user_status ON public.streams(user_id, status);

-- ----------------------------------------------------------------------------
-- 2. USER REFERRALS TABLE
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.user_referrals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  referrer_user_id TEXT NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  referred_user_id TEXT NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  invite_code VARCHAR(30) NOT NULL,
  reward_type VARCHAR(50) NOT NULL CHECK (reward_type IN ('trial_extension_days', 'discount_credits')),
  reward_value INT NOT NULL, -- e.g. 3 (days) or 200 (BDT credits)
  status VARCHAR(20) DEFAULT 'completed' CHECK (status IN ('pending', 'completed', 'claimed')),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  redeemed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON public.user_referrals(referrer_user_id);
CREATE INDEX IF NOT EXISTS idx_referrals_invite_code ON public.user_referrals(invite_code);

-- ----------------------------------------------------------------------------
-- 3. PROMO CODES & COUPONS TABLE
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.coupons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code VARCHAR(50) UNIQUE NOT NULL,
  discount_type VARCHAR(20) NOT NULL CHECK (discount_type IN ('percent', 'fixed_bdt')),
  discount_value NUMERIC(10, 2) NOT NULL,
  applicable_tiers TEXT[] DEFAULT '{free,basic,pro,business}',
  max_uses INT DEFAULT 500,
  times_used INT DEFAULT 0,
  valid_until TIMESTAMPTZ,
  is_active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_coupons_code ON public.coupons(code);

-- Seed default coupons
INSERT INTO public.coupons (code, discount_type, discount_value, applicable_tiers, max_uses, times_used, is_active)
VALUES
  ('PULSE20', 'percent', 20.00, '{basic,pro,business}', 1000, 14, TRUE),
  ('CREATOR500', 'fixed_bdt', 500.00, '{basic,pro,business}', 500, 28, TRUE),
  ('VIP30', 'percent', 30.00, '{pro,business}', 200, 8, TRUE)
ON CONFLICT (code) DO NOTHING;

-- ----------------------------------------------------------------------------
-- 4. IN-APP AUTOMATED NOTIFICATIONS TABLE
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  type VARCHAR(30) NOT NULL CHECK (type IN ('expiry_24h', 'expiry_2h', 'expired', 'referral_reward', 'discount_alert', 'system')),
  is_read BOOLEAN DEFAULT FALSE,
  action_url TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_notifications_user_read ON public.notifications(user_id, is_read);

-- ----------------------------------------------------------------------------
-- 4b. Legacy stream metadata was dropped from public.streams; those values are
-- retained only in the local app catalog and are not needed for RTMP delivery.
-- ----------------------------------------------------------------------------
-- ----------------------------------------------------------------------------
-- 5. MULTI-PLATFORM MULTI-CAST DESTINATIONS TABLE
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.stream_destinations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  stream_id TEXT NOT NULL REFERENCES public.streams(id) ON DELETE CASCADE,
  platform VARCHAR(30) NOT NULL CHECK (platform IN ('youtube', 'twitch', 'kick', 'custom')),
  destination_label TEXT NOT NULL,
  rtmp_server_url TEXT NOT NULL,
  stream_key TEXT NOT NULL,
  is_enabled BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_destinations_stream ON public.stream_destinations(stream_id);

-- ----------------------------------------------------------------------------
-- 6. REAL-TIME TELEMETRY LOGS TABLE
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.stream_telemetry_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  stream_id TEXT NOT NULL REFERENCES public.streams(id) ON DELETE CASCADE,
  bitrate_kbps INT NOT NULL,
  fps NUMERIC(5, 2) NOT NULL,
  dropped_frames INT DEFAULT 0,
  cpu_pct NUMERIC(5, 2) NOT NULL,
  mem_mb NUMERIC(6, 2) NOT NULL,
  health_status VARCHAR(20) DEFAULT 'excellent',
  recorded_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_telemetry_stream_time ON public.stream_telemetry_logs(stream_id, recorded_at DESC);

-- ----------------------------------------------------------------------------
-- 7. TUTORIAL VIDEOS TABLE
-- Storing guide videos with view access for all and admin-only write permissions
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.tutorial_videos (
  id TEXT PRIMARY KEY,
  title VARCHAR(255) NOT NULL,
  description TEXT,
  video_url TEXT NOT NULL,
  youtube_id VARCHAR(50),
  category VARCHAR(50) DEFAULT 'getting_started' CHECK (category IN ('getting_started', 'youtube_setup', 'stream_keys', 'troubleshooting', 'pro_tips')),
  duration_minutes INT DEFAULT 5,
  thumbnail_url TEXT,
  created_by TEXT DEFAULT 'Admin',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tutorial_category ON public.tutorial_videos(category);

-- ----------------------------------------------------------------------------
-- Row-Level Security (RLS) Rules for Supabase
-- ----------------------------------------------------------------------------
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.streams ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_referrals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.coupons ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stream_destinations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stream_telemetry_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tutorial_videos ENABLE ROW LEVEL SECURITY;

-- API/worker operations use the service-role key and do not depend on end-user
-- RLS policies. Do not configure FORCE ROW LEVEL SECURITY on these tables.
REVOKE ALL ON TABLE public.streams, public.stream_destinations FROM anon, authenticated;
GRANT ALL ON TABLE public.streams, public.stream_destinations TO service_role;
GRANT ALL ON TABLE public.profiles TO service_role;

-- RLS Policies
CREATE POLICY "Public read tutorial videos" ON public.tutorial_videos
  FOR SELECT USING (TRUE);

CREATE POLICY "Admin write tutorial videos" ON public.tutorial_videos
  FOR ALL USING (EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid()::text AND role = 'admin'));

-- RLS Policies
CREATE POLICY "Public read active coupons" ON public.coupons
  FOR SELECT USING (is_active = TRUE);

CREATE POLICY "Users can read own profile" ON public.profiles
  FOR SELECT USING (auth.uid()::text = id OR role = 'admin');

CREATE POLICY "Users can read own notifications" ON public.notifications
  FOR SELECT USING (auth.uid()::text = user_id);

CREATE POLICY "Users can update own notifications" ON public.notifications
  FOR UPDATE USING (auth.uid()::text = user_id);

-- ----------------------------------------------------------------------------
-- 7. AUTOMATED REFERRAL REWARD TRIGGER FUNCTION
-- Automatically applies trial day extensions or discount credits to referrer!
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.handle_referral_reward()
RETURNS TRIGGER AS $$
BEGIN
  -- If referrer is on Free Plan, extend trial duration by 3 days
  -- If referrer is on a Paid Tier, grant 200 BDT reward credits
  IF NEW.reward_type = 'trial_extension_days' THEN
    UPDATE public.profiles
    SET trial_days_bonus = COALESCE(trial_days_bonus, 0) + NEW.reward_value,
        duration_days = duration_days + NEW.reward_value,
        expires_at = COALESCE(expires_at, NOW()) + (NEW.reward_value || ' days')::INTERVAL,
        updated_at = NOW()
    WHERE id = NEW.referrer_user_id;
  ELSIF NEW.reward_type = 'discount_credits' THEN
    UPDATE public.profiles
    SET reward_credits_bdt = COALESCE(reward_credits_bdt, 0) + NEW.reward_value,
        updated_at = NOW()
    WHERE id = NEW.referrer_user_id;
  END IF;

  -- Create in-app celebration notification for the referrer
  INSERT INTO public.notifications (user_id, title, message, type)
  VALUES (
    NEW.referrer_user_id,
    '🎁 Referral Bonus Credited!',
    'A fellow streamer joined using your invite code (' || NEW.invite_code || '). You received ' ||
      CASE WHEN NEW.reward_type = 'trial_extension_days'
           THEN '+' || NEW.reward_value || ' Bonus Days'
           ELSE '+' || NEW.reward_value || ' BDT Credits'
      END || '!',
    'referral_reward'
  );

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP TRIGGER IF EXISTS trg_referral_reward_applied ON public.user_referrals;
CREATE TRIGGER trg_referral_reward_applied
  AFTER INSERT ON public.user_referrals
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_referral_reward();

-- ----------------------------------------------------------------------------
-- 8. MANUAL SUBSCRIPTION PAYMENT REQUESTS TABLE (bKash, Nagad & Rocket Approval Flow)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.subscription_payment_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  user_email TEXT NOT NULL,
  plan_tier VARCHAR(20) NOT NULL CHECK (plan_tier IN ('free', 'basic', 'pro', 'business')),
  amount_bdt INT NOT NULL,
  payment_method VARCHAR(20) NOT NULL CHECK (payment_method IN ('bkash', 'nagad', 'rocket')),
  account_number VARCHAR(30) NOT NULL,
  sender_phone VARCHAR(30),
  trx_id VARCHAR(100) NOT NULL,
  screenshot_url TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'completed', 'active', 'rejected')),
  rejection_reason TEXT,
  coupon_code VARCHAR(50),
  discount_bdt INT DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  approved_at TIMESTAMPTZ,
  approved_by TEXT REFERENCES public.profiles(id)
);

CREATE INDEX IF NOT EXISTS idx_payment_requests_user ON public.subscription_payment_requests(user_id);
CREATE INDEX IF NOT EXISTS idx_payment_requests_status ON public.subscription_payment_requests(status);
CREATE INDEX IF NOT EXISTS idx_payment_requests_trx ON public.subscription_payment_requests(trx_id);

ALTER TABLE public.subscription_payment_requests DROP CONSTRAINT IF EXISTS subscription_payment_requests_plan_tier_check;
ALTER TABLE public.subscription_payment_requests
  ADD CONSTRAINT subscription_payment_requests_plan_tier_check
  CHECK (plan_tier IN ('free', 'basic', 'pro', 'business'));

ALTER TABLE public.subscription_payment_requests ENABLE ROW LEVEL SECURITY;

CREATE POLICY "payment_requests_select_policy"
  ON public.subscription_payment_requests
  FOR SELECT USING (auth.uid()::text = user_id OR auth.role() = 'service_role' OR EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid()::text AND role = 'admin'));

CREATE POLICY "payment_requests_insert_policy"
  ON public.subscription_payment_requests
  FOR INSERT WITH CHECK (auth.uid()::text = user_id OR auth.role() = 'service_role');

CREATE POLICY "payment_requests_autonomous_update_policy"
  ON public.subscription_payment_requests
  FOR UPDATE USING (auth.role() = 'service_role' OR auth.uid()::text = user_id OR EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid()::text AND role = 'admin'));

-- Canonical payments table used by the API, payment screen, and admin review.
-- The legacy subscription_payment_requests table is retained for compatibility.
CREATE TABLE IF NOT EXISTS public.payments (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  user_email TEXT NOT NULL,
  user_name TEXT,
  plan_tier VARCHAR(20) NOT NULL CHECK (plan_tier IN ('free', 'basic', 'pro', 'business')),
  amount_bdt INTEGER NOT NULL CHECK (amount_bdt >= 0),
  payment_method VARCHAR(20) NOT NULL CHECK (payment_method IN ('bkash', 'nagad', 'rocket')),
  account_number VARCHAR(50) NOT NULL,
  sender_phone VARCHAR(30),
  trx_id VARCHAR(100) NOT NULL,
  screenshot_url TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  rejection_reason TEXT,
  coupon_code VARCHAR(50),
  original_price INTEGER,
  discount_amount INTEGER NOT NULL DEFAULT 0,
  paid_amount INTEGER,
  discount_bdt INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_at TIMESTAMPTZ,
  approved_by TEXT REFERENCES public.profiles(id)
);

CREATE INDEX IF NOT EXISTS idx_payments_user_created ON public.payments(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payments_status_created ON public.payments(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payments_trx_id ON public.payments(trx_id);

ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS original_price INTEGER,
  ADD COLUMN IF NOT EXISTS discount_amount INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS paid_amount INTEGER;
REVOKE ALL ON TABLE public.payments FROM anon, authenticated;
GRANT ALL ON TABLE public.payments TO service_role;

-- Upgrade payment tables created by earlier schema revisions to recognize all
-- terminal success states used by admin tools and direct Table Editor updates.
ALTER TABLE public.payments DROP CONSTRAINT IF EXISTS payments_status_check;
ALTER TABLE public.payments
  ADD CONSTRAINT payments_status_check
  CHECK (status IN ('pending', 'approved', 'completed', 'active', 'rejected'));
ALTER TABLE public.payments DROP CONSTRAINT IF EXISTS payments_plan_tier_check;
ALTER TABLE public.payments
  ADD CONSTRAINT payments_plan_tier_check
  CHECK (plan_tier IN ('free', 'basic', 'pro', 'business'));

CREATE OR REPLACE FUNCTION public.activate_profile_for_successful_payment()
RETURNS TRIGGER AS $$
DECLARE
  target_profile_id TEXT;
  legacy_tier TEXT;
  tier_channel_limit INTEGER;
  tier_video_limit INTEGER;
  tier_duration_days INTEGER;
  tier_hour_limit INTEGER;
  tier_has_watermark BOOLEAN;
  tier_is_brand_free BOOLEAN;
  tier_price_bdt NUMERIC(10, 2);
  expires_on TIMESTAMPTZ := NOW() + INTERVAL '30 days';
  existing_paid_plan_tier TEXT;
  existing_paid_plan_expiry TIMESTAMPTZ;
  profile_values JSONB;
  typed_profile public.profiles;
BEGIN
  -- A payment can move through approved -> completed -> active. Activate the
  -- entitlement only on its first successful transition.
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status IN ('approved', 'completed', 'active') THEN
      RETURN NEW;
    END IF;
  END IF;

  IF NEW.status NOT IN ('approved', 'completed', 'active') THEN
    RETURN NEW;
  END IF;

  SELECT id INTO target_profile_id
  FROM public.profiles
  WHERE id = NEW.user_id
  LIMIT 1;

  IF target_profile_id IS NULL AND NEW.user_email IS NOT NULL THEN
    SELECT id INTO target_profile_id
    FROM public.profiles
    WHERE lower(email) = lower(NEW.user_email)
    LIMIT 1;
  END IF;

  IF target_profile_id IS NULL THEN
    RAISE EXCEPTION 'Cannot activate payment %: matching profile was not found', NEW.id;
  END IF;

  SELECT paid_plan_tier, paid_plan_expires_at
  INTO existing_paid_plan_tier, existing_paid_plan_expiry
  FROM public.profiles
  WHERE id = target_profile_id;

  CASE NEW.plan_tier
    WHEN 'free' THEN
      legacy_tier := 'free';
      tier_channel_limit := 1;
      tier_video_limit := 1;
      tier_duration_days := 3;
      tier_hour_limit := 10;
      tier_has_watermark := TRUE;
      tier_is_brand_free := FALSE;
      tier_price_bdt := 0;
    WHEN 'basic' THEN
      legacy_tier := 'basic';
      tier_channel_limit := 1;
      tier_video_limit := 1;
      tier_duration_days := 30;
      tier_hour_limit := NULL;
      tier_has_watermark := FALSE;
      tier_is_brand_free := TRUE;
      tier_price_bdt := 1200;
    WHEN 'pro' THEN
      legacy_tier := 'pro';
      tier_channel_limit := 2;
      tier_video_limit := 2;
      tier_duration_days := 30;
      tier_hour_limit := NULL;
      tier_has_watermark := FALSE;
      tier_is_brand_free := TRUE;
      tier_price_bdt := 4000;
    WHEN 'business' THEN
      legacy_tier := 'business';
      tier_channel_limit := 4;
      tier_video_limit := 4;
      tier_duration_days := 30;
      tier_hour_limit := NULL;
      tier_has_watermark := FALSE;
      tier_is_brand_free := TRUE;
      tier_price_bdt := 12000;
    ELSE
      RAISE EXCEPTION 'Cannot activate payment %: unsupported plan tier %', NEW.id, NEW.plan_tier;
  END CASE;

  -- A renewal extends the identical paid tier. A verified purchase of a new
  -- tier begins immediately and becomes the new retained entitlement.
  IF existing_paid_plan_tier = NEW.plan_tier
     AND existing_paid_plan_expiry > NOW() THEN
    expires_on := existing_paid_plan_expiry + (tier_duration_days || ' days')::INTERVAL;
  ELSE
    expires_on := NOW() + (tier_duration_days || ' days')::INTERVAL;
  END IF;

  profile_values := jsonb_build_object(
    'plan_tier', legacy_tier,
    'subscription_tier', NEW.plan_tier,
    'subscription_status', 'active',
    'channel_limit', tier_channel_limit,
    'video_limit', tier_video_limit,
    'duration_days', tier_duration_days,
    'hour_limit', tier_hour_limit,
    'has_watermark', tier_has_watermark,
    'is_brand_free', tier_is_brand_free,
    'price_bdt', tier_price_bdt,
    'expires_at', expires_on,
    'paid_plan_tier', NEW.plan_tier,
    'paid_plan_expires_at', expires_on,
    'updated_at', NOW()
  );

  -- Populate through the actual column types so legacy enum-backed plan_tier
  -- columns and text-based schemas are both supported.
  typed_profile := jsonb_populate_record(NULL::public.profiles, profile_values);

  UPDATE public.profiles
  SET plan_tier = typed_profile.plan_tier,
      subscription_tier = typed_profile.subscription_tier,
      subscription_status = typed_profile.subscription_status,
      channel_limit = typed_profile.channel_limit,
      video_limit = typed_profile.video_limit,
      duration_days = typed_profile.duration_days,
      hour_limit = typed_profile.hour_limit,
      has_watermark = typed_profile.has_watermark,
      is_brand_free = typed_profile.is_brand_free,
      price_bdt = typed_profile.price_bdt,
      expires_at = typed_profile.expires_at,
      paid_plan_tier = typed_profile.paid_plan_tier,
      paid_plan_expires_at = typed_profile.paid_plan_expires_at,
      updated_at = NOW()
  WHERE id = target_profile_id;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP TRIGGER IF EXISTS trg_activate_profile_on_payment_insert ON public.payments;
CREATE TRIGGER trg_activate_profile_on_payment_insert
  AFTER INSERT ON public.payments
  FOR EACH ROW
  WHEN (NEW.status IN ('approved', 'completed', 'active'))
  EXECUTE FUNCTION public.activate_profile_for_successful_payment();

DROP TRIGGER IF EXISTS trg_activate_profile_on_payment_status_update ON public.payments;
CREATE TRIGGER trg_activate_profile_on_payment_status_update
  AFTER UPDATE OF status ON public.payments
  FOR EACH ROW
  WHEN (NEW.status IN ('approved', 'completed', 'active'))
  EXECUTE FUNCTION public.activate_profile_for_successful_payment();

INSERT INTO public.payments (
  id, user_id, user_email, user_name, plan_tier, amount_bdt, payment_method,
  account_number, sender_phone, trx_id, screenshot_url, status, rejection_reason,
  coupon_code, discount_bdt, created_at, updated_at, approved_at, approved_by
)
SELECT
  id::text, user_id, user_email, NULL, plan_tier, amount_bdt, payment_method,
  account_number, sender_phone, trx_id, screenshot_url, status, rejection_reason,
  coupon_code, discount_bdt, created_at, updated_at, approved_at, approved_by
FROM public.subscription_payment_requests
ON CONFLICT (id) DO NOTHING;

-- Backfill profiles for already-approved payment rows when this migration is
-- installed or re-applied; the trigger preserves existing matching expiry.
UPDATE public.payments
SET status = status
WHERE status IN ('approved', 'completed', 'active');

-- Supabase-backed system and admin-managed application configuration.
CREATE TABLE IF NOT EXISTS public.system_settings (
  id VARCHAR(64) PRIMARY KEY DEFAULT 'primary_cluster',
  cluster_name VARCHAR(100) NOT NULL DEFAULT 'StreamPulse Cluster',
  cluster_mode VARCHAR(32) NOT NULL DEFAULT 'production',
  worker_concurrency INTEGER NOT NULL DEFAULT 16,
  max_global_streams INTEGER NOT NULL DEFAULT 120,
  bullmq_job_timeout_ms INTEGER NOT NULL DEFAULT 60000,
  bullmq_rate_limit_max INTEGER NOT NULL DEFAULT 25,
  bullmq_rate_limit_duration_ms INTEGER NOT NULL DEFAULT 1000,
  redis_cache_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  redis_cache_ttl_seconds INTEGER NOT NULL DEFAULT 300,
  redis_metrics_sync_interval_ms INTEGER NOT NULL DEFAULT 5000,
  heartbeat_timeout_seconds INTEGER NOT NULL DEFAULT 25,
  auto_failover_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  enforce_direct_copy_mode BOOLEAN NOT NULL DEFAULT TRUE,
  supabase_storage_bucket VARCHAR(128) NOT NULL DEFAULT 'stream-assets',
  supabase_storage_public_url TEXT,
  storage_signed_url_expiry_seconds INTEGER NOT NULL DEFAULT 86400,
  last_scaled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by TEXT REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.system_settings (id) VALUES ('primary_cluster') ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.admin_settings (
  id TEXT PRIMARY KEY,
  value JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by TEXT REFERENCES public.profiles(id) ON DELETE SET NULL
);

-- Public social and support destinations. The single `primary` row is edited
-- directly from Supabase's Table Editor or SQL Editor; empty values mean that
-- destination is intentionally not displayed by the application.
CREATE TABLE IF NOT EXISTS public.platform_settings (
  key TEXT PRIMARY KEY DEFAULT 'primary',
  youtube_url TEXT NOT NULL DEFAULT '',
  facebook_url TEXT NOT NULL DEFAULT '',
  telegram_url TEXT NOT NULL DEFAULT '',
  whatsapp_number TEXT NOT NULL DEFAULT '',
  terms_notice TEXT,
  aup_notice TEXT,
  privacy_notice TEXT,
  tutorials_content TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by TEXT REFERENCES public.profiles(id) ON DELETE SET NULL
);

-- Keep existing deployments compatible when this schema is re-applied.
ALTER TABLE public.platform_settings
  ADD COLUMN IF NOT EXISTS terms_notice TEXT,
  ADD COLUMN IF NOT EXISTS aup_notice TEXT,
  ADD COLUMN IF NOT EXISTS privacy_notice TEXT,
  ADD COLUMN IF NOT EXISTS tutorials_content TEXT;

INSERT INTO public.platform_settings (key)
VALUES ('primary')
ON CONFLICT (key) DO NOTHING;

ALTER TABLE public.platform_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.platform_settings FROM anon, authenticated;
GRANT SELECT ON TABLE public.platform_settings TO anon, authenticated;
GRANT ALL ON TABLE public.platform_settings TO service_role;
DROP POLICY IF EXISTS "Public read platform settings" ON public.platform_settings;
CREATE POLICY "Public read platform settings"
  ON public.platform_settings FOR SELECT USING (TRUE);

CREATE OR REPLACE FUNCTION public.set_platform_settings_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS platform_settings_set_updated_at ON public.platform_settings;
CREATE TRIGGER platform_settings_set_updated_at
  BEFORE UPDATE ON public.platform_settings
  FOR EACH ROW
  EXECUTE FUNCTION public.set_platform_settings_updated_at();

-- Permit Table Editor updates to reach connected frontend clients immediately.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
     AND NOT EXISTS (
       SELECT 1 FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime'
         AND schemaname = 'public'
         AND tablename = 'platform_settings'
     ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.platform_settings;
  END IF;
END $$;

-- Payment destinations are individual columns so they can be managed and
-- observed directly in the Supabase Table Editor and over Supabase Realtime.
CREATE TABLE IF NOT EXISTS public.payment_gateway_settings (
  key TEXT PRIMARY KEY DEFAULT 'primary',
  bkash_personal TEXT NOT NULL DEFAULT '01712-345678',
  bkash_merchant TEXT NOT NULL DEFAULT '01987-654321',
  nagad_personal TEXT NOT NULL DEFAULT '01812-345678',
  nagad_merchant TEXT NOT NULL DEFAULT '01612-345678',
  rocket_personal TEXT NOT NULL DEFAULT '01712-345678',
  rocket_merchant TEXT NOT NULL DEFAULT '01987-654321',
  whatsapp_number TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by TEXT REFERENCES public.profiles(id) ON DELETE SET NULL
);

-- Upgrade installations where the table was previously created with a
-- numeric/bigint `id`; API lookups and realtime filters use this text key.
ALTER TABLE public.payment_gateway_settings ADD COLUMN IF NOT EXISTS key TEXT;
WITH missing_keys AS (
  SELECT ctid, row_number() OVER (ORDER BY ctid) AS row_number
  FROM public.payment_gateway_settings
  WHERE key IS NULL
)
UPDATE public.payment_gateway_settings AS settings
SET key = CASE
  WHEN missing_keys.row_number = 1 THEN 'primary'
  ELSE 'legacy-' || missing_keys.row_number::TEXT
END
FROM missing_keys
WHERE settings.ctid = missing_keys.ctid;

ALTER TABLE public.payment_gateway_settings ALTER COLUMN key SET DEFAULT 'primary';
ALTER TABLE public.payment_gateway_settings ALTER COLUMN key SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS payment_gateway_settings_key_uidx
  ON public.payment_gateway_settings(key);

-- Migrate existing JSON-backed payment values once; rerunning this schema
-- never overwrites later Table Editor or Admin Dashboard edits.
INSERT INTO public.payment_gateway_settings (
  key, bkash_personal, bkash_merchant, nagad_personal, nagad_merchant,
  rocket_personal, rocket_merchant, whatsapp_number
)
SELECT
  'primary',
  COALESCE(value->>'bkash_personal', value->>'bkash_number', '01712-345678'),
  COALESCE(value->>'bkash_merchant', '01987-654321'),
  COALESCE(value->>'nagad_personal', value->>'nagad_number', '01812-345678'),
  COALESCE(value->>'nagad_merchant', '01612-345678'),
  COALESCE(value->>'rocket_personal', value->>'rocket_number', '01712-345678'),
  COALESCE(value->>'rocket_merchant', '01987-654321'),
  COALESCE(value->>'whatsapp_number', '')
FROM public.admin_settings
WHERE id = 'payment_gateways'
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.payment_gateway_settings (key)
VALUES ('primary')
ON CONFLICT (key) DO NOTHING;

ALTER TABLE public.payment_gateway_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.payment_gateway_settings FROM anon, authenticated;
GRANT SELECT ON TABLE public.payment_gateway_settings TO anon, authenticated;
GRANT ALL ON TABLE public.payment_gateway_settings TO service_role;
DROP POLICY IF EXISTS "Public read payment gateway settings" ON public.payment_gateway_settings;
CREATE POLICY "Public read payment gateway settings"
  ON public.payment_gateway_settings FOR SELECT USING (TRUE);

-- Enable Table Editor changes to publish postgres_changes events when the
-- standard Supabase Realtime publication is present.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
     AND NOT EXISTS (
       SELECT 1 FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime'
         AND schemaname = 'public'
         AND tablename = 'payment_gateway_settings'
     ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.payment_gateway_settings;
  END IF;
END $$;

-- ============================================================================
-- 7. PAYMENT GATEWAY CONFIGS (bKash / Nagad / Rocket manual payment numbers)
-- Fully database-driven via SQL. Admins can insert/update/delete rows directly
-- in the Supabase Table Editor or via raw SQL; no code or redeploy required.
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.payment_gateway_configs (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  provider TEXT NOT NULL CHECK (provider IN ('bkash', 'nagad', 'rocket')),
  account_type TEXT NOT NULL CHECK (account_type IN ('personal', 'merchant')),
  phone_number TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by TEXT REFERENCES public.profiles(id) ON DELETE SET NULL,
  UNIQUE (provider, account_type)
);

-- Default rows for bKash, Nagad, and Rocket (Personal & Merchant accounts)
INSERT INTO public.payment_gateway_configs (provider, account_type, phone_number, is_active)
VALUES
  ('bkash',  'personal', '01712-345678', TRUE),
  ('bkash',  'merchant', '01987-654321', TRUE),
  ('nagad',  'personal', '01812-345678', TRUE),
  ('nagad',  'merchant', '01612-345678', TRUE),
  ('rocket', 'personal', '01712-345678', TRUE),
  ('rocket', 'merchant', '01987-654321', TRUE)
ON CONFLICT (provider, account_type) DO NOTHING;

-- Index for fast active-config lookups used by /api/payments/gateway-configs
CREATE INDEX IF NOT EXISTS idx_payment_gateway_configs_active
  ON public.payment_gateway_configs(is_active, provider, account_type);

-- RLS: anyone may read gateway configs; only service_role (server/admin SQL) may manage
ALTER TABLE public.payment_gateway_configs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.payment_gateway_configs FROM anon, authenticated;
GRANT SELECT ON TABLE public.payment_gateway_configs TO anon, authenticated;
GRANT ALL ON TABLE public.payment_gateway_configs TO service_role;

DROP POLICY IF EXISTS "Allow public read access" ON public.payment_gateway_configs;
CREATE POLICY "Allow public read access"
  ON public.payment_gateway_configs
  FOR SELECT
  USING (true);

-- Publish table changes over Supabase Realtime so connected frontends stay in sync
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
     AND NOT EXISTS (
       SELECT 1 FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime'
         AND schemaname = 'public'
         AND tablename = 'payment_gateway_configs'
     ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.payment_gateway_configs;
  END IF;
END $$;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS is_banned BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS referral_code VARCHAR(30),
  ADD COLUMN IF NOT EXISTS referred_by_code VARCHAR(30),
  ADD COLUMN IF NOT EXISTS reward_credits_bdt NUMERIC(10, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS trial_days_bonus INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS auth_token_hash TEXT,
  ADD COLUMN IF NOT EXISTS password_hash TEXT,
  ADD COLUMN IF NOT EXISTS password_salt TEXT;

CREATE TABLE IF NOT EXISTS public.creator_promo_codes (
  id TEXT PRIMARY KEY,
  code VARCHAR(50) UNIQUE NOT NULL,
  creator_id TEXT NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  creator_email TEXT NOT NULL,
  creator_name TEXT,
  creator_tier VARCHAR(20) NOT NULL,
  discount_percent NUMERIC(5, 2) NOT NULL,
  reward_bdt_per_use NUMERIC(10, 2) NOT NULL,
  usage_count INTEGER NOT NULL DEFAULT 0,
  max_uses INTEGER NOT NULL DEFAULT 500,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  total_earned_bdt NUMERIC(12, 2) NOT NULL DEFAULT 0,
  referral_link TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ
);

-- ----------------------------------------------------------------------------
-- 8b. DATABASE-MANAGED CREATOR PROMO CODES
-- Every profile receives one unique six-character uppercase alphanumeric code.
-- `profiles.promo_code` and `profiles.promo_code_is_active` are the only
-- fields an administrator needs to edit in Supabase's Table Editor or SQL
-- Editor. The synchronization trigger keeps the redemption table current.
-- ----------------------------------------------------------------------------
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS promo_code VARCHAR(6),
  ADD COLUMN IF NOT EXISTS promo_code_is_active BOOLEAN NOT NULL DEFAULT TRUE;

CREATE OR REPLACE FUNCTION public.assign_profile_promo_code()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  alphabet CONSTANT TEXT := 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  candidate TEXT;
  collision_exists BOOLEAN;
  attempts INTEGER := 0;
BEGIN
  -- Serialize profile-code allocation so a concurrent registration cannot
  -- choose the same six-character value between the collision check and save.
  PERFORM pg_advisory_xact_lock(hashtext('public.profiles.promo_code'));

  IF NEW.promo_code IS NULL OR btrim(NEW.promo_code) = '' THEN
    LOOP
      attempts := attempts + 1;

      SELECT string_agg(
        substr(alphabet, floor(random() * length(alphabet))::INTEGER + 1, 1),
        ''
        ORDER BY position
      )
      INTO candidate
      FROM generate_series(1, 6) AS code_character(position);

      -- Check every database table that can currently redeem a promo value.
      SELECT EXISTS (
        SELECT 1
        FROM public.profiles AS profile
        WHERE profile.promo_code = candidate
          AND profile.id <> NEW.id

        UNION ALL

        SELECT 1
        FROM public.creator_promo_codes AS creator_code
        WHERE upper(creator_code.code) = candidate
          AND creator_code.creator_id <> NEW.id

        UNION ALL

        SELECT 1
        FROM public.coupons AS coupon
        WHERE upper(coupon.code) = candidate
      )
      INTO collision_exists;

      EXIT WHEN NOT collision_exists;

      IF attempts >= 1000 THEN
        RAISE EXCEPTION 'Unable to allocate a unique promo code after % attempts', attempts
          USING ERRCODE = 'unique_violation';
      END IF;
    END LOOP;
  ELSE
    candidate := upper(btrim(NEW.promo_code));

    IF candidate !~ '^[A-Z0-9]{6}$' THEN
      RAISE EXCEPTION 'Promo codes must contain exactly six uppercase letters or digits'
        USING ERRCODE = 'check_violation';
    END IF;

    SELECT EXISTS (
      SELECT 1
      FROM public.profiles AS profile
      WHERE profile.promo_code = candidate
        AND profile.id <> NEW.id

      UNION ALL

      SELECT 1
      FROM public.creator_promo_codes AS creator_code
      WHERE upper(creator_code.code) = candidate
        AND creator_code.creator_id <> NEW.id

      UNION ALL

      SELECT 1
      FROM public.coupons AS coupon
      WHERE upper(coupon.code) = candidate
    )
    INTO collision_exists;

    IF collision_exists THEN
      RAISE EXCEPTION 'Promo code % is already in use', candidate
        USING ERRCODE = 'unique_violation';
    END IF;
  END IF;

  NEW.promo_code := candidate;
  NEW.promo_code_is_active := COALESCE(NEW.promo_code_is_active, TRUE);
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_profile_promo_code()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- A profile is the source of truth. Preserve usage and reward figures in
  -- creator_promo_codes; only synchronize identity, code, and activation.
  UPDATE public.creator_promo_codes
  SET code = NEW.promo_code,
      is_active = NEW.promo_code_is_active,
      creator_email = NEW.email,
      creator_name = NULLIF(btrim(NEW.full_name), ''),
      creator_tier = COALESCE(NULLIF(btrim(NEW.subscription_tier), ''), 'free')
  WHERE creator_id = NEW.id;

  IF NOT FOUND THEN
    INSERT INTO public.creator_promo_codes (
      id,
      code,
      creator_id,
      creator_email,
      creator_name,
      creator_tier,
      discount_percent,
      reward_bdt_per_use,
      is_active,
      referral_link
    )
    VALUES (
      NEW.id,
      NEW.promo_code,
      NEW.id,
      NEW.email,
      NULLIF(btrim(NEW.full_name), ''),
      COALESCE(NULLIF(btrim(NEW.subscription_tier), ''), 'free'),
      15,
      8.33,
      NEW.promo_code_is_active,
      '/plans?ref=' || NEW.promo_code
    )
    ON CONFLICT (id) DO UPDATE
    SET code = EXCLUDED.code,
        is_active = EXCLUDED.is_active,
        creator_email = EXCLUDED.creator_email,
        creator_name = EXCLUDED.creator_name,
        creator_tier = EXCLUDED.creator_tier;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_assign_profile_promo_code ON public.profiles;
CREATE TRIGGER trg_assign_profile_promo_code
  BEFORE INSERT OR UPDATE OF promo_code, promo_code_is_active
  ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.assign_profile_promo_code();

DROP TRIGGER IF EXISTS trg_sync_profile_promo_code ON public.profiles;
CREATE TRIGGER trg_sync_profile_promo_code
  AFTER INSERT OR UPDATE OF promo_code, promo_code_is_active, email, full_name, subscription_tier
  ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_profile_promo_code();

-- Generate codes for all existing profiles and create/update their matching
-- redemption records. Valid existing six-character admin-assigned values are
-- preserved; absent or invalid values are replaced by generated ones.
UPDATE public.profiles
SET promo_code = CASE
      WHEN upper(btrim(promo_code)) ~ '^[A-Z0-9]{6}$' THEN promo_code
      ELSE NULL
    END,
    promo_code_is_active = COALESCE(promo_code_is_active, TRUE);

CREATE UNIQUE INDEX IF NOT EXISTS idx_profiles_promo_code_unique
  ON public.profiles (promo_code)
  WHERE promo_code IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'profiles_promo_code_format_check'
      AND conrelid = 'public.profiles'::regclass
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_promo_code_format_check
      CHECK (promo_code IS NULL OR promo_code ~ '^[A-Z0-9]{6}$');
  END IF;
END;
$$;

-- Admin examples (run directly in Supabase SQL Editor, no app deployment):
-- UPDATE public.profiles
-- SET promo_code = 'A8X9K2', promo_code_is_active = TRUE
-- WHERE email = 'creator@example.com';
--
-- UPDATE public.profiles
-- SET promo_code_is_active = FALSE
-- WHERE id = 'creator-profile-id';

CREATE TABLE IF NOT EXISTS public.withdrawal_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  user_email TEXT NOT NULL,
  user_name TEXT,
  amount_bdt NUMERIC(12, 2) NOT NULL CHECK (amount_bdt > 0),
  payment_method VARCHAR(20) NOT NULL CHECK (payment_method IN ('bkash', 'nagad', 'rocket', 'bank')),
  account_type VARCHAR(20),
  account_number TEXT NOT NULL,
  account_name TEXT,
  bank_name TEXT,
  branch_name TEXT,
  routing_number TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  notes TEXT,
  rejection_reason TEXT,
  trx_id TEXT,
  processed_by TEXT,
  approved_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ,
  approved_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_status_created ON public.withdrawal_requests(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_user_created ON public.withdrawal_requests(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_creator_promo_codes_creator ON public.creator_promo_codes(creator_id);

ALTER TABLE public.system_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.creator_promo_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.withdrawal_requests ENABLE ROW LEVEL SECURITY;
GRANT ALL ON TABLE public.system_settings, public.admin_settings, public.creator_promo_codes, public.withdrawal_requests TO service_role;
REVOKE ALL ON TABLE public.admin_settings, public.creator_promo_codes, public.withdrawal_requests FROM anon, authenticated;

-- Autonomous System Settings & Vault Security Policy
ALTER TABLE public.system_settings ENABLE ROW LEVEL SECURITY;

CREATE POLICY "system_settings_read_policy"
  ON public.system_settings
  FOR SELECT USING (true);

CREATE POLICY "system_settings_autonomous_manage_policy"
  ON public.system_settings
  FOR ALL USING (auth.role() = 'service_role' OR EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid()::text AND role = 'admin'));
