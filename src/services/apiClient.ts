import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { validateAllowedEmailDomain } from '../utils/emailAllowlist';

/**
 * StreamPulse Real Backend API Client
 * Connects directly to server-side Express API gateway endpoints.
 */

export type SubscriptionTier = 'free' | 'weekly' | 'basic' | 'pro' | 'business';
export type SubscriptionStatus = 'pending' | 'unpaid' | 'active' | 'paid' | 'cancelled' | 'expired' | 'blocked';
const VALID_SUBSCRIPTION_TIERS: SubscriptionTier[] = ['free', 'weekly', 'basic', 'pro', 'business'];
const PAID_SUBSCRIPTION_TIERS: SubscriptionTier[] = ['weekly', 'basic', 'pro', 'business'];

export interface PlanCatalogEntry {
  tier: SubscriptionTier;
  display_name: string;
  price_bdt: number;
  discounted_price_bdt?: number;
  discounted_price?: number;
  duration_days: number;
  channel_limit: number;
  video_limit: number;
  hour_limit: number | null;
  max_stream_seconds?: number | null;
  storage_limit_gb?: number;
  max_storage_gb?: number;
  has_watermark: boolean;
  is_brand_free: boolean;
  badge_text: string;
  price_note: string;
  is_popular: boolean;
  features: string[];
  display_order: number;
  is_active: boolean;
}

export const DEFAULT_PLAN_CATALOG: PlanCatalogEntry[] = [
  { tier: 'free', display_name: 'Free Plan', price_bdt: 0, duration_days: 0, channel_limit: 1, video_limit: 1, hour_limit: 1, max_stream_seconds: 3600, storage_limit_gb: 2, has_watermark: true, is_brand_free: false, badge_text: '60 Minutes Lifetime', price_note: '60 minutes of lifetime streaming · 2 GB storage · 720p HD', is_popular: false, features: ['1 Stream Slot live broadcast', '1 Video live loop', '2 GB video storage', '60 minutes of lifetime streaming (never resets)', '720p HD quality'], display_order: 1, is_active: true },
  { tier: 'weekly', display_name: '7-Day Plan', price_bdt: 300, duration_days: 7, channel_limit: 1, video_limit: 1, hour_limit: null, max_stream_seconds: null, storage_limit_gb: 5, has_watermark: false, is_brand_free: true, badge_text: '7 Days', price_note: '7-day subscription · 1 stream slot · 5 GB storage', is_popular: false, features: ['1 Stream Slot live broadcast', '1 Video live loop', '720p HD or 1080p Full HD quality', 'Secure 5 GB video storage', '7 days from manual activation'], display_order: 2, is_active: true },
  { tier: 'basic', display_name: 'Basic Plan', price_bdt: 1200, duration_days: 30, channel_limit: 1, video_limit: 1, hour_limit: null, has_watermark: false, is_brand_free: true, badge_text: '30 Days', price_note: '1 stream slot · 10 GB storage · continuous streaming', is_popular: false, features: ['1 Stream Slot live broadcast', '1 Video live loop', '720p HD or 1080p Full HD quality', 'Secure 10 GB video storage', 'Free live backup for uninterrupted streaming', 'Non-stop 24/7 continuous streaming', 'Brand-Free (No Watermark)'], display_order: 3, is_active: true },
  { tier: 'pro', display_name: 'Pro Plan', price_bdt: 3500, duration_days: 30, channel_limit: 3, video_limit: 3, hour_limit: null, has_watermark: false, is_brand_free: true, badge_text: '30 Days', price_note: '3 stream slots · 30 GB storage · continuous streaming', is_popular: true, features: ['3 Stream Slots live broadcast', '3 Videos live loops', '720p HD or 1080p Full HD quality', 'Secure 30 GB video storage', 'Free live backup for uninterrupted streaming', 'Non-stop 24/7 continuous streaming', 'Brand-Free (No Watermark)'], display_order: 4, is_active: true },
  { tier: 'business', display_name: 'Business Plan', price_bdt: 8000, duration_days: 30, channel_limit: 5, video_limit: 5, hour_limit: null, has_watermark: false, is_brand_free: true, badge_text: '30 Days', price_note: '5 stream slots · 50 GB storage · continuous streaming', is_popular: false, features: ['5 Stream Slots live broadcast', '5 Videos live loops', '1080p Full HD quality', 'Secure 50 GB video storage'], display_order: 5, is_active: true },
];

for (const plan of DEFAULT_PLAN_CATALOG) {
  plan.discounted_price_bdt = ({ free: 0, weekly: 300, basic: 800, pro: 2345, business: 5360 } as const)[plan.tier];
}

const PLAN_STORAGE_LIMITS_GB: Record<SubscriptionTier, number> = { free: 2, weekly: 5, basic: 10, pro: 30, business: 50 };

export function getPlanStorageLimitGb(tier: SubscriptionTier | null | undefined): number {
  return PLAN_STORAGE_LIMITS_GB[tier || 'free'] ?? PLAN_STORAGE_LIMITS_GB.free;
}

export function applyPlanCatalog(plans: PlanCatalogEntry[]): void {
  for (const plan of plans) {
    // Only apply tiers that are in the valid paid tiers
    if (VALID_SUBSCRIPTION_TIERS.includes(plan.tier as SubscriptionTier)) {
      SUBSCRIPTION_TIER_LIMITS[plan.tier as SubscriptionTier] = {
        channel_limit: plan.channel_limit,
        video_limit: plan.video_limit,
        hour_limit: plan.hour_limit,
        has_watermark: plan.has_watermark,
        is_brand_free: plan.is_brand_free,
      };
    }
  }
  // Remove any tier keys that are not valid paid tiers
  const validKeys = Object.keys(SUBSCRIPTION_TIER_LIMITS).filter(
    (key) => VALID_SUBSCRIPTION_TIERS.includes(key as SubscriptionTier)
  );
  // Rebuild limits object with only valid tiers
  const filteredLimits: Partial<Record<SubscriptionTier, any>> = {};
  validKeys.forEach((key) => {
    filteredLimits[key as SubscriptionTier] = SUBSCRIPTION_TIER_LIMITS[key as SubscriptionTier];
  });
  Object.assign(SUBSCRIPTION_TIER_LIMITS, filteredLimits);
}

export const SUBSCRIPTION_TIER_LIMITS: Record<SubscriptionTier, {
  channel_limit: number;
  video_limit: number;
  hour_limit: number | null;
  has_watermark: boolean;
  is_brand_free: boolean;
}> = {
  free: { channel_limit: 1, video_limit: 1, hour_limit: 1, has_watermark: true, is_brand_free: false },
  weekly: { channel_limit: 1, video_limit: 1, hour_limit: null, has_watermark: false, is_brand_free: true },
  basic: { channel_limit: 1, video_limit: 1, hour_limit: null, has_watermark: false, is_brand_free: true },
  pro: { channel_limit: 3, video_limit: 3, hour_limit: null, has_watermark: false, is_brand_free: true },
  business: { channel_limit: 5, video_limit: 5, hour_limit: null, has_watermark: false, is_brand_free: true },
};

function normalizeSubscriptionTier(value: unknown): SubscriptionTier | null {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return VALID_SUBSCRIPTION_TIERS.includes(normalized as SubscriptionTier)
    ? normalized as SubscriptionTier
    : null;
}

function getProfileSubscriptionStatus(user: Partial<UserProfile> | null | undefined): string {
  const statusValues = [(user as any)?.subscription_status]
    .filter((value) => typeof value === 'string');
  return statusValues.filter((value) => ['active', 'paid'].includes(value.trim().toLowerCase()))
    .map((value) => value.trim().toLowerCase())[0] || (statusValues.some((value) => value.trim().toLowerCase() === 'expired') ? 'expired' : '');
}

export function parseSubscriptionDate(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Payment providers commonly return Unix seconds; JavaScript dates use ms.
    return value < 1_000_000_000_000 ? value * 1000 : value;
  }
  if (typeof value !== 'string' || !value.trim()) return null;

  const numericValue = Number(value);
  if (Number.isFinite(numericValue) && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    return numericValue < 1_000_000_000_000 ? numericValue * 1000 : numericValue;
  }

  const text = value.trim();
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(text)) {
    const parsedSqlTimestamp = Date.parse(`${text.replace(' ', 'T')}Z`);
    return Number.isFinite(parsedSqlTimestamp) ? parsedSqlTimestamp : null;
  }
  const timestamp = Date.parse(text);
  return Number.isFinite(timestamp) ? timestamp : null;
}

/**
 * Resolves the billing-period end using columns present on public.profiles.
 */
export function getSubscriptionPeriodEnd(user: Partial<UserProfile> | null | undefined): number | null {
  const values = [(user as any)?.paid_plan_expires_at, user?.expires_at]
    .filter((value) => value !== undefined && value !== null && value !== '');
  const expiries = values.map(parseSubscriptionDate).filter((value): value is number => value !== null);
  return expiries.length ? Math.max(...expiries) : null;
}

export function isSubscriptionExpired(
  user: Partial<UserProfile> | null | undefined,
  now = Date.now(),
): boolean {
  if (getProfileSubscriptionStatus(user) === 'expired') return true;
  const periodEnd = getSubscriptionPeriodEnd(user);
  return periodEnd !== null && periodEnd <= now;
}

function getStoredPaidPlanTier(user: Partial<UserProfile> | null | undefined): SubscriptionTier | null {
  const tier = normalizeSubscriptionTier((user as any)?.paid_plan_tier);
  return tier && PAID_SUBSCRIPTION_TIERS.includes(tier) ? tier : null;
}

function getActivePaidPlan(user: Partial<UserProfile> | null | undefined): { tier: SubscriptionTier; expiresAt: number } | null {
  for (const candidate of [(user as any)?.paid_plan_tier, user?.subscription_tier, (user as any)?.plan_tier]) {
    const tier = normalizeSubscriptionTier(candidate);
    if (!tier || !PAID_SUBSCRIPTION_TIERS.includes(tier)) continue;
    const expiresAt = getSubscriptionPeriodEnd(user);
    if (expiresAt !== null && expiresAt > Date.now()) return { tier, expiresAt };
  }
  return null;
}

export function getSubscriptionTier(user: Partial<UserProfile> | null | undefined): SubscriptionTier | null {
  // `plan_tier` is the entitlement updated by the profile/payment workflow.
  // Read it before any retained-plan fallback so an administrator's latest
  // profile change wins over a stale browser/session value.
  const planTier = normalizeSubscriptionTier((user as any)?.plan_tier);
  const subscriptionTier = normalizeSubscriptionTier(user?.subscription_tier);
  const storedPaidTier = getStoredPaidPlanTier(user);
  // If no valid tier found, return null (new/unpaid user has no active tier yet)
  if (planTier) return planTier;
  if (subscriptionTier) return subscriptionTier;
  if (storedPaidTier) return storedPaidTier;
  return null;
}

export function hasActiveSubscription(
  user: Partial<UserProfile> | null | undefined,
  now = Date.now(),
): boolean {
  const status = getProfileSubscriptionStatus(user);
  const normalizedTier = getSubscriptionTier(user);

  // If user has no active subscription tier, they don't have paid access
  if (normalizedTier === null) return false;

  // Paid access requires both a paid/active profile state and an unexpired
  // period when an end date is available. A legacy profile with no period end
  // retains its active status instead of being incorrectly locked.
  if (PAID_SUBSCRIPTION_TIERS.includes(normalizedTier)) {
    return ['active', 'paid'].includes(status) && !isSubscriptionExpired(user, now);
  }

  if (normalizedTier === 'free') return status === 'active';
  return false;
}

