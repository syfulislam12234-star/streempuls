import React, { useState, useRef, useEffect, useMemo } from 'react';
import {
  CreditCard,
  X,
  Copy,
  Check,
  Upload,
  MessageCircle,
  HelpCircle,
  ShieldCheck,
  Loader2,
  CheckCircle2,
  AlertCircle,
  ImageIcon,
  Trash2,
  ExternalLink,
  Smartphone,
  Clock,
  ArrowRight,
  Tag,
  Gift,
} from 'lucide-react';
import { apiClient, DEFAULT_PLAN_CATALOG, UserProfile, SubscriptionTier, PaymentRequest, PaymentGatewayConfig, ApplyPromoCodeResult } from '../services/apiClient';
import { useRealtimeSync, useConfigInvalidation } from '../context/RealtimeSyncContext';

interface ManualPaymentModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentUser: UserProfile;
  planTier: SubscriptionTier;
  priceBdt: number;
  originalPriceBdt?: number;
  onPaymentSubmitted: (payment: PaymentRequest) => void;
  onPlanActivated?: (user: UserProfile) => void;
  onOpenLegal?: (tab: 'terms' | 'privacy', sectionId?: string) => void;
  onRequestSignIn?: () => void;
}

export const ManualPaymentModal: React.FC<ManualPaymentModalProps> = ({
  isOpen,
  onClose,
  currentUser,
  planTier,
  priceBdt,
  originalPriceBdt,
  onPaymentSubmitted,
  onPlanActivated,
  onOpenLegal,
  onRequestSignIn,
}) => {
  const [paymentMethod, setPaymentMethod] = useState<'bkash' | 'nagad' | 'rocket'>('bkash');
  const [accountType, setAccountType] = useState<'personal' | 'merchant'>('personal');
  const [senderPhone, setSenderPhone] = useState<string>('');
  const [screenshotFile, setScreenshotFile] = useState<File | null>(null);
  const [screenshotPreview, setScreenshotPreview] = useState<string | null>(null);

  // Status State
  const [copiedNumber, setCopiedNumber] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [uploadErrorToast, setUploadErrorToast] = useState<string | null>(null);
  const [submittedPayment, setSubmittedPayment] = useState<PaymentRequest | null>(null);
  const [activatedUser, setActivatedUser] = useState<UserProfile | null>(null);
  const [countdownSeconds, setCountdownSeconds] = useState<number>(3600); // 60-minute countdown

  // Promocode / Referral Discount State
  const [promoCodeInput, setPromoCodeInput] = useState<string>('');
  const [appliedPromo, setAppliedPromo] = useState<ApplyPromoCodeResult | null>(null);
  const [isApplyingPromo, setIsApplyingPromo] = useState<boolean>(false);
  const [promoError, setPromoError] = useState<string | null>(null);
  const [promoSuccessMsg, setPromoSuccessMsg] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const MAX_SCREENSHOT_FILE_BYTES = 20 * 1024 * 1024;
  const ACCEPTED_SCREENSHOT_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

  const fallbackPlan = DEFAULT_PLAN_CATALOG.find((plan) => plan.tier === planTier);
  const basePriceBdt = Number.isFinite(priceBdt) ? priceBdt : fallbackPlan?.discounted_price_bdt ?? fallbackPlan?.price_bdt ?? 0;
  const planOriginalPriceBdt = originalPriceBdt ?? DEFAULT_PLAN_CATALOG.find((plan) => plan.tier === planTier)?.price_bdt ?? basePriceBdt;
  const discountBdt = appliedPromo && planTier !== 'business'
    ? Math.min(appliedPromo.discountBdt, basePriceBdt)
    : 0;
  const finalAmountToPay = Math.max(0, basePriceBdt - discountBdt);
  const totalDiscountBdt = Math.max(0, planOriginalPriceBdt - finalAmountToPay);

  const handleApplyPromo = async (codeOverride?: string) => {
    const rawCode = codeOverride !== undefined ? codeOverride : promoCodeInput;
    const code = rawCode.trim().toUpperCase();
    if (!code) {
      setPromoError('Please enter a promo code');
      return;
    }
    setIsApplyingPromo(true);
    setPromoError(null);
    setPromoSuccessMsg(null);
    try {
      const result = await apiClient.applyPromoCode({
        code,
        planTier,
        buyerUserId: currentUser.id,
      });
      if (result.valid) {
        setAppliedPromo(result);
        const canonicalCode = result.code.trim().toUpperCase();
        setPromoCodeInput(canonicalCode);
        setPromoSuccessMsg(
          `Code applied! ${Number(result.discountPercent ?? 0).toLocaleString(undefined, { maximumFractionDigits: 2 })}% off${result.discountBdt > 0 ? `, saved ${result.discountBdt.toLocaleString()} BDT` : ''}`,
        );
      } else {
        setAppliedPromo(null);
        setPromoError(result.message || 'Promo code is invalid or expired.');
      }
    } catch (err: any) {
      setAppliedPromo(null);
      setPromoError(err.message || 'Failed to apply promo code.');
    } finally {
      setIsApplyingPromo(false);
    }
  };

  const handleRemovePromo = () => {
    setAppliedPromo(null);
    setPromoCodeInput('');
    setPromoError(null);
    setPromoSuccessMsg(null);
  };

  // Auto-detect referral code from URL search parameters on modal open
  useEffect(() => {
    try {
      const urlParams = new URLSearchParams(window.location.search);
      const refCode = urlParams.get('ref') || urlParams.get('promo') || urlParams.get('coupon');
      if (refCode && !appliedPromo) {
        if (planTier === 'business') return;
        setPromoCodeInput(refCode.toUpperCase());
        handleApplyPromo(refCode.toUpperCase());
      }
    } catch {}
  }, []);

  // 60-minute countdown timer effect upon submission
  useEffect(() => {
    if (!submittedPayment) return;
    const createdAtMs = Date.parse(submittedPayment.created_at || '');
    const deadlineMs = Number.isFinite(createdAtMs) ? createdAtMs + 60 * 60 * 1000 : Date.now() + 60 * 60 * 1000;
    const updateCountdown = () => setCountdownSeconds(Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000)));
    updateCountdown();
    const interval = setInterval(() => {
      updateCountdown();
    }, 1000);
    return () => clearInterval(interval);
  }, [submittedPayment]);

  // Real-Time auto-sync & fail-safe background invalidation on modal open
  const { platformSettings } = useRealtimeSync();
  useConfigInvalidation(isOpen, 'payment');

  // Database-driven payment gateway configs (bKash / Nagad / Rocket phone numbers)
  const [gatewayConfigs, setGatewayConfigs] = useState<PaymentGatewayConfig[]>([]);
  const [configsLoading, setConfigsLoading] = useState(false);
  const [gatewayConfigsError, setGatewayConfigsError] = useState<string | null>(null);

  // Fetch live phone numbers from the `payment_gateway_configs` Supabase table
  // whenever the modal is opened, so admin SQL changes take effect instantly.
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    const loadGatewayConfigs = async () => {
      setConfigsLoading(true);
      setGatewayConfigs([]);
      setGatewayConfigsError(null);
      try {
        const configs = await apiClient.getGatewayConfigs();
        if (configs.length === 0) {
          throw new Error('No active payment destinations are configured. Please contact support.');
        }
        if (!cancelled) setGatewayConfigs(configs);
      } catch (err) {
        if (!cancelled) {
          setGatewayConfigsError(
            err instanceof Error
              ? err.message
              : 'Unable to load the current payment destinations. Please try again.',
          );
        }
      } finally {
        if (!cancelled) setConfigsLoading(false);
      }
    };
    loadGatewayConfigs();
    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  // Lookup keyed by "provider_account_type", e.g. "bkash_personal".
  const configMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const config of gatewayConfigs) {
      const provider = String(config.provider || '').trim().toLowerCase();
      const accountType = String(config.account_type || '').trim().toLowerCase();
      const phoneNumber = typeof config.phone_number === 'string' ? config.phone_number.trim() : '';

      if (
        (provider === 'bkash' || provider === 'nagad' || provider === 'rocket')
        && (accountType === 'personal' || accountType === 'merchant')
        && phoneNumber
      ) {
        map[`${provider}_${accountType}`] = phoneNumber;
      }
    }
    return map;
  }, [gatewayConfigs]);

  if (!isOpen) return null;

  // Support contact is supplied by the Supabase-backed platform settings API.
  const WHATSAPP_NUMBER = platformSettings.whatsapp_number;
  const WHATSAPP_DISPLAY = WHATSAPP_NUMBER;

  // `payment_gateway_configs` is the single source of truth for payment numbers.
  const selectedGatewayKey = `${paymentMethod}_${accountType}`;
  const currentAccountNumber = configMap[selectedGatewayKey] ?? '';

  const rawCopyNumber = currentAccountNumber.replace(/[^0-9]/g, '');

  const handleCopyNumber = (num: string) => {
    navigator.clipboard.writeText(num);
    setCopiedNumber(num);
    setTimeout(() => setCopiedNumber(null), 2500);
  };

  const formatCountdown = (totalSecs: number) => {
    const mins = Math.floor(totalSecs / 60);
    const secs = totalSecs % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  };

  const handleFileSelect = (file: File) => {
    if (!file) return;
    if (!ACCEPTED_SCREENSHOT_TYPES.has(file.type)) {
      setErrorMessage('Please select a PNG, JPG, JPEG, WebP, or GIF payment receipt image.');
      return;
    }
    if (file.size === 0 || file.size > MAX_SCREENSHOT_FILE_BYTES) {
      setErrorMessage('Your payment receipt image must be between 1 byte and 20 MB.');
      return;
    }
    setScreenshotFile(file);
    const reader = new FileReader();
    reader.onload = () => {
      setScreenshotPreview(reader.result as string);
    };
    reader.readAsDataURL(file);
    setErrorMessage(null);
    setUploadErrorToast(null);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      handleFileSelect(e.dataTransfer.files[0]);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setUploadErrorToast(null);

    if (!currentAccountNumber) {
      setErrorMessage('The current payment destination is unavailable. Refresh the page or contact support.');
      return;
    }

    if (!screenshotFile) {
      setErrorMessage('A valid payment receipt screenshot is required before you can submit this payment.');
      return;
    }

    setIsSubmitting(true);
    try {
      let uploadedScreenshotUrl: string;
      try {
        uploadedScreenshotUrl = await apiClient.uploadPaymentScreenshot(screenshotFile);
      } catch (error) {
        const detail = error instanceof Error && error.message
          ? error.message
          : 'Unable to upload the receipt image.';
        const message = `Receipt upload failed: ${detail} No payment request was created.`;
        if (/sign-in is missing or expired|authentication required/i.test(detail)) {
          onRequestSignIn?.();
        }
        setErrorMessage(message);
        setUploadErrorToast(message);
        return;
      }

      const res: any = await apiClient.submitManualPayment({
        planTier: planTier as any,
        amountBdt: finalAmountToPay,
        originalPriceBdt: planOriginalPriceBdt,
        discountAmountBdt: totalDiscountBdt,
        paidAmountBdt: finalAmountToPay,
        paymentMethod,
        accountNumber: currentAccountNumber,
        senderPhone: senderPhone.trim() || undefined,
        screenshotUrl: uploadedScreenshotUrl,
        couponCode: appliedPromo?.code.trim().toUpperCase(),
        discountBdt,
      });

      if (!res?.paymentRequest || res.paymentRequest.status !== 'pending') {
        throw new Error('The receipt uploaded, but the payment request was not confirmed as pending. Please contact support before retrying.');
      }
      setSubmittedPayment(res.paymentRequest);
      if (res.updatedUser) {
        setActivatedUser(res.updatedUser);
      }
      onPaymentSubmitted(res.paymentRequest);
      if (res.autoActivated && res.updatedUser && onPlanActivated) {
        // Automatically sync updated user session
        onPlanActivated(res.updatedUser);
      }
    } catch (err: any) {
      const message = err.message || 'Failed to submit payment request. Please check details or reach out on WhatsApp.';
      setErrorMessage(message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const whatsappMessage = encodeURIComponent(
    `Hello StreamPulse Support,\n\nI have submitted a manual payment for StreamPulse 24/7 Live:\n- Plan: ${planTier.toUpperCase()} Plan (${finalAmountToPay} BDT)\n- Payment Method: ${paymentMethod.toUpperCase()} (${accountType})\n- Sender Mobile: ${senderPhone.trim() || '[Receipt Screenshot Attached]'}\n- User Email: ${currentUser.email}\n\nPlease verify and activate my subscription.`
  );
  const whatsappDigits = WHATSAPP_NUMBER.replace(/[^0-9]/g, '');
  const whatsappUrl = whatsappDigits
    ? `https://wa.me/${whatsappDigits}?text=${whatsappMessage}`
    : null;

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-[radial-gradient(ellipse_at_top,rgba(255,255,255,0.055)_0%,rgba(5,6,8,0.96)_38%,#050608_100%)] backdrop-blur-md p-4 overflow-y-auto">
      <div className="checkout-glass-scrollbar relative w-full max-w-xl rounded-3xl border border-x-white/12 border-t-white/25 border-b-white/5 bg-[rgba(16,18,24,0.82)] p-5 sm:p-7 space-y-6 text-slate-100 shadow-[0_24px_80px_rgba(0,0,0,0.7),0_0_36px_rgba(255,255,255,0.04),inset_0_1px_0_rgba(255,255,255,0.18)] backdrop-blur-[20px] [-webkit-backdrop-filter:blur(20px)] my-8 max-h-[92vh] overflow-y-auto">
        {/* Header */}
        <div className="flex items-center justify-between pb-4 border-b border-slate-800">
          <div className="flex items-center space-x-3">
            <div className="w-10 h-10 rounded-2xl bg-white/[0.04] border border-white/10 flex items-center justify-center text-slate-200 shadow-inner">
              <CreditCard className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center space-x-2">
                <span className="text-xs font-bold uppercase tracking-wider text-slate-300">
                  Manual Payment &amp; Approval
                </span>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-800 text-slate-300 border border-slate-700 uppercase">
                  {planTier} Plan
                </span>
              </div>
              <h3 className="text-base sm:text-lg font-extrabold text-white">
                bKash, Nagad &amp; Rocket Subscription Checkout
              </h3>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-white p-2 rounded-xl hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {submittedPayment ? (
          /* ==================================================================== */
          /* AUTONOMOUS SUCCESS / INSTANT ACTIVATION CONFIRMATION VIEW             */
          /* ==================================================================== */
          <div className="space-y-6 py-2 text-center animate-in fade-in zoom-in-95 duration-200">
            <div className="w-16 h-16 rounded-full bg-white/[0.06] border border-white/15 text-white flex items-center justify-center mx-auto shadow-lg shadow-black/30">
              <CheckCircle2 className="w-8 h-8" />
            </div>

            <div className="space-y-2">
              <h4 className="text-xl sm:text-2xl font-bold text-white tracking-tight">
                {submittedPayment.status === 'approved' || activatedUser
                  ? 'Plan Activated Successfully'
                  : 'Payment Submitted for Verification'}
              </h4>
              <p className="text-xs sm:text-sm text-slate-300 max-w-md mx-auto leading-relaxed">
                {submittedPayment.status === 'approved' || activatedUser ? (
                  <>
                    Transaction confirmed. Your{' '}
                    <strong className="text-white uppercase">{planTier} Plan</strong> quotas and multi-destination streaming are now active.
                  </>
                ) : (
                  <>
                    Your transaction details for the <strong className="text-white uppercase">{planTier} Plan</strong> have been recorded and are being verified.
                  </>
                )}
              </p>
            </div>

            {/* Verification Status Banner */}
            <div className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 text-center space-y-1 max-w-md mx-auto">
              <div className="flex items-center justify-center space-x-2 text-slate-200">
                <CheckCircle2 className="w-4 h-4 text-white" />
                <span className="text-xs font-semibold tracking-wide">
                  {submittedPayment.status === 'approved' || activatedUser
                    ? 'Subscription Active'
                    : 'Verification In Progress'}
                </span>
              </div>
              <div className="text-xs text-slate-400">
                Studio quotas updated &middot; Ready for live broadcasting
              </div>
            </div>

            {submittedPayment.status === 'pending' && (
              <div role="timer" aria-live="polite" className="mx-auto max-w-md rounded-2xl border border-white/10 bg-slate-950/60 p-4 text-center shadow-inner">
                <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-300">Estimated Approval Time</span>
                <span className="mt-1 block font-mono text-2xl font-black tracking-widest text-white">{formatCountdown(countdownSeconds)}</span>
                <span className="mt-1 block text-[11px] text-slate-400">Your payment receipt is pending administrator verification.</span>
              </div>
            )}

            <div className="p-4 rounded-2xl bg-slate-950 border border-slate-800 text-left space-y-2.5 text-xs max-w-md mx-auto">
              <div className="flex justify-between items-center pb-2 border-b border-slate-800/80">
                <span className="text-slate-400">Status:</span>
                <span className="px-2.5 py-0.5 rounded-full font-bold bg-white/[0.04] text-slate-200 border border-white/10 flex items-center space-x-1.5">
                  <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
                  <span>
                    {submittedPayment.status === 'approved' || activatedUser
                      ? 'Active & Unlocked'
                      : 'Auto-Syncing'}
                  </span>
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Payment Reference:</span>
                <span className="text-white font-mono font-bold">{submittedPayment.trx_id}</span>
              </div>
              {submittedPayment.sender_phone && (
                <div className="flex justify-between">
                  <span className="text-slate-400">Sender Number:</span>
                  <span className="text-slate-200 font-mono font-bold">{submittedPayment.sender_phone}</span>
                </div>
              )}
              {submittedPayment.screenshot_url && (
                <div className="flex justify-between items-center">
                  <span className="text-slate-400">Payment Proof:</span>
                  <span className="text-slate-200 font-medium flex items-center space-x-1">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Receipt Screenshot Verified</span>
                  </span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-slate-400">Amount:</span>
                <span className="text-white font-bold font-mono">{submittedPayment.amount_bdt.toLocaleString()} BDT</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Payment Channel:</span>
                <span className="text-slate-200 capitalize font-medium">{submittedPayment.payment_method}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Verification:</span>
                <span className="text-slate-200 font-medium">Automated Verification</span>
              </div>
            </div>

            {/* Direct Action Buttons */}
            <div className="pt-2 max-w-md mx-auto space-y-3">
              <button
                type="button"
                onClick={() => {
                  if (activatedUser && onPlanActivated) {
                    onPlanActivated(activatedUser);
                  }
                  onClose();
                }}
                className="w-full py-3.5 px-4 rounded-2xl bg-white text-slate-950 hover:bg-slate-200 font-bold text-xs sm:text-sm flex items-center justify-center space-x-2 transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] shadow-lg shadow-black/40 cursor-pointer"
              >
                <span>Launch 24/7 Live Studio</span>
                <ArrowRight className="w-4 h-4" />
              </button>

              {whatsappUrl && (
                <a
                  href={whatsappUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-full py-2.5 px-4 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-300 text-xs font-semibold flex items-center justify-center space-x-2 transition-colors cursor-pointer"
                >
                  <MessageCircle className="w-3.5 h-3.5 text-slate-300" />
                  <span>WhatsApp Instant Support</span>
                  <ExternalLink className="w-3 h-3 opacity-70" />
                </a>
              )}
            </div>
          </div>
        ) : (
          /* ==================================================================== */
          /* FORM VIEW: INSTRUCTIONS, ACCOUNTS, TRXID & SCREENSHOT                */
          /* ==================================================================== */
          <form noValidate onSubmit={handleSubmit} className="space-y-5">
            {/* 1. Price Summary & Promo Code Application */}
            <div className="rounded-2xl border border-x-white/12 border-t-white/25 border-b-white/5 bg-[rgba(16,18,24,0.72)] p-4 space-y-3 text-xs shadow-[inset_0_1px_0_rgba(255,255,255,0.18),0_10px_28px_rgba(0,0,0,0.28)] backdrop-blur-[20px] [-webkit-backdrop-filter:blur(20px)]">
              <div className="flex justify-between items-center">
                <span className="text-slate-400">Plan Selected:</span>
                <span className="text-white font-extrabold uppercase">{planTier} Plan (30 Days)</span>
              </div>
              <div className="flex justify-between items-center text-slate-300">
                <span>Standard Price:</span>
                <span className="font-mono">
                  {planOriginalPriceBdt > basePriceBdt && <span className="text-slate-500 line-through mr-2">{planOriginalPriceBdt.toLocaleString()} BDT</span>}
                  {basePriceBdt.toLocaleString()} BDT
                </span>
              </div>

              {appliedPromo && (
                <div className="flex justify-between items-center text-slate-200 bg-white/[0.03] border border-white/10 px-3 py-2 rounded-xl text-xs">
                  <div className="flex items-center space-x-1.5 min-w-0">
                    <Tag className="w-3.5 h-3.5 shrink-0 text-slate-200" />
                    <span className="font-mono font-bold">{appliedPromo.code}</span>
                    <span className="text-slate-400">
                      ({Number(appliedPromo.discountPercent ?? 0).toLocaleString(undefined, { maximumFractionDigits: 2 })}% off{discountBdt > 0 ? ` · Saved ${discountBdt.toLocaleString()} BDT` : ' · creator commission applies'})
                    </span>
                  </div>
                  <div className="flex items-center space-x-2 shrink-0">
                    <span className="font-mono font-bold">-{discountBdt.toLocaleString()} BDT</span>
                    <button
                      type="button"
                      onClick={handleRemovePromo}
                      className="text-slate-400 hover:text-red-400 p-0.5 transition-colors cursor-pointer"
                      title="Remove promo code"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              )}

              {/* Promo Code Input Block */}
              {planTier === 'business' && !appliedPromo ? (
                <p className="pt-2 border-t border-slate-800/80 text-[11px] text-slate-400">
                  Business receives no buyer discount. A valid referral code can still credit the creator commission.
                </p>
              ) : !appliedPromo ? (
                <div className="pt-2 border-t border-slate-800/80 space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="text-[11px] font-semibold text-slate-300 flex items-center space-x-1.5">
                      <Gift className="w-3.5 h-3.5 text-slate-300" />
                      <span>Have a Promo Code or Referral?</span>
                    </label>
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="relative flex-1">
                      <input
                        type="text"
                        value={promoCodeInput}
                        disabled={isApplyingPromo}
                        onChange={(e) => {
                          setPromoCodeInput(e.target.value.toUpperCase());
                          if (promoError) setPromoError(null);
                        }}
                        placeholder="e.g. PULSE-PRO-VIP / PULSE-PRO-XXXX"
                        className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-800 text-white font-mono text-xs uppercase placeholder:normal-case placeholder:text-slate-500 focus:border-white/30 focus:outline-none transition-colors"
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleApplyPromo();
                          }
                        }}
                      />
                    </div>
                    <button
                      type="button"
                      disabled={isApplyingPromo || !promoCodeInput.trim()}
                      onClick={() => handleApplyPromo()}
                      className="px-3.5 py-2 rounded-xl bg-white/[0.12] hover:bg-white/[0.18] border border-white/25 hover:border-white/35 shadow-[0_4px_14px_rgba(255,255,255,0.05),inset_0_1px_0_rgba(255,255,255,0.16)] disabled:opacity-40 text-white text-xs font-bold transition-all duration-200 cursor-pointer flex items-center space-x-1.5 shrink-0 backdrop-blur-[18px]"
                    >
                      {isApplyingPromo ? (
                        <>
                          <Loader2 className="w-3 h-3 animate-spin" />
                          <span>Checking...</span>
                        </>
                      ) : (
                        <span>Apply</span>
                      )}
                    </button>
                  </div>
                  {promoError && (
                    <div className="text-[11px] text-red-400 flex items-center space-x-1">
                      <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      <span>{promoError}</span>
                    </div>
                  )}
                  {promoSuccessMsg && (
                    <div className="text-[11px] text-slate-200 flex items-center space-x-1">
                      <Check className="w-3.5 h-3.5 shrink-0" />
                      <span>{promoSuccessMsg}</span>
                    </div>
                  )}
                </div>
              ) : (
                promoSuccessMsg && (
                  <p className="text-[11px] text-slate-200 font-medium">
                    {promoSuccessMsg}
                  </p>
                )
              )}

              <div className="pt-2 border-t border-slate-800 flex justify-between items-center text-sm rounded-xl bg-white/[0.035] px-3 py-2 shadow-[inset_0_1px_0_rgba(255,255,255,0.12)]">
                <span className="text-slate-200 font-bold">Total Payable:</span>
                <div className="text-right">
                  {planOriginalPriceBdt > finalAmountToPay && (
                    <span className="text-xs text-slate-400 line-through mr-2 font-mono">
                      {planOriginalPriceBdt.toLocaleString()} BDT
                    </span>
                  )}
                  <span className="text-white font-black text-lg font-mono">
                    {finalAmountToPay.toLocaleString()} BDT
                  </span>
                </div>
              </div>
            </div>

            {/* 2. Payment Method Selector (bKash vs Nagad vs Rocket) */}
            <div className="space-y-2">
              <label className="text-xs font-bold text-slate-300 block">
                1. Select Payment Channel:
              </label>
              <div className="grid grid-cols-3 gap-2.5 sm:gap-3">
                <button
                  type="button"
                  onClick={() => setPaymentMethod('bkash')}
                  className={`p-3 sm:p-3.5 rounded-2xl border text-left cursor-pointer transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] ${
                    paymentMethod === 'bkash'
                      ? 'bg-white/[0.12] border-white/35 ring-1 ring-white/20 text-white shadow-[0_8px_24px_rgba(255,255,255,0.07),inset_0_1px_0_rgba(255,255,255,0.2)] font-bold backdrop-blur-[18px]'
                      : 'bg-[rgba(16,18,24,0.72)] text-slate-400 border-x-white/10 border-t-white/15 border-b-white/5 shadow-[inset_0_1px_0_rgba(255,255,255,0.1)] backdrop-blur-[18px] hover:border-white/20 hover:text-white'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-slate-100">bKash</span>
                    {paymentMethod === 'bkash' && (
                      <span className="w-2 h-2 rounded-full bg-white" />
                    )}
                  </div>
                  <span className="text-[10px] sm:text-[11px] text-slate-300 block mt-1">Send Money / Pay</span>
                </button>

                <button
                  type="button"
                  onClick={() => setPaymentMethod('nagad')}
                  className={`p-3 sm:p-3.5 rounded-2xl border text-left cursor-pointer transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] ${
                    paymentMethod === 'nagad'
                      ? 'bg-white/[0.12] border-white/35 ring-1 ring-white/20 text-white shadow-[0_8px_24px_rgba(255,255,255,0.07),inset_0_1px_0_rgba(255,255,255,0.2)] font-bold backdrop-blur-[18px]'
                      : 'bg-[rgba(16,18,24,0.72)] text-slate-400 border-x-white/10 border-t-white/15 border-b-white/5 shadow-[inset_0_1px_0_rgba(255,255,255,0.1)] backdrop-blur-[18px] hover:border-white/20 hover:text-white'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-slate-100">Nagad</span>
                    {paymentMethod === 'nagad' && (
                      <span className="w-2 h-2 rounded-full bg-white" />
                    )}
                  </div>
                  <span className="text-[10px] sm:text-[11px] text-slate-300 block mt-1">Send Money / Pay</span>
                </button>

                <button
                  type="button"
                  onClick={() => setPaymentMethod('rocket')}
                  className={`p-3 sm:p-3.5 rounded-2xl border text-left cursor-pointer transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] ${
                    paymentMethod === 'rocket'
                      ? 'bg-white/[0.12] border-white/35 ring-1 ring-white/20 text-white shadow-[0_8px_24px_rgba(255,255,255,0.07),inset_0_1px_0_rgba(255,255,255,0.2)] font-bold backdrop-blur-[18px]'
                      : 'bg-[rgba(16,18,24,0.72)] text-slate-400 border-x-white/10 border-t-white/15 border-b-white/5 shadow-[inset_0_1px_0_rgba(255,255,255,0.1)] backdrop-blur-[18px] hover:border-white/20 hover:text-white'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-slate-100">Rocket</span>
                    {paymentMethod === 'rocket' && (
                      <span className="w-2 h-2 rounded-full bg-white" />
                    )}
                  </div>
                  <span className="text-[10px] sm:text-[11px] text-slate-300 block mt-1">Send Money / Pay</span>
                </button>
              </div>
            </div>

            {/* 3. Account Type (Personal vs Merchant) & Official Numbers */}
            <div className="rounded-2xl border border-x-white/12 border-t-white/25 border-b-white/5 bg-[rgba(16,18,24,0.72)] p-4 space-y-3 shadow-[inset_0_1px_0_rgba(255,255,255,0.18),0_10px_28px_rgba(0,0,0,0.28)] backdrop-blur-[20px] [-webkit-backdrop-filter:blur(20px)]">
              <div className="flex items-center justify-between">
                <label className="text-xs font-bold text-slate-300">
                  2. StreamPulse Official Account Details:
                </label>
                <div className="flex items-center space-x-1 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setAccountType('personal')}
                    className={`px-2.5 py-1 rounded-lg font-semibold transition-colors cursor-pointer ${
                      accountType === 'personal'
                        ? 'bg-white/[0.12] text-white border border-white/35 shadow-[0_4px_14px_rgba(255,255,255,0.06),inset_0_1px_0_rgba(255,255,255,0.18)] backdrop-blur-[18px]'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    Personal (Send Money)
                  </button>
                  <button
                    type="button"
                    onClick={() => setAccountType('merchant')}
                    className={`px-2.5 py-1 rounded-lg font-semibold transition-colors cursor-pointer ${
                      accountType === 'merchant'
                        ? 'bg-white/[0.12] text-white border border-white/35 shadow-[0_4px_14px_rgba(255,255,255,0.06),inset_0_1px_0_rgba(255,255,255,0.18)] backdrop-blur-[18px]'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    Merchant (Payment)
                  </button>
                </div>
              </div>

              {/* Number display box with 1-click copy */}
              <div className="rounded-xl border border-x-white/10 border-t-white/20 border-b-white/5 bg-[rgba(16,18,24,0.72)] p-3.5 flex items-center justify-between shadow-[inset_0_1px_0_rgba(255,255,255,0.12)] backdrop-blur-[18px] [-webkit-backdrop-filter:blur(18px)]">
                <div>
                  <span className="text-[10px] text-slate-400 block uppercase font-medium">
                    {paymentMethod === 'bkash' ? 'bKash' : paymentMethod === 'nagad' ? 'Nagad' : 'Rocket'} {accountType === 'personal' ? 'Personal Number' : 'Merchant Number'}:
                  </span>
                  <span className="text-base sm:text-lg font-black font-mono text-white tracking-wider">
                    {configsLoading ? (
                      <span className="inline-flex items-center gap-2 text-sm text-slate-400 font-sans font-semibold tracking-normal">
                        <Loader2 className="w-4 h-4 animate-spin" />
                        Loading current number…
                      </span>
                    ) : currentAccountNumber || 'Not currently available'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => handleCopyNumber(rawCopyNumber)}
                  disabled={!currentAccountNumber || configsLoading}
                  className="px-3 py-1.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] text-xs font-semibold text-slate-100 border border-white/15 hover:border-white/30 shadow-[inset_0_1px_0_rgba(255,255,255,0.12)] flex items-center space-x-1.5 transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:scale-100 backdrop-blur-[18px]"
                  title={currentAccountNumber ? 'Copy account number' : 'No active account number is available'}
                >
                  {copiedNumber === rawCopyNumber ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-white" />
                      <span className="text-slate-200">Copied!</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      <span>Copy</span>
                    </>
                  )}
                </button>
              </div>

              {gatewayConfigsError && (
                <div className="p-2.5 rounded-xl bg-red-950/40 border border-red-800/60 text-[11px] text-red-200 flex items-start space-x-2">
                  <AlertCircle className="w-3.5 h-3.5 text-red-400 shrink-0 mt-0.5" />
                  <span>{gatewayConfigsError}</span>
                </div>
              )}

              {/* Quick Instructions list */}
              <div className="text-[11px] text-slate-400 space-y-1.5 pt-1 leading-relaxed">
                {paymentMethod === 'rocket' ? (
                  <>
                    <p>
                      &bull; Open your <strong>Rocket App</strong> or dial <strong className="text-slate-200 font-mono">*322#</strong> &rarr; Select{' '}
                      <strong>{accountType === 'personal' ? 'Send Money' : 'Merchant Pay'}</strong>.
                    </p>
                    <p>
                      &bull; Enter number <strong className="text-white font-mono">{currentAccountNumber}</strong> and send exactly{' '}
                      <strong className="text-slate-200 font-mono">{finalAmountToPay} BDT</strong>. Use reference:{' '}
                      <strong className="text-slate-300">{currentUser.email.split('@')[0]}</strong>.
                    </p>
                    <p>&bull; Take a screenshot of the payment confirmation screen or SMS receipt and upload it below.</p>
                  </>
                ) : (
                  <>
                    <p>
                      &bull; Open your <strong>{paymentMethod === 'bkash' ? 'bKash' : 'Nagad'} App</strong> &rarr; Select{' '}
                      <strong>{accountType === 'personal' ? 'Send Money' : 'Make Payment'}</strong>.
                    </p>
                    <p>
                      &bull; Send exactly <strong className="text-slate-200 font-mono">{finalAmountToPay} BDT</strong> to <strong className="text-white font-mono">{currentAccountNumber}</strong>. Use reference:{' '}
                      <strong className="text-slate-300">{currentUser.email.split('@')[0]}</strong>.
                    </p>
                    <p>&bull; Take a screenshot of the successful transfer receipt and upload it below for verification.</p>
                  </>
                )}
              </div>
            </div>

            {/* Streamlined Verification: Screenshot Upload (Primary) & Sender Mobile (Tracking) */}
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <label className="text-xs font-bold text-slate-200 block">
                  3. Payment Verification Proof:
                </label>
                <span className="text-[10px] text-slate-200 font-semibold bg-white/[0.08] border border-white/20 shadow-[inset_0_1px_0_rgba(255,255,255,0.14)] px-2 py-0.5 rounded-full backdrop-blur-[18px]">
                  No TrxID Required
                </span>
              </div>

              {/* 1. Primary Verification: Payment Receipt Screenshot Upload */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-[11px] font-semibold text-slate-300 flex items-center space-x-1.5">
                    <ImageIcon className="w-3.5 h-3.5 text-slate-300" />
                    <span>Payment Receipt Screenshot</span>
                    <span className="text-white font-bold text-[10px] bg-white/[0.1] px-1.5 py-0.5 rounded border border-white/25 shadow-[inset_0_1px_0_rgba(255,255,255,0.16)]">
                      Required
                    </span>
                  </label>
                  {screenshotPreview && (
                    <button
                      type="button"
                      onClick={() => {
                        setScreenshotFile(null);
                        setScreenshotPreview(null);
                        if (fileInputRef.current) fileInputRef.current.value = '';
                      }}
                      className="text-[10px] text-red-400 hover:text-red-300 flex items-center space-x-1 cursor-pointer transition-colors"
                    >
                      <Trash2 className="w-3 h-3" />
                      <span>Remove</span>
                    </button>
                  )}
                </div>

                {screenshotPreview ? (
                  <div className="relative rounded-2xl bg-slate-950 border-2 border-white/15 p-3.5 flex items-center space-x-4 shadow-lg shadow-black/30">
                    <img
                      src={screenshotPreview}
                      alt="Payment receipt screenshot"
                      className="w-16 h-16 sm:w-20 sm:h-20 rounded-xl object-cover border border-white/15 shrink-0"
                    />
                    <div className="min-w-0 flex-1 text-xs space-y-1">
                      <div className="flex items-center space-x-1.5 text-slate-200 font-semibold">
                        <CheckCircle2 className="w-4 h-4 shrink-0" />
                        <span className="truncate">
                          {screenshotFile?.name || 'Payment_Receipt_Screenshot.png'}
                        </span>
                      </div>
                      <span className="text-[11px] text-slate-400 block">
                        {screenshotFile ? `${(screenshotFile.size / 1024).toFixed(1)} KB` : 'Attached proof'} &middot; Ready for instant verification
                      </span>
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        className="text-[11px] text-slate-300 hover:text-white underline font-medium cursor-pointer"
                      >
                        Change / re-upload image
                      </button>
                    </div>
                  </div>
                ) : (
                  <div
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={handleDrop}
                    onClick={() => fileInputRef.current?.click()}
                    className="p-5 rounded-2xl border-2 border-dashed border-white/25 hover:border-white/45 bg-[rgba(16,18,24,0.72)] hover:bg-white/[0.06] shadow-[inset_0_1px_0_rgba(255,255,255,0.18),0_10px_28px_rgba(0,0,0,0.28)] backdrop-blur-[20px] [-webkit-backdrop-filter:blur(20px)] flex flex-col items-center justify-center text-center cursor-pointer transition-all duration-200 space-y-2 group"
                  >
                    <div className="w-12 h-12 rounded-2xl bg-white/[0.04] border border-white/10 flex items-center justify-center text-slate-200 group-hover:scale-105 transition-transform shadow-inner">
                      <Upload className="w-6 h-6" />
                    </div>
                    <div>
                      <span className="text-xs sm:text-sm text-white font-bold block">
                        Click to upload receipt screenshot or drag &amp; drop
                      </span>
                      <span className="text-[11px] text-slate-400 block mt-0.5">
                        Upload your bKash, Nagad, or Rocket confirmation screen or SMS screenshot
                      </span>
                    </div>
                    <span className="text-[10px] text-slate-300 font-medium px-2 py-0.5 rounded-full bg-white/[0.04] border border-white/10">
                      PNG, JPG, JPEG, WebP, or GIF up to 20MB
                    </span>
                  </div>
                )}
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/gif"
                  required
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files && e.target.files[0]) {
                      handleFileSelect(e.target.files[0]);
                    }
                  }}
                />
              </div>

              {/* 2. Secondary Tracking: Sender Mobile Number */}
              <div className="space-y-1.5 pt-1">
                <label className="text-[11px] font-semibold text-slate-300 flex items-center justify-between">
                  <span className="flex items-center space-x-1.5">
                    <Smartphone className="w-3.5 h-3.5 text-slate-400" />
                    <span>Sender Mobile Number</span>
                  </span>
                  <span className="text-slate-400 font-normal text-[10px]">
                    (Optional for payment tracking)
                  </span>
                </label>
                <input
                  type="tel"
                  value={senderPhone}
                  onChange={(e) => setSenderPhone(e.target.value)}
                  placeholder="e.g. 017XXXXXXXX, 018XXXXXXXX, 019XXXXXXXX"
                className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-white font-mono text-xs focus:border-white/30 focus:outline-none transition-colors"
                />
                <p className="text-[10px] text-slate-400">
                  The mobile wallet number you sent the money from. Used to match payments if needed.
                </p>
              </div>
            </div>

            {/* Error Message */}
            {errorMessage && (
              <div role="alert" className="p-3 rounded-xl bg-red-950/40 border border-red-800/60 text-xs text-red-200 flex items-start space-x-2">
                <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                <span>{errorMessage}</span>
              </div>
            )}

            {uploadErrorToast && (
              <div
                role="alert"
                className="fixed bottom-6 right-6 z-[90] flex max-w-sm items-start gap-2 rounded-2xl border border-red-500/60 bg-slate-950/95 px-4 py-3 text-xs text-red-100 shadow-2xl backdrop-blur-md"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                <span>{uploadErrorToast}</span>
                <button
                  type="button"
                  onClick={() => setUploadErrorToast(null)}
                  className="ml-1 shrink-0 text-red-300 transition-colors hover:text-white"
                  aria-label="Dismiss receipt upload error"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            )}

            {/* Submit Action Button */}
            <div className="pt-2 space-y-3">
              <button
                type="submit"
                disabled={isSubmitting || configsLoading || !currentAccountNumber}
                className="w-full py-3.5 px-4 rounded-2xl bg-white text-slate-950 hover:bg-slate-200 font-extrabold text-xs sm:text-sm shadow-xl shadow-black/40 hover:shadow-2xl hover:shadow-white/10 transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] cursor-pointer flex items-center justify-center space-x-2 disabled:opacity-50"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Submitting Payment Proof...</span>
                  </>
                ) : (
                  <>
                    <ShieldCheck className="w-4 h-4" />
                    <span>Submit Payment for Approval ({finalAmountToPay.toLocaleString()} BDT)</span>
                  </>
                )}
              </button>

              {/* Direct WhatsApp Support Button */}
              {whatsappUrl && (
                <div className="pt-1 border-t border-slate-800/80">
                  <a
                    href={whatsappUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="w-full py-2.5 px-3 rounded-xl bg-slate-950 hover:bg-slate-900 border border-white/10 hover:border-white/20 text-slate-300 hover:text-white text-xs font-semibold flex items-center justify-center space-x-2 transition-all duration-300 ease-in-out hover:scale-[1.01] active:scale-[0.99] cursor-pointer"
                  >
                    <MessageCircle className="w-3.5 h-3.5" />
                    <span>Have questions or need fast approval? Contact WhatsApp: {WHATSAPP_DISPLAY}</span>
                    <ExternalLink className="w-3 h-3 opacity-70" />
                  </a>
                </div>
              )}
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
