import { supabase } from './supabase.js';

const PLAN_COLUMNS = 'tier,display_name,price_bdt,discounted_price_bdt,duration_days,channel_limit,video_limit,hour_limit,max_stream_seconds,max_height,max_bitrate_kbps,storage_limit_gb,has_watermark,is_brand_free,badge_text,price_note,is_popular,features,display_order,is_active,is_visible';
const DEFAULT_PAYABLE_PRICES = Object.freeze({ free: 0, weekly: 300, basic: 800, pro: 2345, business: 5360 });

function withDiscountedPrice(plan) {
  const explicitPrice = Number(plan.discounted_price_bdt ?? plan.discounted_price);
  return {
    ...plan,
    discounted_price_bdt: Number.isFinite(explicitPrice) && explicitPrice >= 0
      ? explicitPrice
      : DEFAULT_PAYABLE_PRICES[plan.tier] ?? Number(plan.price_bdt) ?? 0,
  };
}

export const DEFAULT_PLAN_CATALOG = [
  {
    tier: 'free', display_name: 'Free Plan', price_bdt: 0, discounted_price_bdt: 0, duration_days: 0, channel_limit: 1, video_limit: 1,
    hour_limit: 1, max_stream_seconds: 3600, storage_limit_gb: 2, max_height: 720, max_bitrate_kbps: 4000, has_watermark: true, is_brand_free: false, badge_text: '60 Minutes Lifetime',
    price_note: '2 GB storage · 60 minutes of lifetime streaming · 720p HD', is_popular: false,
    features: ['1 Stream Slot live broadcast', '1 Video live loop', '2 GB video storage', '60 minutes of lifetime streaming (never resets)', 'Crystal-clear 720p HD quality', 'No live backup', 'Automated "Power of StreamPulse" watermark & app link in description'],
    display_order: 1, is_active: true,
  },
  {
    tier: 'weekly', display_name: '7-Day Plan', price_bdt: 300, discounted_price_bdt: 300, duration_days: 7, channel_limit: 1, video_limit: 1,
    hour_limit: null, max_stream_seconds: null, storage_limit_gb: 5, has_watermark: false, is_brand_free: true, badge_text: '7 Days',
    max_height: 1080, max_bitrate_kbps: 6000,
    price_note: '7-day subscription · 1 stream slot · 5 GB storage', is_popular: false,
    features: ['1 Stream Slot live broadcast', '1 Video live loop', '720p HD or 1080p Full HD quality', 'Secure 5 GB video storage', '7 days from manual activation', 'Brand-Free (No Watermark)'],
    display_order: 2, is_active: true,
  },
  {
    tier: 'basic', display_name: 'Basic Plan', price_bdt: 1200, discounted_price_bdt: 800, duration_days: 30, channel_limit: 1, video_limit: 1,
    hour_limit: null, storage_limit_gb: 10, has_watermark: false, is_brand_free: true, badge_text: '30 Days',
    max_height: 1080, max_bitrate_kbps: 6000,
    price_note: '1 stream slot · 10 GB storage · continuous streaming', is_popular: false,
    features: ['1 Stream Slot live broadcast', '1 Video live loop', '720p HD or 1080p Full HD quality', 'Secure 10 GB video storage', 'Free live backup for uninterrupted streaming', 'Non-stop 24/7 continuous streaming', 'Brand-Free (No Watermark)'],
    display_order: 3, is_active: true,
  },
  {
    tier: 'pro', display_name: 'Pro Plan', price_bdt: 3500, discounted_price_bdt: 2345, duration_days: 30, channel_limit: 3, video_limit: 3,
    hour_limit: null, storage_limit_gb: 30, has_watermark: false, is_brand_free: true, badge_text: '30 Days',
    max_height: 1080, max_bitrate_kbps: 8000,
    price_note: '3 stream slots · 30 GB storage · continuous streaming', is_popular: true,
    features: ['3 Stream Slots live broadcast', '3 Videos live loops', '720p HD or 1080p Full HD quality', 'Secure 30 GB video storage', 'Free live backup for uninterrupted streaming', 'Non-stop 24/7 continuous streaming', 'Brand-Free (No Watermark)'],
    display_order: 4, is_active: true,
  },
  {
    tier: 'business', display_name: 'Business Plan', price_bdt: 8000, discounted_price_bdt: 5360, duration_days: 30, channel_limit: 5, video_limit: 5,
    hour_limit: null, storage_limit_gb: 50, has_watermark: false, is_brand_free: true, badge_text: '30 Days',
    max_height: 1080, max_bitrate_kbps: 8000,
    price_note: '5 stream slots · 50 GB storage · continuous streaming', is_popular: false,
    features: ['5 Stream Slots live broadcast', '5 Videos live loops', '1080p Full HD quality', 'Secure 50 GB video storage', 'Free live backup for uninterrupted streaming', 'Non-stop 24/7 continuous streaming', 'Brand-Free (No Watermark)'],
    display_order: 5, is_active: true,
  },
].map(withDiscountedPrice);