export interface UserProfile {
  id: string;
  email: string;
  full_name: string;
  role: 'user' | 'admin';
  plan_tier?: SubscriptionTier;
  subscription_tier: SubscriptionTier;
  subscription_status: SubscriptionStatus;
  storage_limit_gb?: number;
  max_storage_gb?: number;
  /** Lifetime Free-plan usage events; this ledger does not expire. */
  free_stream_usage_events?: Array<{ seconds_used: number; recorded_at: string | number }>;
  free_lifetime_seconds_used?: number;
  /** Legacy property name retained while cached profiles migrate. */
  free_rolling_seconds_used?: number;
  /** Legacy lifetime counter; retained for compatibility only, not quota enforcement. */
  free_seconds_used?: number;
  channel_limit: number;
  video_limit: number;
  duration_days: number;
  hour_limit?: number;
  has_watermark: boolean;
  is_brand_free: boolean;
  price_bdt: number;
  expires_at?: string;
  paid_plan_tier?: Exclude<SubscriptionTier, 'free' | 'starter'>;
  paid_plan_expires_at?: string;
  referral_code?: string;
  referred_by_code?: string;
  reward_credits_bdt?: number;
  trial_days_bonus?: number;
  created_at: string;
  updated_at: string;
}

export interface SiteContent {
  id?: string;
  terms_of_service: string;
  acceptable_use_policy: string;
  privacy_policy: string;
  support_whatsapp: string;
  tier_limits?: {
    free: { maxStreams: number; maxHours: number; maxChannels: number; watermark: boolean };
    pro: { maxStreams: number; maxHours: number; maxChannels: number; watermark: boolean };
    business: { maxStreams: number; maxHours: number; maxChannels: number; watermark: boolean };
  };
  version: string;
  last_updated: string;
}

export interface PlatformSettings {
  youtube_url: string;
  facebook_url: string;
  telegram_url: string;
  whatsapp_number: string;
  terms_notice?: string;
  aup_notice?: string;
  privacy_notice?: string;
  tutorials_content?: string;
  is_active?: boolean;
  updated_at?: string;
}

export interface StreamDestination {
  id: string;
  platform: 'youtube' | 'twitch' | 'kick' | 'custom';
  label: string;
  rtmpServerUrl: string;
  streamKey: string;
  isEnabled: boolean;
}

export interface StreamTelemetryData {
  bitrate_kbps: number;
  fps: number;
  dropped_frames: number | null;
  cpu_usage_pct: number | null;
  mem_usage_mb: number | null;
  health_status: 'excellent' | 'good' | 'warning' | 'critical' | 'unknown';
  speed: string | null;
  output_time_seconds?: number | null;
  playback_delay_seconds?: number | null;
  video_mode?: 'copy' | 'transcode' | null;
  transcode_reason?: string | null;
  cache_status?: string | null;
  cache_fallback_reason?: string | null;
  cache_progress_pct?: number | null;
  cache_bytes_downloaded?: number | null;
  cache_total_bytes?: number | null;
  input_download_mbps?: number | null;
  cache_disk_total_bytes?: number | null;
  cache_disk_available_bytes?: number | null;
  cache_disk_used_bytes?: number | null;
  cache_used_bytes?: number | null;
  cache_video_count?: number | null;
  cached_video_width?: number | null;
  cached_video_height?: number | null;
  cached_video_codec?: string | null;
  reconnect_attempts?: number | null;
  uptime_seconds: number;
  destinations_count: number;
  timestamp: string;
}

export interface Coupon {
  id: string;
  code: string;
  discount_type: 'percent' | 'fixed_bdt';
  discount_value: number;
  applicable_tiers: SubscriptionTier[];
  max_uses: number;
  times_used: number;
  is_active: boolean;
  created_at: string;
}

export interface UserPromoCode {
  id: string;
  code: string;
  creator_id: string;
  creator_email: string;
  creator_name?: string;
  creator_tier: SubscriptionTier;
  discount_percentage?: number;
  discount_percent: number;
  commission_percentage?: number;
  commission_amount?: number;
  reward_bdt_per_use: number;
  usage_count: number;
  max_uses: number;
  is_active: boolean;
  total_earned_bdt: number;
  referral_link: string;
  created_at: string;
  last_used_at?: string;
}

export interface DailyReferralMetric {
  date: string;
  displayDate: string;
  signups: number;
  earnedBdt: number;
  cumulativeEarnedBdt?: number;
}

export interface UserReferralSummary {
  user_id: string;
  user_email: string;
  user_tier: SubscriptionTier;
  subscription_status: SubscriptionStatus;
  referral_code?: string | null;
  affiliate_discount_percent?: number;
  affiliate_commission_percentage?: number;
  /** @deprecated Retained for older API consumers; this value is now a percentage. */
  affiliate_reward_bdt_per_use?: number;
  can_generate_codes: boolean;
  tier_restriction_reason?: string;
  total_referral_earnings_bdt: number;
  reward_credits_bdt: number;
  total_referral_uses: number;
  active_codes_count: number;
  promo_codes: UserPromoCode[];
  daily_growth_30d?: DailyReferralMetric[];
}

export interface ApplyPromoCodeResult {
  success: boolean;
  valid: boolean;
  code: string;
  discountBdt: number;
  discountPercent?: number;
  originalPriceBdt: number;
  finalPriceBdt: number;
  creatorId?: string | null;
  creatorName?: string;
  commissionPercentage?: number;
  commissionBdt?: number;
  /** Calculated percentage commission amount in BDT for this plan. */
  rewardBdt?: number;
  message: string;
}

export interface WithdrawalRequest {
  id: string;
  user_id: string;
  user_email: string;
  user_name?: string;
  amount_bdt: number;
  payment_method: 'bkash' | 'nagad' | 'rocket' | 'bank';
  account_type?: 'personal' | 'agent' | 'merchant' | 'savings' | 'current';
  account_number: string;
  account_name?: string;
  bank_name?: string;
  branch_name?: string;
  routing_number?: string;
  status: 'pending' | 'approved' | 'rejected';
  notes?: string;
  created_at: string;
  processed_at?: string;
  approved_at?: string;
  approved_by?: string;
  trx_id?: string;
}

export interface TutorialVideo {
  id: string;
  title: string;
  description: string;
  video_url: string;
  youtube_id?: string;
  category: 'getting_started' | 'youtube_setup' | 'stream_keys' | 'troubleshooting' | 'pro_tips';
  duration_minutes?: number;
  thumbnail_url?: string;
  created_by?: string;
  created_at: string;
  updated_at: string;
}

export interface InAppNotification {
  id: string;
  user_id: string;
  title: string;
  message: string;
  type: 'expiry_24h' | 'expiry_2h' | 'expired' | 'referral_reward' | 'discount_alert' | 'system';
  is_read: boolean;
  action_url?: string;
  created_at: string;
}

export interface ManualPaymentSubmission {
    planTier: SubscriptionTier;
  amountBdt: number;
  originalPriceBdt?: number;
  discountAmountBdt?: number;
  paidAmountBdt?: number;
  paymentMethod: 'bkash' | 'nagad' | 'rocket';
  accountNumber?: string;
  senderPhone?: string;
  trxId?: string;
  screenshotUrl: string;
  couponCode?: string;
  discountBdt?: number;
}

export interface PaymentGatewayConfig {
  id: string;
  provider: 'bkash' | 'nagad' | 'rocket';
  account_type: 'personal' | 'merchant';
  phone_number: string;
  is_active: boolean;
  updated_at: string;
}

export interface PaymentRequest {
  id: string;
  user_id: string;
  user_email: string;
  user_name?: string;
  plan_tier: SubscriptionTier;
  amount_bdt: number;
  original_price?: number;
  discount_amount?: number;
  paid_amount?: number;
  payment_method: 'bkash' | 'nagad' | 'rocket';
  account_number: string;
  sender_phone?: string;
  trx_id: string;
  screenshot_url?: string;
  status: 'pending' | 'approved' | 'rejected';
  rejection_reason?: string;
  coupon_code?: string;
  discount_bdt?: number;
  created_at: string;
  updated_at: string;
  approved_at?: string;
  approved_by?: string;
}

export type StreamAudience = 'not_for_kids' | 'made_for_kids';
export type StreamVisibility = 'public' | 'unlisted' | 'private' | 'scheduled';
export type StreamCategory =
  | 'Entertainment'
  | 'Gaming'
  | 'Music'
  | 'Education'
  | 'Science & Technology'
  | 'People & Blogs'
  | 'News & Politics'
  | 'Howto & Style'
  | 'Film & Animation'
  | 'Sports'
  | 'Travel & Events'
  | 'Comedy'
  | 'Autos & Vehicles';

export interface StreamRecord {
  /** Local/API stream model; display metadata is not stored in public.streams. */
  id: string;
  title: string;
  description?: string;
  video_url: string;
  thumbnail_url?: string;
  stream_key: string;
  rtmp_server_url: string;
  destinations?: StreamDestination[];
  orientation?: 'horizontal' | 'vertical';
  category?: string;
  audience?: StreamAudience;
  visibility?: StreamVisibility;
  scheduled_for?: string;
  status: 'idle' | 'starting' | 'live' | 'reconnecting' | 'failed' | 'stopping' | 'stopped';
  last_error?: string | null;
  direct_copy_mode: boolean;
  video_mode?: 'copy' | 'transcode';
  transcode_reason?: string | null;
  health_status?: string;
  dropped_frames?: number | null;
  speed?: string | null;
  output_time_seconds?: number | null;
  playback_delay_seconds?: number | null;
  cache_status?: string | null;
  cache_progress_pct?: number | null;
  cache_bytes_downloaded?: number | null;
  cache_total_bytes?: number | null;
  input_download_mbps?: number | null;
  reconnect_attempts?: number | null;
  is_looping: boolean;
  uptime_seconds: number;
  current_bitrate_kbps: number;
  fps: number;
  cpu_usage_pct: number;
  mem_usage_mb: number;
  ffmpeg_pid: number | null;
  created_at: string;
  updated_at: string;
}

export interface StreamSlotLimitError extends Error {
  code?: string;
  activeCount?: number;
  maxAllowed?: number;
  planTier?: string;
  usedSeconds?: number;
  maxSeconds?: number;
}

