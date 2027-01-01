import React, { useState } from 'react';
import {
  Check,
  Lock,
  Clock,
  ArrowRight,
  Loader2,
  LogOut,
  MessageCircle,
  Gift,
  Zap,
} from 'lucide-react';
import { apiClient, DEFAULT_PLAN_CATALOG, PlanCatalogEntry, getPlanStorageLimitGb, getSubscriptionPeriodEnd, getSubscriptionTier, hasActiveSubscription, isSubscriptionExpired, UserProfile, SubscriptionTier, PaymentRequest } from '../services/apiClient';
import { LegalTermsModal } from './LegalTermsModal';
import { ManualPaymentModal } from './ManualPaymentModal';
import { useConfigInvalidation } from '../context/RealtimeSyncContext';

const PLAN_ACTION_GLOW_STYLES = `
  .plan-action-glow {
    isolation: isolate;
    overflow: hidden;
    border: 1px solid transparent;
    background:
      linear-gradient(#080711, #080711) padding-box,
      conic-gradient(from var(--plan-glow-angle, 0deg), #6d28d9, #2563eb 22%, #f8fafc 30%, #7c3aed 42%, #080711 58%, #6d28d9 78%, #2563eb) border-box;
    animation: plan-action-border-travel 5s linear infinite;
    box-shadow: 0 0 16px rgb(124 58 237 / 24%), 0 0 26px rgb(37 99 235 / 14%);
  }

  @property --plan-glow-angle {
    syntax: '<angle>';
    inherits: false;
    initial-value: 0deg;
  }

  @keyframes plan-action-border-travel {
    to { --plan-glow-angle: 360deg; }
  }

  @media (prefers-reduced-motion: reduce) {
    .plan-action-glow { animation: none; }
  }
`;

interface PlanSelectionScreenProps {
  currentUser: UserProfile;
  onPlanActivated: (updatedUser: UserProfile) => void;
  onLogout: () => void;
  onClose?: () => void;
  onOpenLegal?: (tab?: 'terms' | 'privacy', sectionId?: string) => void;
  isVisitor?: boolean;
  onRequestSignIn?: () => void;
}

const PLAN_STYLES: Record<string, { label: string; card: string; badge: string; button: string }> = {
  free: { label: 'text-slate-100', card: 'border-white/10 bg-[#080a0f]/90 shadow-black/40 hover:border-white/20', badge: 'border-white/10 bg-white/5 text-slate-300', button: 'border border-white/15 bg-white/[0.04] text-slate-100 hover:bg-white/[0.09]' },
  weekly: { label: 'text-slate-100', card: 'border-white/10 bg-[#080a0f]/90 shadow-black/40 hover:border-white/20', badge: 'border-white/10 bg-white/5 text-slate-300', button: 'border border-white/15 bg-white/[0.04] text-slate-100 hover:bg-white/[0.09]' },
  basic: { label: 'text-slate-100', card: 'border-white/10 bg-[#080a0f]/90 shadow-black/40 hover:border-white/20', badge: 'border-white/10 bg-white/5 text-slate-300', button: 'border border-white/15 bg-white/[0.04] text-slate-100 hover:bg-white/[0.09]' },
  pro: { label: 'text-slate-100', card: 'border-white/20 bg-[#0b0d12]/95 shadow-black/50 ring-1 ring-white/10', badge: 'border-white/15 bg-white/10 text-white', button: 'bg-white text-slate-950 hover:bg-slate-200 shadow-white/10' },
  business: { label: 'text-slate-100', card: 'border-white/10 bg-[#080a0f]/90 shadow-black/40 hover:border-white/20', badge: 'border-white/10 bg-white/5 text-slate-300', button: 'border border-white/15 bg-white/[0.04] text-slate-100 hover:bg-white/[0.09]' },
};

function FeatureIcon({ feature }: { feature: string }) {
  return <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-white/10 bg-white/[0.06]"><Check className="h-3 w-3 text-slate-200" /></span>;
}

function FeatureText({ feature }: { feature: string }) {
  const match = feature.match(/^(\d+\s+\w+)/);
  if (!match) return <span>{feature}</span>;
  return <span><strong>{match[1]}</strong>{feature.slice(match[1].length)}</span>;
}