const DEFAULTS_BY_TIER = Object.fromEntries(DEFAULT_PLAN_CATALOG.map((plan) => [plan.tier, withDiscountedPrice(plan)]));
const CONFIG_FIELDS = ['channel_limit', 'video_limit', 'duration_days', 'hour_limit', 'max_stream_seconds', 'max_height', 'max_bitrate_kbps', 'storage_limit_gb', 'has_watermark', 'is_brand_free', 'price_bdt'];
const STORAGE_LIMITS_GB = { free: 2, weekly: 5, basic: 10, pro: 30, business: 50 };

export function getPlanStorageLimitGb(tier) {
  return STORAGE_LIMITS_GB[tier === 'starter' ? 'basic' : tier] ?? STORAGE_LIMITS_GB.free;
}
let planCatalog = Object.values(DEFAULTS_BY_TIER);
let catalogReady = false;
let refreshTimer;

function normalizeCatalog(rows) {
  return rows
    .filter((row) => row && DEFAULTS_BY_TIER[row.tier])
    .sort((left, right) => Number(left.display_order) - Number(right.display_order))
    .map((row) => withDiscountedPrice({
      ...DEFAULTS_BY_TIER[row.tier],
      ...row,
      features: Array.isArray(row.features) ? row.features : DEFAULTS_BY_TIER[row.tier].features,
    }));
}

export async function loadPlanCatalog(client = supabase) {
  try {
    const { data, error } = await client
      .from('app_plans')
      .select(PLAN_COLUMNS)
      .eq('is_active', true)
      .eq('is_visible', true)
      .order('display_order', { ascending: true });
    if (error) throw error;
    const loaded = normalizeCatalog(Array.isArray(data) ? data : []);
    planCatalog = loaded.length ? loaded : Object.values(DEFAULTS_BY_TIER);
    catalogReady = true;
  } catch (error) {
    console.error('[Plan Catalog] Failed to load active plans:', error.message || error);
  }
  return planCatalog;
}

export function getPlanSync(tier) {
  const normalizedTier = tier === 'starter' ? 'basic' : tier;
  return planCatalog.find((plan) => plan.tier === normalizedTier) || DEFAULTS_BY_TIER.free;
}

export function getCatalogSync() {
  return planCatalog;
}

export function isPlanCatalogReady() {
  return catalogReady;
}

export function getTierConfig(tier) {
  const plan = getPlanSync(tier);
  return {
    ...Object.fromEntries(CONFIG_FIELDS.map((field) => [field, field === 'storage_limit_gb' ? getPlanStorageLimitGb(plan.tier) : plan[field]])),
    max_storage_gb: getPlanStorageLimitGb(plan.tier),
  };
}

/** The 33%-off amount used for every paid-plan checkout. */
export function getDiscountedPrice(tier) {
  return getPlanSync(tier).discounted_price_bdt;
}

export function startPlanCatalogRefresh() {
  if (refreshTimer) return;
  void loadPlanCatalog();
  refreshTimer = setInterval(() => void loadPlanCatalog(), 60_000);
  refreshTimer.unref?.();
}