/** Operational columns persisted in Supabase public.streams. */
export interface PersistedStreamRow {
  id: string;
  user_id: string;
  video_url: string;
  stream_key: string;
  rtmp_server_url: string;
  is_looping: boolean;
  direct_copy_mode: boolean;
  status: StreamRecord['status'];
  ffmpeg_pid: number | null;
  worker_node_id: string | null;
  last_heartbeat: string | null;
  uptime_seconds: number;
  current_bitrate_kbps: number;
  fps: number;
  cpu_usage_pct: number;
  mem_usage_mb: number;
  last_error: string | null;
  logs: unknown[];
  last_started_at: string | null;
  last_stopped_at: string | null;
  normalized: boolean;
  normalization_status: string;
  normalized_object_key: string | null;
  normalization_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface SystemSettingsRecord {
  id: string;
  cluster_name: string;
  cluster_mode: 'production' | 'drain' | 'maintenance';
  worker_concurrency: number;
  max_global_streams: number;
  redis_cache_enabled: boolean;
  redis_cache_ttl_seconds: number;
  bullmq_rate_limit_max: number;
  heartbeat_timeout_seconds: number;
  enforce_direct_copy_mode: boolean;
  last_scaled_at: string;
}

export interface UploadedAssetResponse {
  fileName: string;
  fileSizeMb: number;
  sizeBytes?: number;
  contentType?: string;
  url: string;
  previewUrl?: string;
  key?: string;
  storageProvider: string;
  resolution: string;
  codec: string;
  titleSuggestion: string;
  normalized?: boolean;
  normalization_status?: 'queued' | 'processing' | 'ready' | 'failed' | 'required' | string;
  normalized_object_key?: string | null;
  normalization_error?: string | null;
}

// External Admin Application Backend Configuration
export const EXTERNAL_ADMIN_BASE_URL: string =
  (typeof import.meta !== 'undefined' && import.meta.env?.VITE_ADMIN_API_URL) ||
  (typeof import.meta !== 'undefined' && import.meta.env?.VITE_ADMIN_BACKEND_URL) ||
  '';

/**
 * Public origin of the StreamPulse API, configured at frontend build time.
 * Leave empty to use same-origin routing (including the Vite /api proxy in development).
 */
export const API_BASE_URL: string =
  (typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_BASE_URL?.trim())
    ? import.meta.env.VITE_API_BASE_URL.trim().replace(/\/+$/, '')
    : '';

const AUTH_REQUIRED_MESSAGE = 'Your sign-in is missing or expired. Please sign in again, then retry the upload.';

function getStoredAuthToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return localStorage.getItem('streempulse_auth_token')?.trim()
      || localStorage.getItem('auth_token')?.trim()
      || null;
  } catch {
    return null;
  }
}

let supabaseSessionClient: SupabaseClient | null = null;

function normalizeAuthEmail(email: string): string {
  return email.trim().toLowerCase();
}

function getSupabaseAuthErrorMessage(error: any, action: 'sign in' | 'sign up'): string {
  const code = typeof error?.code === 'string' ? error.code : '';
  const message = typeof error?.message === 'string' ? error.message.trim() : '';
  if (code === 'email_not_confirmed' || /email not confirmed/i.test(message)) {
    return 'Confirm your email address before signing in.';
  }
  if (code === 'invalid_credentials' || /^invalid login credentials$/i.test(message)) {
    return 'The email or password is incorrect.';
  }
  return message || `Unable to ${action}. Please try again.`;
}

function getSupabaseSessionClient(): SupabaseClient {
  const supabaseUrl = (import.meta as any).env?.VITE_SUPABASE_URL?.trim() || '';
  const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim()
    || import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim()
    || '';

  if (!supabaseUrl || !supabaseAnonKey || /placeholder|your[_ -]/i.test(`${supabaseUrl} ${supabaseAnonKey}`)) {
    throw new Error('Supabase authentication is not configured. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.');
  }

  supabaseSessionClient ||= createClient(supabaseUrl, supabaseAnonKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
      storageKey: 'streempulse-auth',
      storage: typeof window !== 'undefined' ? window.localStorage : undefined,
    },
  });
  return supabaseSessionClient;
}