export const PlanSelectionScreen: React.FC<PlanSelectionScreenProps> = ({
  currentUser,
  onPlanActivated,
  onLogout,
  onClose,
  onOpenLegal,
  isVisitor = false,
  onRequestSignIn,
}) => {
  // Real-Time auto-sync & fail-safe background invalidation
  const { platformSettings } = useConfigInvalidation(true, 'all');

  const [selectedPlanForPayment, setSelectedPlanForPayment] = useState<SubscriptionTier | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [localShowLegal, setLocalShowLegal] = useState(false);
  const [localInitialTab, setLocalInitialTab] = useState<'terms' | 'privacy'>('terms');
  const [localInitialSection, setLocalInitialSection] = useState<string | undefined>(undefined);
  const [urlReferralCode, setUrlReferralCode] = useState<string | null>(null);
  const [plans, setPlans] = useState<PlanCatalogEntry[]>(DEFAULT_PLAN_CATALOG);
  const whatsappDigits = platformSettings.whatsapp_number.replace(/[^0-9]/g, '');

  const refreshPlans = async () => {
    setPlans(await apiClient.getPlans());
  };

  React.useEffect(() => {
    refreshPlans();
    const interval = setInterval(refreshPlans, 60_000);
    return () => clearInterval(interval);
  }, []);

  React.useEffect(() => {
    try {
      const urlParams = new URLSearchParams(window.location.search);
      const ref = urlParams.get('ref') || urlParams.get('promo');
      if (ref) setUrlReferralCode(ref.toUpperCase());
    } catch {}
  }, []);

  // Autonomous payment requests tracking state
  const [myPaymentRequests, setMyPaymentRequests] = useState<PaymentRequest[]>([]);
  const [now, setNow] = useState<number>(Date.now());
  const subscriptionTier = getSubscriptionTier(currentUser);
  const isPlanExpired = isSubscriptionExpired(currentUser, now);
  const isPlanActive = hasActiveSubscription(currentUser, now);
  const activePlanTier = isPlanActive ? subscriptionTier : null;
  const expiredPlanTier = isPlanExpired ? subscriptionTier : null;
  const subscriptionPeriodEnd = getSubscriptionPeriodEnd(currentUser);
  const expiryLabel = subscriptionPeriodEnd === null
    ? null
    : new Date(subscriptionPeriodEnd).toLocaleString();
  const remainingPlanSeconds = subscriptionPeriodEnd === null
    ? 0
    : Math.max(0, Math.floor((subscriptionPeriodEnd - now) / 1000));
  const remainingPlanCountdown = `${Math.floor(remainingPlanSeconds / 86_400)}d ${Math.floor((remainingPlanSeconds % 86_400) / 3_600)}h ${Math.floor((remainingPlanSeconds % 3_600) / 60)}m ${remainingPlanSeconds % 60}s`;

  React.useEffect(() => {
    if (isVisitor || !currentUser?.id) return;
    let active = true;
    let refreshInProgress = false;
    let paymentRequestsUnauthorized = false;

    const refreshPaymentState = async () => {
      if (refreshInProgress) return;
      refreshInProgress = true;
      try {
        if (!paymentRequestsUnauthorized) {
          const pendingPayments = await apiClient.getMyPaymentRequests(currentUser.id);
          if (active) {
            setMyPaymentRequests(pendingPayments.filter((payment) => payment.status === 'pending'));
            if (pendingPayments.length === 0) paymentRequestsUnauthorized = false;
          }
        }
      } catch (error) {
        if ((error as Error & { status?: number })?.status === 401) paymentRequestsUnauthorized = true;
        // Keep the last known pending state visible during temporary API failures.
      }

      try {
        const latestUser = await apiClient.getCurrentUser();
        if (!active || !latestUser) return;

        const profileChanged = latestUser.subscription_status !== currentUser.subscription_status
          || latestUser.plan_tier !== currentUser.plan_tier
          || latestUser.subscription_tier !== currentUser.subscription_tier
          || latestUser.current_period_end !== currentUser.current_period_end
          || latestUser.expires_at !== currentUser.expires_at
          || latestUser.updated_at !== currentUser.updated_at;
        if (profileChanged) {
          if (hasActiveSubscription(latestUser)) {
            setMyPaymentRequests([]);
            try {
              window.localStorage.removeItem(`streampulse:pending-payment:${currentUser.id}`);
            } catch {}
          }
          onPlanActivated(latestUser);
        }
      } catch {
        // The next poll will retry the profile refresh.
      } finally {
        refreshInProgress = false;
      }
    };

    void refreshPaymentState();
    const intervalId = window.setInterval(refreshPaymentState, 5000);
    window.addEventListener('focus', refreshPaymentState);
    return () => {
      active = false;
      window.clearInterval(intervalId);
      window.removeEventListener('focus', refreshPaymentState);
    };
  }, [
    isVisitor,
    currentUser.id,
    currentUser.id,
    currentUser.plan_tier,
    currentUser.subscription_status,
    currentUser.subscription_tier,
    currentUser.current_period_end,
    currentUser.expires_at,
    currentUser.updated_at,
    onPlanActivated,
  ]);

  // Live countdown and expiry validation ticker.
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  // 1. Open Paid Checkout (Direct manual payment modal)
  const handleOpenPaidCheckout = (tier: SubscriptionTier) => {
    setSelectedPlanForPayment(tier);
    setErrorMsg(null);
  };

  const handleActivateFree = async () => {
    if (isVisitor) { onRequestSignIn?.(); return; }
    setIsProcessing(true);
    setErrorMsg(null);
    try {
      const user = await apiClient.selectPlan({ planTier: 'free' });
      onPlanActivated(user);
    } catch (error: any) {
      setErrorMsg(error?.message || 'Unable to activate the Free Plan.');
    } finally {
      setIsProcessing(false);
    }
  };

  return (
    <div className={`flex flex-col justify-between py-6 px-4 sm:px-6 lg:px-8 max-w-7xl mx-auto ${onClose ? 'min-h-full' : 'min-h-[85vh]'}`}>
      <style>{PLAN_ACTION_GLOW_STYLES}</style>
      {/* Referral Partner Discount Banner */}
      {urlReferralCode && (
        <div className="mb-6 p-4 rounded-2xl bg-gradient-to-r from-amber-950/60 via-slate-900 to-amber-950/40 border border-amber-500/40 flex items-center justify-between shadow-lg">
          <div className="flex items-center space-x-3 text-xs text-amber-200">
            <div className="w-8 h-8 rounded-xl bg-amber-500/20 border border-amber-500/30 flex items-center justify-center text-amber-400 shrink-0">
              <Gift className="w-4 h-4" />
            </div>
            <div>
              <p className="font-bold text-white">
                Partner Referral Discount Activated: <span className="font-mono text-amber-400 bg-amber-950/80 px-2 py-0.5 rounded-lg border border-amber-500/30">{urlReferralCode}</span>
              </p>
              <p className="text-slate-300 text-[11px] mt-0.5">
                Fixed 100 BDT off Basic or 150 BDT off Pro at checkout. Business is not eligible for coupon discounts.
              </p>
            </div>
          </div>
          <span className="hidden sm:inline-block px-3 py-1 rounded-xl bg-amber-500/20 text-amber-300 font-bold text-xs uppercase border border-amber-500/30 shrink-0">
            Special Offer
          </span>
        </div>
      )}

      {/* Account Guard / Plan Management Banner */}
      {!isVisitor && <div
        className={`relative isolate overflow-hidden mb-8 p-4 sm:p-5 rounded-3xl border shadow-xl flex flex-col sm:flex-row sm:items-center justify-between gap-4 ${
          isPlanActive
            ? 'bg-[#100b19]/90 border-violet-200/15 text-emerald-200 shadow-[0_18px_50px_rgba(0,0,0,0.42),inset_0_1px_0_rgba(255,255,255,0.1)] before:pointer-events-none before:absolute before:inset-x-8 before:top-0 before:h-px before:bg-gradient-to-r before:from-transparent before:via-violet-200/35 before:to-transparent'
            : isPlanExpired
            ? 'bg-red-950/40 border-red-600/30 text-red-200'
            : 'bg-amber-950/40 border-amber-600/30 text-amber-200'
        }`}
      >
        <div className="flex items-start sm:items-center space-x-3.5">
          <div
            className={`w-10 h-10 rounded-2xl flex items-center justify-center shrink-0 border ${
              isPlanActive
                ? 'bg-emerald-500/20 border-emerald-500/30 text-emerald-400'
                : isPlanExpired
                ? 'bg-red-500/20 border-red-500/30 text-red-400'
                : 'bg-amber-500/20 border-amber-500/30 text-amber-400'
            }`}
          >
            {isPlanActive ? (
              <Zap className="w-5 h-5" />
            ) : (
              <Lock className="w-5 h-5" />
            )}
          </div>
          <div>
            <div className="flex items-center space-x-2">
              <h3 className="text-sm sm:text-base font-bold text-white tracking-tight">
                {isPlanActive
                  ? `Active Plan: ${activePlanTier?.toUpperCase()}`
                  : isPlanExpired
                  ? `${expiredPlanTier?.toUpperCase()} Plan Expired`
                  : 'Account Guard: Subscription Required'}
              </h3>
              <span
                className={`text-[10px] font-mono uppercase px-2 py-0.5 rounded-full font-semibold border ${
                  isPlanActive
                    ? 'bg-emerald-950 text-emerald-400 border-emerald-800/60'
                    : isPlanExpired
                    ? 'bg-red-950 text-red-400 border-red-800/60'
                    : 'bg-red-950 text-red-400 border-red-800/60'
                }`}
              >
                Status: {isPlanExpired ? 'expired' : String(currentUser.subscription_status).trim().toLowerCase()}
              </span>
            </div>
            <p
              className={`text-xs mt-0.5 ${
                isPlanActive
                  ? 'text-emerald-300/80'
                  : 'text-amber-300/80'
              }`}
            >
              {isPlanActive ? (
                <>
                  Logged in as <span className="font-semibold text-white">{currentUser.email}</span>.
                </>
              ) : isPlanExpired ? (
                <>
                  Your {expiredPlanTier?.toUpperCase()} plan{expiryLabel ? ` ended on ${expiryLabel}` : ' has ended'}. Renew it below or choose another plan to restore paid studio access.
                </>
              ) : (
                <>
                  Welcome, <span className="font-semibold text-white">{currentUser.email}</span>! Please select an active plan below to unlock your 24/7 RTMP streaming studio.
                </>
              )}
            </p>
          </div>
        </div>

        <div className="flex items-center space-x-2 self-end sm:self-center">
          {isPlanActive && subscriptionPeriodEnd !== null && remainingPlanSeconds > 0 && (
            <div className="rounded-xl border border-emerald-800/60 bg-emerald-950/50 px-3 py-1.5 text-right">
              <div className="font-mono text-xs font-bold text-emerald-300">{remainingPlanCountdown}</div>
              <div className="text-[10px] text-emerald-400/80">Expires {expiryLabel}</div>
            </div>
          )}
        </div>
      </div>}

      {/* User's Pending Payment Request Status Banner with 1-Hour Live Countdown */}
      {(() => {
        const pendingPayment = myPaymentRequests.find((p) => p.status === 'pending');
        if (!pendingPayment) return null;

        let storedCreatedAt = '';
        try {
          const storedPayment = JSON.parse(window.localStorage.getItem(`streampulse:pending-payment:${currentUser.id}`) || 'null');
          if (storedPayment?.id === pendingPayment.id && typeof storedPayment.created_at === 'string') {
            storedCreatedAt = storedPayment.created_at;
          }
        } catch {}
        const parsedCreatedAt = Date.parse(pendingPayment.created_at || storedCreatedAt);
        const createdMs = Number.isFinite(parsedCreatedAt) ? parsedCreatedAt : now;
        // 60-minute review window
        const deadlineMs = createdMs + 60 * 60 * 1000;
        const remainingSeconds = Math.max(0, Math.floor((deadlineMs - now) / 1000));
        const hours = Math.floor(remainingSeconds / 3600);
        const mins = Math.floor((remainingSeconds % 3600) / 60);
        const secs = remainingSeconds % 60;
        const countdownStr = `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;

        return (
          <div className="mb-8 p-5 rounded-3xl bg-gradient-to-r from-amber-950/60 via-slate-900 to-amber-950/50 border border-amber-500/50 shadow-2xl flex flex-col md:flex-row items-start md:items-center justify-between gap-5 ring-1 ring-amber-500/20">
            <div className="flex items-start sm:items-center space-x-4">
              <div className="w-12 h-12 rounded-2xl bg-amber-500/20 border border-amber-500/40 text-amber-400 flex items-center justify-center shrink-0 shadow-inner">
                <Clock className="w-6 h-6 animate-pulse" />
              </div>
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h4 className="text-sm sm:text-base font-extrabold text-white">Manual Payment Under Review</h4>
                  <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 text-amber-300 font-mono border border-amber-500/30">
                    {pendingPayment.sender_phone ? `Sender: ${pendingPayment.sender_phone}` : `Ref: ${pendingPayment.trx_id}`}
                  </span>
                  <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-300 font-mono border border-emerald-500/30 capitalize">
                    {pendingPayment.payment_method}
                  </span>
                </div>
                <p className="text-xs text-amber-200/90 leading-relaxed">
                  Your manual payment of <strong className="text-white font-mono">{pendingPayment.amount_bdt.toLocaleString()} BDT</strong> for <strong className="text-white uppercase">{pendingPayment.plan_tier} Plan</strong> is in queue. An administrator is actively verifying your receipt. Your account and 24/7 studio will automatically unlock within this timeframe once approved.
                </p>
              </div>
            </div>

            {/* Live 60-Minute Countdown Clock & WhatsApp Support */}
            <div className="flex flex-col sm:flex-row items-start sm:items-center gap-3 w-full md:w-auto shrink-0">
              <div className="px-4 py-2 rounded-2xl bg-slate-950 border border-amber-500/40 text-center shadow-inner">
                <span className="text-[10px] font-bold uppercase tracking-wider text-amber-400 block">
                  Estimated Remaining
                </span>
                <span className="text-lg font-black font-mono text-white tracking-widest">
                  {countdownStr}
                </span>
              </div>
              {whatsappDigits && (
                <a
                  href={`https://wa.me/${whatsappDigits}?text=${encodeURIComponent(`Hello StreamPulse Support, checking on my manual payment status for ${pendingPayment.plan_tier.toUpperCase()} Plan (${pendingPayment.sender_phone ? `Sender: ${pendingPayment.sender_phone}` : `Ref: ${pendingPayment.trx_id}`})`)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-full sm:w-auto flex items-center justify-center space-x-1.5 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs text-white font-bold transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] cursor-pointer shadow-md shadow-emerald-950/60"
                >
                  <MessageCircle className="w-4 h-4" />
                  <span>WhatsApp Support</span>
                </a>
              )}
            </div>
          </div>
        );
      })()}

      {errorMsg && (
        <div className="mb-6 p-4 rounded-2xl bg-red-950/80 border border-red-800 text-red-200 text-xs flex items-center justify-between">
          <span>{errorMsg}</span>
          <button onClick={() => setErrorMsg(null)} className="text-red-400 font-bold ml-2">✕</button>
        </div>
      )}

      {/* Plans Header */}
      <div className="text-center max-w-3xl mx-auto space-y-2 mb-10">
        <h2 className="text-4xl sm:text-5xl font-extrabold text-white tracking-tight">
          Pricing
        </h2>
        <p className="text-sm text-slate-400">
          Choose a plan for your stream slots, video storage, and streaming time.
        </p>
      </div>

      {/* Subscription Plan Cards */}
      <div className="relative mx-auto mb-12 w-full">
        <div className="grid w-full grid-cols-1 gap-5 pt-4 pb-4 md:grid-cols-2 xl:grid-cols-3">
        {plans.filter((plan) => plan.is_active).map((plan) => {
          const planStorageGb = getPlanStorageLimitGb(plan.tier);
          const planWithEnforcedStorage = {
            ...plan,
            storage_limit_gb: planStorageGb,
            price_note: plan.price_note.replace(/\b\d+(?:\.\d+)?\s*GB storage\b/gi, `${planStorageGb} GB storage`),
            features: plan.features.map((feature) => feature.replace(/\b\d+(?:\.\d+)?\s*GB\b/gi, `${planStorageGb} GB`)),
          };
          const style = PLAN_STYLES[plan.tier] || PLAN_STYLES.basic;
          const isCurrentPlan = plan.tier === activePlanTier;
          const isExpiredPlan = plan.tier === expiredPlanTier;
          const displayedOriginalPriceBdt = plan.tier === 'basic' ? 1200 : plan.tier === 'pro' ? 4000 : plan.tier === 'business' ? 8000 : plan.price_bdt;
          const displayedDiscountedPriceBdt = plan.tier === 'basic' ? 800 : plan.tier === 'pro' ? 2680 : plan.tier === 'business' ? 5360 : plan.discounted_price_bdt ?? plan.discounted_price ?? plan.price_bdt;
          return (
            <div key={plan.tier} className={`relative flex min-h-[460px] flex-col justify-between overflow-hidden rounded-[1.75rem] border p-6 shadow-2xl backdrop-blur-xl transition-all duration-200 ${style.card}`}>
              <div className="pointer-events-none absolute inset-x-8 top-0 h-px bg-gradient-to-r from-transparent via-white/25 to-transparent" />
              <div className="space-y-4">
                <div>
                  <span className={`text-xs font-extrabold tracking-wider uppercase ${style.label}`}>{plan.display_name}</span>
                  {plan.price_bdt > 0 && (plan.tier === 'basic' || plan.tier === 'pro' || plan.tier === 'business') && <div className="flex items-center gap-2 mb-1">
                    <span className="text-xs font-semibold text-slate-500 line-through">{displayedOriginalPriceBdt.toLocaleString()} BDT</span>
                    <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 text-[10px] font-extrabold tracking-wide">33% OFF</span>
                  </div>}
                  <div className="flex items-baseline space-x-1"><span className="text-4xl font-extrabold tracking-tight text-white">{plan.tier === 'free' ? 'Free' : `${displayedDiscountedPriceBdt.toLocaleString()} BDT`}</span></div>
                  <p className="text-xs text-slate-400 mt-2">{planWithEnforcedStorage.price_note}</p>
                  <p className="text-[11px] font-semibold text-slate-500 mt-1">
                    {plan.tier === 'free' ? 'Lifetime plan · 60 streamed minutes total' : `${plan.duration_days} ${plan.duration_days === 1 ? 'day' : 'days'} from activation`}
                  </p>
                </div>
                <div className="border-t border-white/10 pt-5 space-y-3 text-xs text-slate-300">
                  {planWithEnforcedStorage.features.map((feature) => (
                    <div key={feature} className="flex items-start gap-3 text-slate-300">
                      <FeatureIcon feature={feature} />
                      <FeatureText feature={feature} />
                    </div>
                  ))}
                </div>
              </div>
              <div className="pt-6">
                <button onClick={isCurrentPlan ? onClose : plan.tier === 'free' ? handleActivateFree : () => handleOpenPaidCheckout(plan.tier)} disabled={isProcessing} className="plan-action-glow w-full py-3.5 px-4 rounded-full text-xs font-bold text-white transition-all duration-200 disabled:opacity-50 cursor-pointer flex items-center justify-center space-x-2">
                  {isProcessing ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                  <span>{isCurrentPlan ? 'Return to Studio' : plan.tier === 'free' ? 'Activate Free Plan' : isExpiredPlan ? `Renew ${displayedDiscountedPriceBdt.toLocaleString()} BDT` : `Pay ${displayedDiscountedPriceBdt.toLocaleString()} BDT`}</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          );
        })}
        </div>
      </div>

      {/* ==================================================================== */}
      {/* Manual Payment Submission Modal (bKash, Nagad & Rocket)              */}
      {/* ==================================================================== */}
      {selectedPlanForPayment && (
        <ManualPaymentModal
          isOpen={!!selectedPlanForPayment}
          onClose={() => setSelectedPlanForPayment(null)}
          currentUser={currentUser}
          planTier={selectedPlanForPayment}
          priceBdt={plans.find((plan) => plan.tier === selectedPlanForPayment)?.discounted_price_bdt ?? plans.find((plan) => plan.tier === selectedPlanForPayment)?.discounted_price ?? plans.find((plan) => plan.tier === selectedPlanForPayment)?.price_bdt ?? 0}
          originalPriceBdt={plans.find((plan) => plan.tier === selectedPlanForPayment)?.price_bdt ?? 0}
          onPlanActivated={onPlanActivated}
          onRequestSignIn={() => {
            setSelectedPlanForPayment(null);
            onRequestSignIn?.();
          }}
          onPaymentSubmitted={(payment) => {
            if (payment.status === 'pending') {
              setMyPaymentRequests((previous) => [payment, ...previous.filter((item) => item.id !== payment.id)]);
              try {
                window.localStorage.setItem(`streampulse:pending-payment:${currentUser.id}`, JSON.stringify({ id: payment.id, created_at: payment.created_at }));
              } catch {}
            }
          }}
          onOpenLegal={onOpenLegal}
        />
      )}


      {/* Local Legal Terms Modal Fallback */}
      <LegalTermsModal
        isOpen={localShowLegal}
        onClose={() => setLocalShowLegal(false)}
        initialTab={localInitialTab}
        initialSectionId={localInitialSection}
      />
    </div>
  );
};