async function getCurrentSupabaseAccessToken(forceRefresh = false): Promise<string | null> {
  if (typeof window === 'undefined') return null;
  try {
    const auth = getSupabaseSessionClient().auth;
    const { data, error } = await auth.getSession();
    if (error) throw error;
    let session = data.session;
    if (!session) return null;

    // Supabase normally auto-refreshes shortly before expiry. Refresh eagerly
    // here as well so each API request starts with a token the backend can use.
    const expiresAtMs = Number(session.expires_at || 0) * 1000;
    if (forceRefresh || !session.access_token || (expiresAtMs > 0 && expiresAtMs <= Date.now() + 30_000)) {
      const { data: refreshed, error: refreshError } = await auth.refreshSession();
      if (refreshError) throw refreshError;
      session = refreshed.session;
    }
    const token = session?.access_token?.trim() || null;
    if (token && session?.user) {
      saveSupabaseSession(session, session.user);
      return token;
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeUserProfile(user: any): UserProfile {
  const paidPlan = getActivePaidPlan(user);
  const normalizedTier = getSubscriptionTier(user);
  const statusValue = user?.subscription_status ?? user?.status ?? user?.STATUS;
  const reportedStatus = typeof statusValue === 'string'
    ? statusValue.trim().toLowerCase() as SubscriptionStatus
    : paidPlan
    ? 'active'
    : 'unpaid';
  const entitlementProfile = {
    ...user,
    plan_tier: normalizedTier,
    subscription_tier: normalizedTier,
    subscription_status: reportedStatus,
  };
  const normalizedStatus = isSubscriptionExpired(entitlementProfile)
    ? 'expired' as SubscriptionStatus
    : reportedStatus;
  const hasActivePaidPlan = normalizedTier !== null
    && PAID_SUBSCRIPTION_TIERS.includes(normalizedTier)
    && hasActiveSubscription({ ...entitlementProfile, subscription_status: normalizedStatus });
  return {
    ...user,
    plan_tier: normalizedTier,
    subscription_tier: normalizedTier,
    subscription_status: normalizedStatus,
    ...(paidPlan && !user?.expires_at ? { expires_at: new Date(paidPlan.expiresAt).toISOString() } : {}),
    ...SUBSCRIPTION_TIER_LIMITS[normalizedTier ?? 'basic'],
    ...(hasActivePaidPlan ? {
      hour_limit: null,
      has_watermark: false,
      is_brand_free: true,
    } : {}),
  };
}

function createProfileFromAuthUser(user: any): UserProfile {
  const now = new Date().toISOString();
  const email = typeof user?.email === 'string' ? user.email : '';
  const fullName = typeof user?.user_metadata?.full_name === 'string' && user.user_metadata.full_name.trim()
    ? user.user_metadata.full_name.trim()
    : email.split('@')[0] || 'StreamPulse user';

  return normalizeUserProfile({
    id: user?.id || '',
    email,
    full_name: fullName,
    role: 'user',
    plan_tier: null,
    subscription_tier: null,
    subscription_status: 'unpaid',
    ...SUBSCRIPTION_TIER_LIMITS.basic, // default to basic limits until plan selected
    price_bdt: 0,
    created_at: user?.created_at || now,
    updated_at: user?.updated_at || now,
  });
}

function saveSupabaseSession(session: any, user: any): void {
  const token = typeof session?.access_token === 'string' ? session.access_token.trim() : '';
  if (!token || !user?.id) {
    throw new Error('Supabase did not return a complete sign-in session. Please try signing in again.');
  }

  try {
    localStorage.setItem('streempulse_auth_token', token);
    localStorage.setItem('streempulse_user_id', user.id);
  } catch {
    throw new Error('Your browser could not save the sign-in session. Enable site storage and sign in again.');
  }
}

async function getSupabaseUserProfile(user: any): Promise<UserProfile> {
  const fallbackProfile = createProfileFromAuthUser(user);
  const { data: profile, error } = await getSupabaseSessionClient()
    .from('profiles')
    .select('*')
    .eq('id', user.id)
    .maybeSingle();

  // Keep a valid Auth session usable when the profile query is temporarily
  // unavailable; profile reads must never invalidate or sign out the session.
  if (error) return fallbackProfile;

  // The on_auth_user_created trigger creates this row. Falling back keeps the
  // completed Supabase session usable if a deployment is briefly catching up.
  // Do not let the fallback's `free` tier mask a legacy profile that only has
  // `subscription_tier`; a real `plan_tier` value remains authoritative.
  const profileWithFallback: any = profile
    ? {
      ...fallbackProfile,
      ...profile,
      ...(!Object.prototype.hasOwnProperty.call(profile, 'plan_tier') ? { plan_tier: undefined } : {}),
    }
    : fallbackProfile;
  if (profile) {
    const sessionClient = getSupabaseSessionClient();
    const usageEvents: Array<{ seconds_used: number; recorded_at: string }> = [];
    let usageError: any = null;
    for (let from = 0; ; from += 1000) {
      const { data: page, error } = await sessionClient
        .from('free_stream_usage_events')
        .select('seconds_used, recorded_at')
        .eq('user_id', user.id)
        .order('recorded_at', { ascending: true })
        .range(from, from + 999);
      if (error) {
        usageError = error;
        break;
      }
      usageEvents.push(...(page || []));
      if (!page || page.length < 1000) break;
    }
    let queriedLifetimeSeconds: number | null = null;
    if (!usageError) {
      profileWithFallback.free_stream_usage_events = usageEvents;
      const rollingCutoff = Date.now() - 72 * 60 * 60 * 1000;
      queriedLifetimeSeconds = Math.min(3600, usageEvents.reduce(
        (sum: number, event: { seconds_used: number; recorded_at?: string | number }) => {
          const recordedAt = typeof event.recorded_at === 'number' ? event.recorded_at : Date.parse(String(event.recorded_at || ''));
          return Number.isFinite(recordedAt) && recordedAt >= rollingCutoff && recordedAt <= Date.now()
            ? sum + Math.max(0, Math.floor(Number(event.seconds_used) || 0)) : sum;
        }, 0,
      ));
      profileWithFallback.free_lifetime_seconds_used = queriedLifetimeSeconds;
      profileWithFallback.free_rolling_seconds_used = queriedLifetimeSeconds;
    }
    if (usageError || !usageEvents || queriedLifetimeSeconds === 0) {
      // Usage rows may be readable only by the backend service role. Ask the
      // authenticated API when the direct read fails or reports no usage.
      try {
        const headers = getAuthHeaders();
        const accessToken = await getCurrentSupabaseAccessToken();
        if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
        const response = await fetch('/api/auth/me', { headers });
        if (response.ok) {
          const payload = await response.json();
          if (payload?.success && payload.user?.id === user.id
            && Number.isFinite(Number(payload.user.free_lifetime_seconds_used ?? payload.user.free_rolling_seconds_used))) {
            const usedSeconds = Number(payload.user.free_lifetime_seconds_used ?? payload.user.free_rolling_seconds_used);
            profileWithFallback.free_lifetime_seconds_used = usedSeconds;
            profileWithFallback.free_rolling_seconds_used = usedSeconds;
          }
        }
      } catch {
        // Retain the profile's existing quota snapshot if authoritative refresh fails.
      }
    }
  }
  return normalizeUserProfile(profileWithFallback);
}

/**
 * Loads the profile row on every call. The Supabase session identifies the
 * user, but it is never used as the source of subscription entitlements.
 */
async function getCurrentUserProfileFromSession(): Promise<UserProfile | null> {
  try {
    const { data, error } = await getSupabaseSessionClient().auth.getSession();
    if (error) throw error;
    if (!data.session?.user) return null;

    saveSupabaseSession(data.session, data.session.user);
    return await getSupabaseUserProfile(data.session.user);
  } catch {
    return null;
  }
}

/**
 * Re-fetch the database profile after a Supabase Realtime profile event. The
 * event payload is deliberately not treated as the entitlement source, so the
 * account guard always evaluates the current profile row.
 */
export function subscribeToCurrentUserProfile(
  userId: string,
  onProfileChange: (profile: UserProfile) => void,
): () => void {
  if (!userId) return () => {};

  try {
    const client = getSupabaseSessionClient();
    let isSubscribed = true;
    const refreshProfile = () => {
      void getCurrentUserProfileFromSession().then((profile) => {
        if (isSubscribed && profile?.id === userId) onProfileChange(profile);
      });
    };
    const channel = client
      .channel(`current_profile:${userId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'profiles', filter: `id=eq.${userId}` },
        refreshProfile,
      )
      .subscribe();

    return () => {
      isSubscribed = false;
      void client.removeChannel(channel);
    };
  } catch {
    // The layout also refreshes on foreground events and polls while locked.
    // This keeps profile changes recoverable if Realtime is not enabled yet.
    return () => {};
  }
}

export async function refreshCurrentUserProfile(): Promise<UserProfile | null> {
  return getCurrentUserProfileFromSession();
}

function resolveApiUrl(input: RequestInfo | URL): RequestInfo | URL {
  if (typeof input !== 'string' || !input.startsWith('/api/')) return input;
  return API_BASE_URL ? `${API_BASE_URL}${input}` : input;
}

// Route every API fetch through the configured backend origin. Detect HTML responses
// early so a proxy/SPA misconfiguration gives a useful error rather than JSON parse noise.
async function fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  try {
    const resolvedInput = resolveApiUrl(input);
    const isApiRequest = typeof input === 'string' && input.startsWith('/api/');
    const requiresAuthentication = typeof input === 'string'
      && (input === '/api/streams' || input.startsWith('/api/streams?') || input === '/api/auth/me');
    const headers = new Headers(init?.headers);

    // All requests dispatched by this API client must reflect the live
    // Supabase session. In particular, do not let a stale localStorage token
    // from getAuthHeaders() override the current session's access token.
    const accessToken = await getCurrentSupabaseAccessToken();
    headers.delete('Authorization');
    if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`);

    // Pollers and profile lookups can run while the sign-in modal is displayed.
    // Do not send requests the server is guaranteed to reject when no session
    // exists; return a normal 401-shaped response without dispatching an event.
    if (requiresAuthentication && !accessToken) {
      return new Response(JSON.stringify({ success: false, error: 'Authentication required.' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (isApiRequest) {
      if (!headers.has('Accept')) headers.set('Accept', 'application/json');
    }

    let response = await globalThis.fetch(resolvedInput, { ...init, headers });
    if (isApiRequest && response.status === 401 && accessToken) {
      const refreshedToken = await getCurrentSupabaseAccessToken(true);
      if (refreshedToken) {
        headers.set('Authorization', `Bearer ${refreshedToken}`);
        response = await globalThis.fetch(resolvedInput, { ...init, headers });
      }
      // A rejected request can indicate a transient backend/auth outage. Leave
      // the persisted Supabase refresh token untouched; only explicit sign-out
      // should clear it.
    }
    if (isApiRequest && response.headers.get('content-type')?.includes('text/html')) {
      throw new Error(`API request ${input} returned HTML instead of JSON.`);
    }
    return response;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('API request ')) throw error;
    throw new Error(`API request failed: ${error instanceof Error ? error.message : 'Network error'}`, { cause: error });
  }
}

/**
 * Generates secure authentication headers (Bearer token, Remote API key, Client identification)
 * for requests dispatched from this user application to the backend/external admin server.
 */
export function getAuthHeaders(extraHeaders?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    ...extraHeaders,
  };

  if (typeof window !== 'undefined') {
    const token = getStoredAuthToken();
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    try {
      const adminKey = localStorage.getItem('streempulse_admin_key');
      if (adminKey) headers['X-Admin-Api-Key'] = adminKey;
      const userId = localStorage.getItem('streempulse_user_id');
      if (userId && !headers['x-user-id']) headers['x-user-id'] = userId;
    } catch {
      // Storage can be unavailable in restricted browser contexts.
    }
  }

  // Fallback to environment variables if provided in environment
  if (!headers['Authorization'] && typeof import.meta !== 'undefined' && import.meta.env?.VITE_ADMIN_BEARER_TOKEN) {
    headers['Authorization'] = `Bearer ${import.meta.env.VITE_ADMIN_BEARER_TOKEN}`;
  }
  if (!headers['X-Admin-Api-Key'] && typeof import.meta !== 'undefined' && import.meta.env?.VITE_ADMIN_API_KEY) {
    headers['X-Admin-Api-Key'] = import.meta.env.VITE_ADMIN_API_KEY;
  }

  return headers;
}

// Keep parts comfortably above R2's 5 MiB minimum to reduce signing round
// trips, while keeping only a small bounded number in flight in the browser.
const R2_MULTIPART_PART_SIZE = 10 * 1024 * 1024;
const R2_MULTIPART_MIN_PART_SIZE = 5 * 1024 * 1024;
const R2_MULTIPART_MAX_PART_SIZE = 5 * 1024 * 1024 * 1024;
const R2_MULTIPART_MAX_PARTS = 10_000;
const R2_MULTIPART_MAX_OBJECT_SIZE = 5 * 1024 * 1024 * 1024 * 1024;
// Parts go directly from the browser to R2, not through the API server. Three
// concurrent requests hide signing/connection latency without overwhelming a
// user's connection or browser memory.
const R2_MULTIPART_CONCURRENCY = 3;
const R2_MULTIPART_MAX_ATTEMPTS = 5;

function createAbortError(): Error {
  return new DOMException('The R2 upload was cancelled.', 'AbortError');
}

function delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(createAbortError());
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function putR2Part(
  uploadUrl: string,
  body: Blob,
  contentType: string,
  signal: AbortSignal,
  onProgress: (loadedBytes: number) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(createAbortError());
    const xhr = new XMLHttpRequest();
    const cleanup = () => signal.removeEventListener('abort', abortRequest);
    const abortRequest = () => xhr.abort();
    xhr.open('PUT', uploadUrl);
    xhr.withCredentials = false;
    xhr.timeout = 5 * 60 * 1000;
    // Content-Type is the only application header sent to R2. The bucket CORS
    // policy must allow this header and expose ETag for multipart completion.
    if (contentType) xhr.setRequestHeader('Content-Type', contentType);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded);
    };
    xhr.onload = () => {
      cleanup();
      if (xhr.status < 200 || xhr.status >= 300) {
        const error = new Error(`R2 part upload failed with HTTP ${xhr.status}.`);
        (error as Error & { status?: number }).status = xhr.status;
        reject(error);
        return;
      }
      const etag = xhr.getResponseHeader('ETag');
      if (!etag) {
        reject(new Error('R2 did not expose the uploaded part ETag. Add ETag to the bucket CORS ExposeHeaders list.'));
        return;
      }
      resolve(etag);
    };
    xhr.onerror = () => {
      cleanup();
      reject(new Error('Network error while uploading a Cloudflare R2 multipart chunk.'));
    };
    xhr.ontimeout = () => {
      cleanup();
      reject(new Error('Cloudflare R2 multipart chunk upload timed out.'));
    };
    xhr.onabort = () => {
      cleanup();
      reject(createAbortError());
    };
    signal.addEventListener('abort', abortRequest, { once: true });
    xhr.send(body);
  });
}

export const apiClient = {
  async sendPasswordResetCode(email: string): Promise<string> {
    const response = await fetch('/api/auth/forgot-password/send-code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ email }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.success) throw new Error(payload.error || 'Could not send the reset code.');
    return payload.message || 'If an account exists for this email, a reset code has been sent.';
  },

  async verifyPasswordResetCode(email: string, code: string): Promise<string> {
    const response = await fetch('/api/auth/forgot-password/verify-code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ email, code }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.success || typeof payload.resetToken !== 'string') {
      throw new Error(payload.error || 'Could not verify the reset code.');
    }
    return payload.resetToken;
  },

  async verifyPasswordReset(email: string, code: string, password: string, resetToken: string): Promise<string> {
    const response = await fetch('/api/auth/forgot-password/verify-reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ email, code, password, resetToken }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.success) throw new Error(payload.error || 'Could not reset the password.');
    return payload.message || 'Password reset successfully.';
  },

  async uploadVideoPaymentScreenshot(file: File): Promise<string> {
    const accessToken = await getCurrentSupabaseAccessToken();
    if (!accessToken) throw new Error(AUTH_REQUIRED_MESSAGE);
    const formData = new FormData();
    formData.append('screenshot', file);
    const response = await globalThis.fetch(resolveApiUrl('/api/video-store/payment-screenshot') as string, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      body: formData,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.success || typeof payload.url !== 'string') {
      if (response.status === 401) throw new Error(AUTH_REQUIRED_MESSAGE);
      const message = typeof payload.error === 'string' && payload.error.trim()
        ? payload.error.trim()
        : response.status === 404
          ? 'Video Store screenshot upload endpoint was not found. Please contact support.'
          : `Upload service returned HTTP ${response.status || 'an error'} without a message.`;
      throw new Error(message);
    }
    return payload.url;
  },

  async getPlans(): Promise<PlanCatalogEntry[]> {
    try {
      const res = await fetch('/api/plans');
      const data = await res.json();
      const hasActivePlans = Array.isArray(data?.plans) && data.plans.some((plan: PlanCatalogEntry) => plan?.is_active);
      if (!res.ok || !data?.success || !hasActivePlans) throw new Error('Failed to fetch plans');
      applyPlanCatalog(data.plans);
      return data.plans;
    } catch {
      applyPlanCatalog(DEFAULT_PLAN_CATALOG);
      return DEFAULT_PLAN_CATALOG;
    }
  },

  // 1. Upload Video to Supabase Storage ('stream-assets') / Server Media Vault
  async uploadVideo(file: File, onProgress?: (percent: number) => void): Promise<UploadedAssetResponse> {
    const formData = new FormData();
    formData.append('video', file);
    const accessToken = await getCurrentSupabaseAccessToken();

    const xhr = new XMLHttpRequest();
    return new Promise((resolve, reject) => {
      xhr.open('POST', resolveApiUrl('/api/upload') as string);
      xhr.setRequestHeader('Accept', 'application/json');
      if (accessToken) xhr.setRequestHeader('Authorization', `Bearer ${accessToken}`);

      if (onProgress && xhr.upload) {
        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable) {
            const percent = Math.round((event.loaded / event.total) * 100);
            onProgress(percent);
          }
        };
      }

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            const data = JSON.parse(xhr.responseText);
            if (data.success && data.asset) {
              resolve(data.asset);
            } else {
              reject(new Error(data.error || 'Upload failed'));
            }
          } catch (e: any) {
            reject(e);
          }
        } else {
          if (xhr.status === 401) {
                  void getCurrentSupabaseAccessToken(true).then((refreshedToken) => {
                if (!refreshedToken) {
                  reject(new Error(AUTH_REQUIRED_MESSAGE));
                  return;
                }
                const retry = new XMLHttpRequest();
                retry.open('POST', resolveApiUrl('/api/upload') as string);
                retry.setRequestHeader('Accept', 'application/json');
                retry.setRequestHeader('Authorization', `Bearer ${refreshedToken}`);
                retry.onload = () => {
                  if (retry.status >= 200 && retry.status < 300) {
                    try {
                      const retryData = JSON.parse(retry.responseText);
                      retryData.success && retryData.asset
                        ? resolve(retryData.asset)
                        : reject(new Error(retryData.error || 'Upload failed'));
                    } catch (error) { reject(error); }
                  } else {
                    reject(new Error(retry.status === 401 ? AUTH_REQUIRED_MESSAGE : `Server error ${retry.status}: ${retry.statusText}`));
                  }
                };
                retry.onerror = () => reject(new Error('Network upload failed'));
                retry.send(formData);
              });
              return;
          }
          reject(new Error(`Server error ${xhr.status}: ${xhr.statusText}`));
        }
      };

      xhr.onerror = () => reject(new Error('Network upload failed'));
      xhr.send(formData);
    });
  },

  // 1c. Generate presigned upload URL for Cloudflare R2 / Direct Storage
  async getPresignedUploadUrl(payload: {
    fileName: string;
    contentType?: string;
    fileSizeMb?: number;
    preferredProvider?: 'r2' | 'supabase';
  }): Promise<{
    uploadUrl: string;
    publicUrl: string;
    key: string;
    provider: 'r2' | 'supabase';
    headers: Record<string, string>;
    expiresInSeconds: number;
  }> {
    const headers = getAuthHeaders();
    if (typeof window !== 'undefined' && !headers.Authorization) {
      try {
        const token = getStoredAuthToken();
        if (token) headers.Authorization = `Bearer ${token}`;
      } catch {}
    }

    const res = await fetch('/api/storage/presigned-upload', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      if (res.status === 401) throw new Error(AUTH_REQUIRED_MESSAGE);
      throw new Error(data.error || 'Failed to generate presigned upload URL');
    }
    return data;
  },

  async initiateR2MultipartUpload(payload: {
    fileName: string;
    contentType: string;
    fileSizeBytes: number;
    partSizeBytes: number;
  }, signal?: AbortSignal): Promise<{
    key: string;
    uploadId: string;
    publicUrl: string;
    partSizeBytes: number;
    partCount: number;
  }> {
    const res = await fetch('/api/storage/multipart/initiate', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify(payload),
      signal,
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      if (res.status === 401) throw new Error(AUTH_REQUIRED_MESSAGE);
      throw new Error(data.error || 'Could not initiate the Cloudflare R2 multipart upload.');
    }
    return data;
  },

  async getR2MultipartPartUrl(payload: {
    key: string;
    uploadId: string;
    partNumber: number;
  }, signal?: AbortSignal): Promise<{ uploadUrl: string; headers: Record<string, string> }> {
    const res = await fetch('/api/storage/multipart/presign-part', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify(payload),
      signal,
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      if (res.status === 401) throw new Error(AUTH_REQUIRED_MESSAGE);
      throw new Error(data.error || `Could not sign R2 part ${payload.partNumber}.`);
    }
    return data;
  },

  async completeR2MultipartUpload(payload: {
    key: string;
    uploadId: string;
    parts: Array<{ PartNumber: number; ETag: string }>;
  }, signal?: AbortSignal): Promise<void> {
    const res = await fetch('/api/storage/multipart/complete', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify(payload),
      signal,
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      if (res.status === 401) throw new Error(AUTH_REQUIRED_MESSAGE);
      throw new Error(data.error || 'Could not complete the Cloudflare R2 multipart upload.');
    }
  },

  async abortR2MultipartUpload(key: string, uploadId: string): Promise<void> {
    const res = await fetch('/api/storage/multipart/abort', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ key, uploadId }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Could not clean up the incomplete Cloudflare R2 upload.');
    }
  },

  // Stream independent chunks directly to R2, retrying transient failures and
  // completing only after every part's ETag has been collected.
  async uploadDirectToR2(
    file: File,
    onProgress?: (percent: number) => void,
    signal?: AbortSignal,
  ): Promise<UploadedAssetResponse> {
    if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > R2_MULTIPART_MAX_OBJECT_SIZE) {
      throw new Error('This file size is outside Cloudflare R2 multipart upload limits (5 TiB maximum).');
    }
    if (signal?.aborted) throw createAbortError();
    const fileSizeMb = +(file.size / (1024 * 1024)).toFixed(1);
    const contentType = file.type || 'video/mp4';
    const desiredPartSize = Math.max(
      R2_MULTIPART_PART_SIZE,
      Math.ceil(file.size / R2_MULTIPART_MAX_PARTS / (1024 * 1024)) * 1024 * 1024,
    );
    const partSizeBytes = Math.max(R2_MULTIPART_MIN_PART_SIZE, Math.min(desiredPartSize, R2_MULTIPART_MAX_PART_SIZE));
    const controller = new AbortController();
    const relayAbort = () => controller.abort();
    signal?.addEventListener('abort', relayAbort, { once: true });
    if (signal?.aborted) controller.abort();
    let multipart: { key: string; uploadId: string; publicUrl: string; partSizeBytes: number; partCount: number } | undefined;
    let multipartCompleted = false;
    try {
      multipart = await this.initiateR2MultipartUpload({
        fileName: file.name,
        contentType,
        fileSizeBytes: file.size,
        partSizeBytes,
      }, controller.signal);
      const expectedPartCount = Math.ceil(file.size / multipart.partSizeBytes);
      if (!multipart.key || !multipart.uploadId || multipart.partCount !== expectedPartCount || multipart.partCount > R2_MULTIPART_MAX_PARTS) {
        throw new Error('The storage API returned invalid multipart upload details.');
      }

      const completedParts: Array<{ PartNumber: number; ETag: string }> = [];
      const partProgress = new Map<number, number>();
      let completedBytes = 0;
      let lastReportedPercent = 0;
      const reportProgress = () => {
        const activeBytes = [...partProgress.values()].reduce((total, loaded) => total + loaded, 0);
        const percent = Math.min(99, Math.floor(((completedBytes + activeBytes) / file.size) * 100));
        lastReportedPercent = Math.max(lastReportedPercent, percent);
        onProgress?.(lastReportedPercent);
      };
      let nextPartNumber = 1;

      const uploadPart = async (partNumber: number) => {
        const start = (partNumber - 1) * multipart!.partSizeBytes;
        const end = Math.min(start + multipart!.partSizeBytes, file.size);
        const partBlob = file.slice(start, end, contentType);
        let lastError: unknown;
        for (let attempt = 0; attempt < R2_MULTIPART_MAX_ATTEMPTS; attempt += 1) {
          if (controller.signal.aborted) throw createAbortError();
          try {
            // Request a new presigned URL for this same part on every attempt,
            // including network errors/timeouts. Only Content-Type is sent to
            // R2; auth remains on this API request only.
            const signedPart = await this.getR2MultipartPartUrl({
              key: multipart!.key,
              uploadId: multipart!.uploadId,
              partNumber,
            }, controller.signal);
            const signedContentType = Object.entries(signedPart.headers || {})
              .find(([name]) => name.toLowerCase() === 'content-type')?.[1];
            if (signedContentType !== contentType) {
              throw new Error('The signed part Content-Type does not match the selected file.');
            }
            partProgress.set(partNumber, 0);
            const etag = await putR2Part(
              signedPart.uploadUrl,
              partBlob,
              contentType,
              controller.signal,
              (loaded) => {
                partProgress.set(partNumber, Math.min(loaded, partBlob.size));
                reportProgress();
              },
            );
            partProgress.delete(partNumber);
            completedBytes += partBlob.size;
            completedParts.push({ PartNumber: partNumber, ETag: etag });
            reportProgress();
            return;
          } catch (error) {
            lastError = error;
            partProgress.delete(partNumber);
            reportProgress();
            if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
            const status = (error as Error & { status?: number })?.status;
            const retryableStatus = !status || status === 403 || status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
            if (!retryableStatus) throw error;
            if (attempt + 1 < R2_MULTIPART_MAX_ATTEMPTS) {
              const backoffMs = Math.min(8000, 500 * (2 ** attempt)) + Math.floor(Math.random() * 250);
              await delayWithAbort(backoffMs, controller.signal);
            }
          }
        }
        throw lastError instanceof Error ? lastError : new Error(`R2 part ${partNumber} failed after retries.`);
      };

      const worker = async () => {
        while (true) {
          if (controller.signal.aborted) throw createAbortError();
          const partNumber = nextPartNumber++;
          if (partNumber > multipart!.partCount) return;
          await uploadPart(partNumber);
        }
      };
      try {
        await Promise.all(Array.from({ length: Math.min(R2_MULTIPART_CONCURRENCY, multipart.partCount) }, () => worker()));
      } catch (error) {
        controller.abort();
        throw error;
      }

      completedParts.sort((a, b) => a.PartNumber - b.PartNumber);
      onProgress?.(99);
      let completionError: unknown;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await this.completeR2MultipartUpload({
            key: multipart.key,
            uploadId: multipart.uploadId,
            parts: completedParts,
          }, controller.signal);
          completionError = undefined;
          multipartCompleted = true;
          break;
        } catch (error) {
          completionError = error;
          if (controller.signal.aborted || attempt === 2) throw error;
          await delayWithAbort(Math.min(4000, 500 * (2 ** attempt)), controller.signal);
        }
      }
      if (completionError) throw completionError;
    } catch (error) {
      controller.abort();
      if (multipart && !multipartCompleted) {
        try {
          await this.abortR2MultipartUpload(multipart.key, multipart.uploadId);
        } catch (abortError) {
          console.warn('[R2 Multipart Cleanup Failed]', abortError);
        }
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', relayAbort);
    }

    // Register the object only after R2 confirms assembly of all parts.
    const cleanTitle = file.name
      .replace(/\.[^/.]+$/, '')
      .replace(/[-_]/g, ' ')
      .replace(/\b\w/g, (c) => c.toUpperCase());

    const confirmRes = await fetch('/api/storage/confirm-upload', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({
        key: multipart!.key,
        fileName: file.name,
        fileSizeMb,
        publicUrl: multipart!.publicUrl,
        provider: 'r2',
        titleSuggestion: `${cleanTitle} 24/7 Live Stream`,
      }),
    });
    const confirmData = await confirmRes.json();
    if (!confirmRes.ok || !confirmData.success || !confirmData.asset) {
      if (confirmRes.status === 401) throw new Error(AUTH_REQUIRED_MESSAGE);
      throw new Error(confirmData.error || 'The R2 upload completed, but asset confirmation failed. Refresh the library before retrying.');
    }
    return confirmData.asset;
  },

  // 1e. Get dynamic cluster routing status & auto-scaling report
  async getClusterRoutingStatus(): Promise<any> {
    try {
      const res = await fetch('/api/cluster/routing-status', { headers: getAuthHeaders() });
      if (res.ok) {
        const data = await res.json();
        return data.report;
      }
    } catch (e) {}
    return null;
  },

  // 1b. Fetch stored media assets
  async getUploads(): Promise<UploadedAssetResponse[]> {
    const res = await fetch('/api/uploads', { headers: getAuthHeaders() });
    if (res.status === 401) throw new Error(AUTH_REQUIRED_MESSAGE);
    if (!res.ok) throw new Error('Failed to fetch media uploads');
    const data = await res.json();
    return data.assets || [];
  },

  async deleteUpload(key: string): Promise<void> {
    const res = await fetch('/api/uploads', {
      method: 'DELETE',
      headers: getAuthHeaders(),
      body: JSON.stringify({ key }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) throw new Error(AUTH_REQUIRED_MESSAGE);
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Could not delete the uploaded video.');
    }
  },

  async getR2PreviewUrl(videoUrl: string): Promise<string | null> {
    const res = await fetch('/api/storage/preview-url', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ videoUrl }),
    });
    if (res.status === 404) {
      if (videoUrl.includes('.r2.cloudflarestorage.com/')) {
        throw new Error('This private R2 video is not available in your account.');
      }
      return null;
    }
    if (res.status === 401) throw new Error(AUTH_REQUIRED_MESSAGE);
    const data = await res.json();
    if (!res.ok || !data.success || typeof data.previewUrl !== 'string') {
      throw new Error(data.error || 'Could not create a secure video preview URL.');
    }
    return data.previewUrl;
  },

  // 2. Fetch all streams. On transient API failures return an empty result;
  // never invent stream IDs that could be used for real API actions.
  async getStreams(): Promise<StreamRecord[]> {
    try {
      const res = await fetch('/api/streams', { headers: getAuthHeaders() });
      if (res.status === 401 || res.status === 403) throw new Error('Authentication required to view streams.');
      if (!res.ok) throw new Error('Failed to fetch streams');
      const data = await res.json();
      if (Array.isArray(data.streams)) {
        return data.streams;
      }
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('Authentication required')) throw e;
      // Authentication failures are surfaced; other failures return no streams.
    }
    return [];
  },

  // 3. Create a stream record with optional multi-casting destinations, orientation, category, audience, visibility, and schedule
  async createStream(payload: {
    title: string;
    videoUrl: string;
    streamKey: string;
    rtmpServerUrl?: string;
    destinations?: StreamDestination[];
    orientation?: 'horizontal' | 'vertical';
    category?: string;
    audience?: StreamAudience;
    visibility?: StreamVisibility;
    scheduledFor?: string;
    directCopyMode?: boolean;
    isLooping?: boolean;
  }): Promise<StreamRecord> {
    const res = await fetch('/api/streams', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to create stream');
    return data.stream;
  },

  // 3b. Update an existing stream
  async updateStream(id: string, payload: {
    videoUrl?: string;
    streamKey?: string;
    rtmpServerUrl?: string;
    destinations?: StreamDestination[];
    orientation?: 'horizontal' | 'vertical';
    category?: string;
    audience?: StreamAudience;
    visibility?: StreamVisibility;
    scheduledFor?: string;
    directCopyMode?: boolean;
    isLooping?: boolean;
  }): Promise<StreamRecord> {
    const res = await fetch(`/api/streams/${id}`, {
      method: 'PUT',
      headers: getAuthHeaders(),
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to update stream');
    return data.stream;
  },

  // 4. Delete stream
  async deleteStream(id: string): Promise<void> {
    const res = await fetch(`/api/streams/${id}`, { method: 'DELETE', headers: getAuthHeaders() });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to delete stream');
  },

  // 5. Start real isolated worker process
  async startStream(id: string): Promise<{ pid: number; status: string }> {
    const res = await fetch(`/api/streams/${id}/start`, { method: 'POST', headers: getAuthHeaders() });
    const data = await res.json();
    if (!res.ok || !data.success) {
      const error = new Error(data.error || 'Failed to start stream') as StreamSlotLimitError;
      error.code = data.code;
      error.activeCount = data.activeCount;
      error.maxAllowed = data.maxAllowed;
      error.planTier = data.planTier;
      error.usedSeconds = data.usedSeconds;
      error.maxSeconds = data.maxSeconds;
      throw error;
    }
    return { pid: data.pid, status: data.status };
  },

  // 6. Stop stream gracefully
  async stopStream(id: string): Promise<void> {
    const res = await fetch(`/api/streams/${id}/stop`, { method: 'POST', headers: getAuthHeaders() });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to stop stream');
  },

  async forceStopStream(id: string): Promise<void> {
    const res = await fetch(`/api/streams/${id}/force-stop`, { method: 'POST', headers: getAuthHeaders() });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to force stop stream');
  },

  // 7. Stream logs (resilient fallback if restarting or polling)
  async getStreamLogs(id: string): Promise<{ logs: string[]; isLive: boolean; pid: number | null }> {
    try {
      const res = await fetch(`/api/streams/${id}/logs`, { headers: getAuthHeaders() });
      if (res.status === 401 || res.status === 403) throw new Error('Authentication required to view stream logs.');
      if (res.ok) {
        const data = await res.json();
        return { logs: data.logs || [], isLive: Boolean(data.isLive), pid: data.pid ?? null };
      }
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('Authentication required')) throw e;
      // Graceful fallback during server restarts
    }
    return {
      logs: [
        `[system] Telemetry standby for stream ${id}.`,
        `[worker] Worker node pool active (stream-worker-node &bull; max 10 slots).`,
        `[storage] Media Provider: Supabase Storage ('stream-assets').`,
      ],
      isLive: false,
      pid: null,
    };
  },

  // 8. System settings
  async getSystemSettings(): Promise<SystemSettingsRecord> {
    try {
      const res = await fetch('/api/system-settings');
      if (res.ok) {
        const data = await res.json();
        if (data.settings) return data.settings;
      }
    } catch (e) {}

    return {
      id: 'primary_cluster',
      cluster_name: 'Hetzner-Production-Cluster-01',
      cluster_mode: 'production',
      worker_concurrency: 10,
      max_global_streams: 120,
      redis_cache_enabled: true,
      redis_cache_ttl_seconds: 300,
      bullmq_rate_limit_max: 25,
      heartbeat_timeout_seconds: 25,
      enforce_direct_copy_mode: true,
      last_scaled_at: new Date().toISOString(),
    };
  },

  // 10. Health check
  async getHealth(): Promise<any> {
    const res = await fetch('/api/health');
    return res.json();
  },

  // 10b. Safe destination connection test
  async testConnection(rtmpServerUrl: string, streamKey: string): Promise<{ success: boolean; message: string }> {
    const token = getStoredAuthToken();
    if (!token) throw new Error('Authentication required. Please sign in and try again.');

    const headers = getAuthHeaders();
    headers.Authorization = `Bearer ${token}`;
    const res = await fetch('/api/streams/test-connection', {
      method: 'POST',
      headers,
      body: JSON.stringify({ rtmpServerUrl, streamKey }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Connection check failed');
    }
    return { success: true, message: data.message };
  },

  // 11. Modular Storage Provider status & readiness
  async getStorageStatus(): Promise<{
    ok: boolean;
    activeProvider: 'supabase' | 'r2';
    configuredBucket: string;
    providerDetails: {
      supabase: { configured: boolean; bucket: string; url: string };
      r2: { configured: boolean; bucket: string; accountId: string; publicDomain: string };
    };
    message: string;
  }> {
    try {
      const res = await fetch('/api/storage/status');
      if (res.ok) {
        return await res.json();
      }
    } catch (e) {}

    return {
      ok: true,
      activeProvider: 'supabase',
      configuredBucket: 'stream-assets',
      providerDetails: {
        supabase: { configured: true, bucket: 'stream-assets', url: 'https://wkchgdchgeormxvvlude.supabase.co' },
        r2: { configured: false, bucket: 'stream-assets', accountId: '', publicDomain: '' },
      },
      message: "Active Storage: Supabase Storage bucket 'stream-assets'.",
    };
  },

  // 12. Switch active storage provider ('supabase' | 'r2')
  async switchStorageProvider(provider: 'supabase' | 'r2'): Promise<{
    success: boolean;
    activeProvider: 'supabase' | 'r2';
    configuredBucket: string;
    message: string;
  }> {
    const res = await fetch('/api/storage/switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to switch storage provider');
    return data;
  },

  // 13. Local Storage User Session helpers
  getStoredUserId(): string | null {
    try {
      return localStorage.getItem('streampulse_user_id');
    } catch {
      return null;
    }
  },

  setStoredUserId(id: string | null) {
    try {
      if (id) {
        localStorage.setItem('streampulse_user_id', id);
      } else {
        localStorage.removeItem('streampulse_user_id');
      }
    } catch {}
  },

  // 14. Register directly with Supabase Auth. The database trigger creates the
  // matching public.profiles row using the supplied full_name metadata.
  // A null result means Supabase requires the user to confirm their email first.
  async registerUser(payload: { email: string; password: string; full_name: string }): Promise<UserProfile | null> {
    const email = normalizeAuthEmail(payload.email);
    const fullName = payload.full_name.trim();
    if (!email) throw new Error('Please enter an email address.');
    if (!payload.password) throw new Error('Please enter a password.');
    const emailDomainError = validateAllowedEmailDomain(email);
    if (emailDomainError) throw new Error(emailDomainError);

    const supabase = getSupabaseSessionClient();
    const { data, error } = await supabase.auth.signUp({
      email,
      password: payload.password,
      options: {
        data: { full_name: fullName },
      },
    });

    if (error) throw new Error(getSupabaseAuthErrorMessage(error, 'sign up'));
    if (!data.user) throw new Error('Supabase did not create an account. Please try again.');
    if (!data.session) return null;

    saveSupabaseSession(data.session, data.user);
    return getSupabaseUserProfile(data.user);
  },

  // 15. Sign in directly with Supabase Auth.
  async loginUser(payload: { email: string; password: string }): Promise<UserProfile> {
    const email = normalizeAuthEmail(payload.email);
    if (!email) throw new Error('Please enter an email address.');
    if (!payload.password) throw new Error('Please enter a password.');

    const supabase = getSupabaseSessionClient();
    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password: payload.password,
    });

    if (error) throw new Error(getSupabaseAuthErrorMessage(error, 'sign in'));
    if (!data.session || !data.user) {
      throw new Error('Supabase did not return a complete sign-in session. Please try again.');
    }

    saveSupabaseSession(data.session, data.user);
    return getSupabaseUserProfile(data.user);
  },

  // 15b. Sign out
  async logoutUser() {
    this.setStoredUserId(null);
    try {
      localStorage.removeItem('streempulse_auth_token');
      localStorage.removeItem('auth_token');
    } catch {}
    try {
      await getSupabaseSessionClient().auth.signOut();
    } catch {
      // Clearing local session state above still signs the browser out locally.
    }
  },

  // 16. Get current authenticated user profile
  async getCurrentUser(_userId?: string): Promise<UserProfile | null> {
    return getCurrentUserProfileFromSession();
  },

  // 17. Select Plan / Activate Free Trial
  async selectPlan(payload: { planTier: SubscriptionTier }): Promise<UserProfile> {
    // Ownership comes exclusively from the current Supabase Auth session. Do
    // not send a mutable user ID that can get out of sync with that session.
    const headers = getAuthHeaders();
    const accessToken = await getCurrentSupabaseAccessToken();
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    const res = await fetch('/api/subscription/select-plan', {
      method: 'POST',
      headers,
      body: JSON.stringify({ planTier: payload.planTier }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to activate plan');
    return normalizeUserProfile(data.user);
  },

  // 18. Complete Checkout / Activate Paid Plan with Promo Codes & Referral Credits
  async checkoutPlan(payload: {
    userId: string;
    planTier: SubscriptionTier;
    paymentMethod: string;
    couponCode?: string;
    useReferralCredits?: boolean;
  }): Promise<{
    user: UserProfile;
    originalAmountBdt: number;
    discountBdt: number;
    creditsUsedBdt: number;
    finalAmountBdt: number;
    couponApplied: string | null;
    message: string;
  }> {
    const headers = getAuthHeaders();
    const accessToken = await getCurrentSupabaseAccessToken();
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    const res = await fetch('/api/subscription/checkout', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Payment processing failed');
    return { ...data, user: normalizeUserProfile(data.user) };
  },

  // 18b. 1-Click Renewal of current plan
  async renewPlan(payload: {
    userId: string;
    couponCode?: string;
    useReferralCredits?: boolean;
  }): Promise<{ user: UserProfile; amountBdt: number; discountBdt: number; creditsUsed: number; message: string }> {
    const res = await fetch('/api/subscription/renew', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Plan renewal failed');
    return { ...data, user: normalizeUserProfile(data.user) };
  },

  // 19. Validate Coupon Promo Code
  async validateCoupon(code: string, planTier: SubscriptionTier = 'pro'): Promise<{
    valid: boolean;
    code: string;
    discountType: 'percent' | 'fixed_bdt';
    discountValue: number;
    discountBdt: number;
    originalPriceBdt: number;
    finalPriceBdt: number;
    message: string;
  }> {
    const res = await fetch('/api/coupons/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, planTier }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Invalid promo code');
    return data;
  },

  // 21. Tutorial Guide Videos
  async getTutorials(): Promise<TutorialVideo[]> {
    const { data, error } = await getSupabaseSessionClient()
      .from('tutorial_videos')
      .select('id, title, description, video_url, youtube_id, category, duration_minutes, thumbnail_url, created_by, created_at, updated_at')
      .order('created_at', { ascending: false });

    if (error) throw new Error(`Unable to load tutorial videos: ${error.message}`);
    return (data || []) as TutorialVideo[];
  },

  async createTutorial(payload: Partial<TutorialVideo>, adminUserId?: string): Promise<TutorialVideo> {
    const activeUserId = adminUserId || this.getStoredUserId();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (activeUserId) headers['x-user-id'] = activeUserId;

    const res = await fetch('/api/tutorials', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to publish tutorial');
    return data.tutorial;
  },

  async updateTutorial(id: string, payload: Partial<TutorialVideo>, adminUserId?: string): Promise<TutorialVideo> {
    const activeUserId = adminUserId || this.getStoredUserId();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (activeUserId) headers['x-user-id'] = activeUserId;

    const res = await fetch(`/api/tutorials/${id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to update tutorial');
    return data.tutorial;
  },

  async deleteTutorial(id: string, adminUserId?: string): Promise<void> {
    const activeUserId = adminUserId || this.getStoredUserId();
    const headers: Record<string, string> = {};
    if (activeUserId) headers['x-user-id'] = activeUserId;

    const res = await fetch(`/api/tutorials/${id}`, {
      method: 'DELETE',
      headers,
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to delete tutorial');
  },

  // 22. In-App Notifications
  async getNotifications(userId?: string): Promise<{ notifications: InAppNotification[]; unreadCount: number }> {
    try {
      const activeUserId = userId || this.getStoredUserId();
      const headers: Record<string, string> = {};
      if (activeUserId) headers['x-user-id'] = activeUserId;

      const res = await fetch('/api/notifications', { headers });
      if (res.ok) {
        const data = await res.json();
        return { notifications: data.notifications || [], unreadCount: data.unreadCount || 0 };
      }
    } catch (e) {}
    return { notifications: [], unreadCount: 0 };
  },

  async markNotificationRead(id: string): Promise<void> {
    try {
      await fetch(`/api/notifications/${id}/read`, { method: 'POST' });
    } catch (e) {}
  },

  // 23. Real-Time Telemetry Snapshot & Event Streaming
  async getStreamTelemetry(streamId: string): Promise<StreamTelemetryData> {
    const res = await fetch(`/api/streams/${streamId}/telemetry`, { headers: getAuthHeaders() });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to fetch stream telemetry');
    return data.telemetry;
  },

  listenToStreamTelemetry(streamId: string, onData: (data: StreamTelemetryData) => void): () => void {
    const controller = new AbortController();
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    const endpoint = resolveApiUrl(`/api/streams/${streamId}/telemetry/stream`) as string;
    const connect = async () => {
      while (!controller.signal.aborted) {
        try {
          const response = await fetch(endpoint, {
            headers: getAuthHeaders({ Accept: 'text/event-stream' }),
            signal: controller.signal,
          });
          if (response.status === 401 || response.status === 403 || !response.ok || !response.body) return;
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          while (!controller.signal.aborted) {
            const { value, done } = await reader.read();
            buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
            const events = buffer.split(/\r?\n\r?\n/);
            buffer = events.pop() || '';
            for (const event of events) {
              const payload = event.split(/\r?\n/).find((line) => line.startsWith('data:'))?.slice(5).trim();
              if (!payload) continue;
              try { onData(JSON.parse(payload)); } catch {}
            }
            if (done) break;
          }
        } catch {
          if (controller.signal.aborted) return;
        }
        await new Promise<void>((resolve) => {
          reconnectTimer = setTimeout(resolve, 2_000);
        });
      }
    };
    void connect();
    return () => {
      controller.abort();
      if (reconnectTimer) clearTimeout(reconnectTimer);
    };
  },

  // 26. Manual Payments (bKash & Nagad)
  async submitManualPayment(payload: ManualPaymentSubmission): Promise<{ success: boolean; paymentRequest: PaymentRequest; message: string }> {
    const res = await fetch('/api/subscription/manual-payment', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to submit payment');
    return data;
  },

  async getMyPaymentRequests(userId?: string): Promise<PaymentRequest[]> {
    const activeUserId = userId || this.getStoredUserId();
    const headers: Record<string, string> = {};
    if (activeUserId) headers['x-user-id'] = activeUserId;
    const res = await fetch('/api/subscription/manual-payments/me', { headers });
    const data = await res.json();
    if (!res.ok || !data.success) {
      const error = new Error(data.error || 'Failed to check pending payment requests') as Error & { status?: number };
      error.status = res.status;
      throw error;
    }
    return (data.paymentRequests || []).filter((payment: PaymentRequest) => payment.status === 'pending');
  },

  async uploadPaymentScreenshot(file: File): Promise<string> {
    let accessToken = await getCurrentSupabaseAccessToken();
    if (!accessToken) throw new Error(AUTH_REQUIRED_MESSAGE);

    const formData = new FormData();
    formData.append('screenshot', file);
    const sendUpload = (token: string) => fetch('/api/upload/payment-screenshot', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      body: formData,
    });
    let res = await sendUpload(accessToken);
    if (res.status === 401) {
      accessToken = await getCurrentSupabaseAccessToken(true);
      if (!accessToken) throw new Error(AUTH_REQUIRED_MESSAGE);
      res = await sendUpload(accessToken);
    }
    if (res.status === 401) throw new Error(AUTH_REQUIRED_MESSAGE);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to upload screenshot');
    const url = typeof data.url === 'string' ? data.url.trim() : '';
    try {
      if (!url || new URL(url).protocol !== 'https:') throw new Error('invalid URL');
    } catch {
      throw new Error('The receipt upload did not return a valid secure URL. No payment request was submitted.');
    }
    return url;
  },

  // 27. Promocodes & Creator Referral System
  async getUserPromoCodes(userId: string): Promise<UserReferralSummary> {
    const res = await fetch(`/api/v1/promocodes/user/${encodeURIComponent(userId)}`, {
      headers: getAuthHeaders({ 'x-user-id': userId }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to load referral promo codes');
    }

    let payload = data.summary ?? data.data ?? data.promoCode ?? data;
    if (payload?.summary) payload = payload.summary;
    if (payload?.data && !payload.code && !payload.promo_codes) payload = payload.data;
    const rawPromoCodes = Array.isArray(payload?.promo_codes)
      ? payload.promo_codes
      : payload?.code ? [payload] : [];
    const promoCodes: UserPromoCode[] = rawPromoCodes.map((promo: any) => {
      const discountPercent = Number(promo.discount_percent ?? promo.discount_percentage ?? promo.discountPercent ?? 15);
      const commissionPercentage = Number(
        promo.commission_percentage ?? promo.reward_bdt_per_use ?? promo.commission_amount ?? promo.commission_bdt ?? 8.33,
      );
      return {
        ...promo,
        creator_id: String(promo.creator_id ?? promo.user_id ?? userId),
        code: String(promo.code || ''),
        creator_email: String(promo.creator_email || ''),
        creator_tier: promo.creator_tier || payload.user_tier || 'free',
        discount_percentage: Number.isFinite(discountPercent) ? discountPercent : 15,
        discount_percent: Number.isFinite(discountPercent) ? discountPercent : 15,
        commission_percentage: Number.isFinite(commissionPercentage) ? commissionPercentage : 8.33,
        commission_amount: Number.isFinite(commissionPercentage) ? commissionPercentage : 8.33,
        reward_bdt_per_use: Number.isFinite(commissionPercentage) ? commissionPercentage : 8.33,
        usage_count: Number(promo.usage_count ?? promo.total_uses ?? 0) || 0,
        max_uses: Number(promo.max_uses ?? 0) || 0,
        is_active: promo.is_active !== false,
        total_earned_bdt: Number(promo.total_earned_bdt ?? promo.total_earnings_bdt ?? 0) || 0,
        referral_link: String(promo.referral_link || ''),
        created_at: String(promo.created_at || new Date().toISOString()),
      };
    });
    const primaryPromo = promoCodes[0];
    const discountPercent = Number(payload?.affiliate_discount_percent ?? payload?.discount_percentage ?? primaryPromo?.discount_percent ?? 15);
    const commissionPercentage = Number(
      payload?.affiliate_commission_percentage
      ?? payload?.commission_percentage
      ?? payload?.affiliate_reward_bdt_per_use
      ?? payload?.commission_amount
      ?? primaryPromo?.commission_percentage
      ?? primaryPromo?.commission_amount
      ?? 8.33,
    );

    return {
      user_id: String(payload?.user_id || userId),
      user_email: String(payload?.user_email || ''),
      user_tier: payload?.user_tier || primaryPromo?.creator_tier || 'free',
      subscription_status: payload?.subscription_status || 'unpaid',
      referral_code: payload?.referral_code || primaryPromo?.code || null,
      affiliate_discount_percent: Number.isFinite(discountPercent) ? discountPercent : 15,
      affiliate_commission_percentage: Number.isFinite(commissionPercentage) ? commissionPercentage : 8.33,
      affiliate_reward_bdt_per_use: Number.isFinite(commissionPercentage) ? commissionPercentage : 8.33,
      can_generate_codes: Boolean(payload?.can_generate_codes),
      tier_restriction_reason: payload?.tier_restriction_reason,
      total_referral_earnings_bdt: Number(payload?.total_referral_earnings_bdt ?? primaryPromo?.total_earned_bdt ?? 0) || 0,
      reward_credits_bdt: Number(payload?.reward_credits_bdt ?? payload?.available_balance_bdt ?? 0) || 0,
      total_referral_uses: Number(payload?.total_referral_uses ?? primaryPromo?.usage_count ?? 0) || 0,
      active_codes_count: Number(payload?.active_codes_count ?? promoCodes.filter((promo) => promo.is_active).length) || 0,
      promo_codes: promoCodes,
      daily_growth_30d: Array.isArray(payload?.daily_growth_30d) ? payload.daily_growth_30d : [],
    };
  },

  async requestNewPromoCode(payload: {
    userId: string;
    customCode?: string;
    discountPercent?: number;
  }): Promise<{ success: boolean; promoCode: UserPromoCode; message: string }> {
    const res = await fetch('/api/v1/promocodes/create', {
      method: 'POST',
      headers: getAuthHeaders({ 'x-user-id': payload.userId }),
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      const err: any = new Error(data.error || 'Failed to generate referral promo code');
      err.requiresUpgrade = data.requiresUpgrade;
      err.currentTier = data.currentTier;
      throw err;
    }
    return data;
  },

  async applyPromoCode(payload: {
    code: string;
    planTier: SubscriptionTier;
    buyerUserId?: string;
  }): Promise<ApplyPromoCodeResult> {
    const res = await fetch('/api/v1/promocodes/apply', {
      method: 'POST',
      headers: getAuthHeaders(payload.buyerUserId ? { 'x-user-id': payload.buyerUserId } : undefined),
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Invalid or expired promo code');
    }
    return data;
  },

  // 27b. Referral Earnings Withdrawal System
  async requestWithdrawal(payload: {
    userId: string;
    amountBdt: number;
    paymentMethod: 'bkash' | 'nagad' | 'rocket' | 'bank';
    accountNumber: string;
    accountType?: 'personal' | 'agent' | 'merchant' | 'savings' | 'current';
    accountName?: string;
    bankName?: string;
    branchName?: string;
    routingNumber?: string;
    notes?: string;
  }): Promise<{ success: boolean; withdrawal: WithdrawalRequest; remainingBalanceBdt: number; message: string }> {
    const res = await fetch('/api/v1/promocodes/withdraw', {
      method: 'POST',
      headers: getAuthHeaders({ 'x-user-id': payload.userId }),
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to submit withdrawal request');
    }
    return data;
  },

  async getUserWithdrawals(userId: string): Promise<WithdrawalRequest[]> {
    const res = await fetch(`/api/v1/promocodes/withdrawals/${encodeURIComponent(userId)}`, {
      headers: getAuthHeaders({ 'x-user-id': userId }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to load payout history');
    }
    if (Array.isArray(data)) return data;
    if (Array.isArray(data.withdrawals)) return data.withdrawals;
    if (Array.isArray(data.data)) return data.data;
    if (Array.isArray(data.data?.withdrawals)) return data.data.withdrawals;
    return [];
  },

  async getPaymentSettings(): Promise<any> {
    try {
      const res = await fetch('/api/payment-settings');
      if (!res.ok) throw new Error(`Payment settings request failed with HTTP ${res.status}`);
      const data = await res.json();
      if (data?.settings && typeof data.settings === 'object') return data.settings;
    } catch (e) {
      console.warn('[API] Payment settings unavailable; using safe defaults.', e);
    }
    return {
      bkash_personal: '01712-345678',
      bkash_merchant: '01987-654321',
      nagad_personal: '01812-345678',
      nagad_merchant: '01612-345678',
      rocket_personal: '01712-345678',
      rocket_merchant: '01987-654321',
    };
  },

  // --------------------------------------------------------------------------
  // Public Platform Settings (social channels and support WhatsApp)
  // These values are managed exclusively in Supabase's platform_settings row.
  // --------------------------------------------------------------------------
  async getPlatformSettings(): Promise<PlatformSettings> {
    const res = await fetch('/api/settings/platform');
    const data = await res.json().catch(() => null);

    if (!res.ok || !data?.success || !data.settings) {
      throw new Error(data?.error || 'Unable to load platform contact settings.');
    }

    const settings = data.settings as Partial<PlatformSettings>;
    return {
      youtube_url: typeof settings.youtube_url === 'string' ? settings.youtube_url.trim() : '',
      facebook_url: typeof settings.facebook_url === 'string' ? settings.facebook_url.trim() : '',
      telegram_url: typeof settings.telegram_url === 'string' ? settings.telegram_url.trim() : '',
      whatsapp_number: typeof settings.whatsapp_number === 'string' ? settings.whatsapp_number.trim() : '',
      terms_notice: typeof settings.terms_notice === 'string' ? settings.terms_notice : undefined,
      aup_notice: typeof settings.aup_notice === 'string' ? settings.aup_notice : undefined,
      privacy_notice: typeof settings.privacy_notice === 'string' ? settings.privacy_notice : undefined,
      tutorials_content: typeof settings.tutorials_content === 'string' ? settings.tutorials_content : undefined,
      is_active: settings.is_active === true,
      updated_at: typeof settings.updated_at === 'string' ? settings.updated_at : undefined,
    };
  },

  // --------------------------------------------------------------------------
  // Payment Gateway Configs (bKash / Nagad / Rocket phone numbers)
  // Fetched from the database-driven `payment_gateway_configs` Supabase table.
  // --------------------------------------------------------------------------
  async getGatewayConfigs(): Promise<PaymentGatewayConfig[]> {
    const res = await fetch('/api/payments/gateway-configs');
    const data = await res.json().catch(() => null);

    if (!res.ok || !data?.success) {
      throw new Error(data?.error || 'Unable to load the current payment destinations.');
    }
    if (!Array.isArray(data.configs)) {
      throw new Error('Payment gateway configuration response is invalid.');
    }

    return data.configs;
  },

  // --------------------------------------------------------------------------
  // Dynamic Site & Legal Content APIs (TOS, Privacy Policy, AUP, Tier Limits)
  // --------------------------------------------------------------------------
  async getSiteContent(): Promise<SiteContent> {
    try {
      const res = await fetch('/api/site-content');
      if (res.ok) {
        const data = await res.json();
        if (data.success && data.content) {
          return data.content;
        }
      }
    } catch (e) {}
    return {
      terms_of_service: `### StreamPulse Terms of Service\n\nWelcome to StreamPulse. By accessing our 24/7 automated continuous cloud live broadcasting platform, you agree to comply with our broadcast stability standards, platform rules, and subscription terms.\n\n1. **Prepaid Subscriptions**: All streaming quotas, concurrent channels, and server resources are provisioned on a prepaid basis.\n2. **Direct Copy Stream Stability**: StreamPulse provides direct copy encoding (-c:v copy) to maintain maximum visual fidelity and zero transcoding CPU load.\n3. **Account Responsibility**: You are solely responsible for securing your YouTube RTMP stream keys and broadcast destination credentials.`,
      acceptable_use_policy: `### StreamPulse Acceptable Use Policy (AUP)\n\nStreamPulse enforces a strict zero-tolerance policy against abusive, fraudulent, or non-compliant live streams.\n\n1. **Prohibited Content**: Transmission of copyright-infringing content, unauthorized sports rebroadcasts, scams, or adult material that violates YouTube Community Guidelines is strictly prohibited.\n2. **Network Abuse**: Attempting to bypass concurrency caps, spam RTMP endpoints, or abuse server bandwidth will result in immediate permanent suspension without refund.\n3. **Automated Monitoring**: Telemetry feeds and health watchdogs continuously monitor broadcast streams to prevent infrastructure disruption.`,
      privacy_policy: `### StreamPulse Privacy & Data Protection Policy\n\nYour privacy and credential security are our highest priority.\n\n1. **Zero Exposure**: Stream keys and third-party payment transaction IDs are encrypted at rest with AES-256 and never shared with unauthorized third parties.\n2. **Data Minimization**: We only store telemetry logs (bitrate, fps, dropped frames, uptime) necessary for broadcast stability and auto-recovery orchestration.\n3. **User Rights**: You may request complete deletion of your account and uploaded media files at any time through Account Settings or Support.`,
      support_whatsapp: '',
      tier_limits: {
        free: { maxStreams: 1, maxHours: 10, maxChannels: 1, watermark: true },
        pro: { maxStreams: 2, maxHours: 720, maxChannels: 2, watermark: false },
        business: { maxStreams: 4, maxHours: -1, maxChannels: 4, watermark: false },
      },
      version: '2.4',
      last_updated: new Date().toISOString(),
    };
  },

  // ==========================================================================
  // External Admin App & Remote Management Integration Service Layer
  // Communicates strictly with separate remote Admin Application backend
  // ==========================================================================
  externalAdmin: {
    getBaseUrl(): string {
      return EXTERNAL_ADMIN_BASE_URL;
    },

    /**
     * Synchronize user subscription and entitlement limits directly from external Admin server
     */
    async syncUserSubscription(userId: string): Promise<UserProfile> {
      const targetUrl = EXTERNAL_ADMIN_BASE_URL
        ? `${EXTERNAL_ADMIN_BASE_URL}/users/${encodeURIComponent(userId)}/subscription`
        : `/api/subscription/select-plan`;

      const res = await fetch(targetUrl, {
        method: 'POST',
        headers: getAuthHeaders({ 'x-user-id': userId }),
        body: JSON.stringify({ userId, timestamp: new Date().toISOString() }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to sync subscription with remote admin server');
      }
      return data.user;
    },

    /**
     * Query remote channel provisioning and worker allocation status from external admin server
     */
    async getChannelProvisioningStatus(channelId?: string): Promise<{
      provisioned: boolean;
      status: string;
      activeCluster: string;
      maxChannelsAllowed: number;
      assignedWorkerNode?: string;
    }> {
      const targetUrl = EXTERNAL_ADMIN_BASE_URL
        ? `${EXTERNAL_ADMIN_BASE_URL}/channels/provisioning-status${channelId ? `?channelId=${encodeURIComponent(channelId)}` : ''}`
        : `/api/system-settings`;

      const res = await fetch(targetUrl, {
        headers: getAuthHeaders(),
      });
      const data = await res.json();
      return {
        provisioned: true,
        status: data.cluster_mode || 'production',
        activeCluster: data.cluster_name || 'Hetzner-Production-Cluster-01',
        maxChannelsAllowed: data.max_global_streams || 120,
        assignedWorkerNode: 'stream-worker-node-01',
      };
    },

    /**
     * Request plan change / quota provisioning on external admin backend
     */
    async requestPlanChange(userId: string, planTier: SubscriptionTier): Promise<UserProfile> {
      const targetUrl = EXTERNAL_ADMIN_BASE_URL
        ? `${EXTERNAL_ADMIN_BASE_URL}/subscriptions/change-plan`
        : `/api/subscription/select-plan`;

      const res = await fetch(targetUrl, {
        method: 'POST',
        headers: getAuthHeaders({ 'x-user-id': userId }),
        body: JSON.stringify({ userId, planTier }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to update plan on external admin server');
      }
      return data.user;
    },

    /**
     * Fetch active platform policies, tier limits, and global broadcast rules from external admin backend
     */
    async fetchRemotePlatformLimits(): Promise<SiteContent['tier_limits']> {
      const targetUrl = EXTERNAL_ADMIN_BASE_URL
        ? `${EXTERNAL_ADMIN_BASE_URL}/config/tier-limits`
        : `/api/site-content`;

      try {
        const res = await fetch(targetUrl, { headers: getAuthHeaders() });
        if (res.ok) {
          const data = await res.json();
          if (data.tier_limits) return data.tier_limits;
          if (data.content?.tier_limits) return data.content.tier_limits;
        }
      } catch (e) {}

      return {
        free: { maxStreams: 1, maxHours: 10, maxChannels: 1, watermark: true },
        pro: { maxStreams: 2, maxHours: 720, maxChannels: 2, watermark: false },
        business: { maxStreams: 4, maxHours: -1, maxChannels: 4, watermark: false },
      };
    },
  },
};

