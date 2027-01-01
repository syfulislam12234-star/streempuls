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
} from 'lucide-react';
import { apiClient, DEFAULT_PLAN_CATALOG, UserProfile, SubscriptionTier, PaymentRequest, PaymentGatewayConfig } from '../services/apiClient';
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

class PaymentSuccessBoundary extends React.Component<
  { children: React.ReactNode; onClose: () => void },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error: Error) {
    console.error('[Payment] Success view failed to render:', error);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div role="alert" className="rounded-3xl border border-amber-300/20 bg-slate-950/80 p-6 text-center text-slate-100">
          <h4 className="text-lg font-bold">Your payment was submitted</h4>
          <p className="mt-2 text-sm text-slate-300">We could not display the confirmation details. Your submission remains recorded and your account status will keep syncing.</p>
          <button type="button" onClick={this.props.onClose} className="mt-5 rounded-xl border border-white/15 bg-white/[0.06] px-4 py-2 text-sm font-semibold hover:bg-white/10">Close and view status</button>
        </div>
      );
    }
    return this.props.children;
  }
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
  const [confettiPieces, setConfettiPieces] = useState<Array<{ id: number; left: number; delay: number; color: string; rotation: number }>>([]);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const MAX_SCREENSHOT_FILE_BYTES = 20 * 1024 * 1024;
  const ACCEPTED_SCREENSHOT_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

  useEffect(() => {
    if (!isOpen) return;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [isOpen]);

  const fallbackPlan = DEFAULT_PLAN_CATALOG.find((plan) => plan.tier === planTier);
  const basePriceBdt = Number.isFinite(priceBdt) ? priceBdt : fallbackPlan?.discounted_price_bdt ?? fallbackPlan?.price_bdt ?? 0;
  const planOriginalPriceBdt = originalPriceBdt ?? DEFAULT_PLAN_CATALOG.find((plan) => plan.tier === planTier)?.price_bdt ?? basePriceBdt;
  const finalAmountToPay = basePriceBdt;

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

  useEffect(() => {
    if (!submittedPayment || submittedPayment.status !== 'pending' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      setConfettiPieces([]);
      return;
    }
    const colors = ['#34d399', '#a78bfa', '#fbbf24', '#fb7185', '#38bdf8'];
    setConfettiPieces(Array.from({ length: 54 }, (_, id) => ({
      id,
      left: 3 + Math.random() * 94,
      delay: Math.random() * 900,
      color: colors[id % colors.length],
      rotation: Math.round(Math.random() * 360),
    })));
    const timer = window.setTimeout(() => setConfettiPieces([]), 5200);
    return () => window.clearTimeout(timer);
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
        discountAmountBdt: Math.max(0, planOriginalPriceBdt - finalAmountToPay),
        paidAmountBdt: finalAmountToPay,
        paymentMethod,
        accountNumber: currentAccountNumber,
        senderPhone: senderPhone.trim() || undefined,
        screenshotUrl: uploadedScreenshotUrl,
      });

      const payment = res?.paymentRequest;
      if (!payment || typeof payment.id !== 'string' || !['pending', 'approved'].includes(payment.status)
        || !Number.isFinite(Number(payment.amount_bdt)) || typeof payment.payment_method !== 'string') {
        throw new Error('The receipt uploaded, but the payment request response was incomplete. Please contact support before retrying.');
      }
      setSubmittedPayment(payment);
      if (payment.status === 'approved' && res.updatedUser) {
        setActivatedUser(res.updatedUser);
      }
      try {
        onPaymentSubmitted(payment);
      } catch (callbackError) {
        console.error('[Payment] Submitted payment could not be synchronized to the parent view:', callbackError);
      }
      if (payment.status === 'approved' && res.updatedUser && onPlanActivated) {
        // Automatically sync updated user session
        onPlanActivated(res.updatedUser);
      }
    } catch (err: unknown) {
      const message = err instanceof Error && err.message
        ? err.message
        : 'Failed to submit payment request. Please check details or reach out on WhatsApp.';
      setErrorMessage(message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const whatsappMessage = encodeURIComponent(
    `Hello StreamPulse Support,\n\nI have submitted a manual payment for StreamPulse 24/7 Live:\n- Plan: ${String(planTier || 'selected').toUpperCase()} Plan (${finalAmountToPay} BDT)\n- Payment Method: ${paymentMethod.toUpperCase()} (${accountType})\n- Sender Mobile: ${senderPhone.trim() || '[Receipt Screenshot Attached]'}\n- User Email: ${currentUser?.email || 'Not available'}\n\nPlease verify and activate my subscription.`
  );
  const whatsappDigits = WHATSAPP_NUMBER.replace(/[^0-9]/g, '');
  const whatsappUrl = whatsappDigits
    ? `https://wa.me/${whatsappDigits}?text=${whatsappMessage}`
    : null;

  return (
    <div className="fixed inset-0 z-[9999] isolate flex items-center justify-center bg-[rgba(4,3,8,0.96)] backdrop-blur-md p-4 overflow-y-auto">
      <div className="checkout-glass-scrollbar relative w-full max-w-3xl rounded-3xl border border-violet-200/15 bg-[linear-gradient(145deg,rgba(20,14,27,0.98),rgba(10,7,15,0.98)_58%,rgba(17,12,23,0.98))] p-4 sm:p-5 space-y-3.5 text-slate-100 shadow-[0_28px_90px_rgba(0,0,0,0.62),inset_0_1px_0_rgba(255,255,255,0.1)] backdrop-blur-[20px] [-webkit-backdrop-filter:blur(20px)] my-4 max-h-[94vh] overflow-y-auto">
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

        {submittedPayment?.id ? (
          /* ==================================================================== */
          /* AUTONOMOUS SUCCESS / INSTANT ACTIVATION CONFIRMATION VIEW             */
          /* ==================================================================== */
          <PaymentSuccessBoundary onClose={onClose}>
          <div className="relative isolate overflow-hidden rounded-3xl border border-violet-200/15 bg-white/[0.025] px-4 py-8 text-center shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_20px_60px_rgba(0,0,0,0.3)] animate-in fade-in zoom-in-95 duration-200 sm:px-8">
            {confettiPieces.length > 0 && <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">{confettiPieces.map((piece) => <span key={piece.id} className="payment-confetti-piece" style={{ left: `${piece.left}%`, top: '-12px', animationDelay: `${piece.delay}ms`, backgroundColor: piece.color, transform: `rotate(${piece.rotation}deg)` }} />)}</div>}
            <div className="relative mx-auto flex h-16 w-16 items-center justify-center rounded-full border border-emerald-300/25 bg-emerald-400/15 text-emerald-300 shadow-[0_0_36px_rgba(52,211,153,0.18)]">
              <CheckCircle2 className="h-8 w-8" />
            </div>

            <div className="space-y-2">
              <h4 className="text-xl sm:text-2xl font-bold text-white tracking-tight">
                {submittedPayment.status === 'approved' || activatedUser
                  ? 'Studio quotas updated - ready for live broadcasting'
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
                    Your transaction details for the <strong className="text-white uppercase">{planTier} Plan</strong> have been recorded and are being verified. Your plan will unlock after approval.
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
                    : 'Payment Pending Approval'}
                </span>
              </div>
              <div className="text-xs text-slate-400">
                {submittedPayment.status === 'approved' || activatedUser
                  ? 'Studio quotas updated · Ready for live broadcasting'
                  : 'Your receipt is queued for administrator approval'}
              </div>
            </div>

            {submittedPayment.status !== 'approved' && !activatedUser && (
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
            <div className="relative pt-2 max-w-md mx-auto space-y-3">
              <button
                type="button"
                onClick={() => {
                  if (submittedPayment.status === 'approved' && activatedUser && onPlanActivated) {
                    onPlanActivated(activatedUser);
                  }
                  onClose();
                }}
                className="w-full py-3.5 px-4 rounded-2xl bg-white text-slate-950 hover:bg-slate-200 font-bold text-xs sm:text-sm flex items-center justify-center space-x-2 transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] shadow-lg shadow-black/40 cursor-pointer"
              >
                <span>{submittedPayment.status === 'approved' ? 'Launch 24/7 Live Studio' : 'Close and View Payment Status'}</span>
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
          </PaymentSuccessBoundary>
        ) : (
          /* ==================================================================== */
          /* FORM VIEW: INSTRUCTIONS, ACCOUNTS, TRXID & SCREENSHOT                */
          /* ==================================================================== */
          <form noValidate onSubmit={handleSubmit} className="space-y-3">
            {/* 1. Compact Plan Price Summary */}
            <div className="grid gap-2 rounded-2xl border border-violet-200/10 bg-white/[0.025] p-3 text-xs shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_10px_28px_rgba(0,0,0,0.24)] backdrop-blur-[18px] sm:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] sm:items-center">
              <div className="flex justify-between items-center">
                <span className="text-slate-400">Plan Selected:</span>
                <span className="text-white font-extrabold uppercase">{planTier} Plan (30 Days)</span>
              </div>
              <div className="flex justify-between items-center gap-2 text-slate-300">
                <span>Standard Price:</span>
                <span className="font-mono">
                  {planOriginalPriceBdt > basePriceBdt && <span className="text-slate-500 line-through mr-2">{planOriginalPriceBdt.toLocaleString()} BDT</span>}
                  {basePriceBdt.toLocaleString()} BDT
                </span>
              </div>

              <div className="flex justify-between items-center gap-2 text-sm rounded-xl border border-white/10 bg-white/[0.035] px-3 py-1.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]">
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
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-300 block">
                1. Select Payment Channel:
              </label>
              <div className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={() => setPaymentMethod('bkash')}
                  className={`px-3 py-2 rounded-xl border text-left cursor-pointer transition-colors ${
                    paymentMethod === 'bkash'
                      ? 'bg-white/[0.12] border-white/35 ring-1 ring-white/20 text-white shadow-[0_8px_24px_rgba(255,255,255,0.07),inset_0_1px_0_rgba(255,255,255,0.2)] font-bold backdrop-blur-[18px]'
                      : 'bg-[rgba(16,18,24,0.72)] text-slate-400 border-x-white/10 border-t-white/15 border-b-white/5 shadow-[inset_0_1px_0_rgba(255,255,255,0.1)] backdrop-blur-[18px] hover:border-white/20 hover:text-white'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-slate-100">bKash</span>
                    {paymentMethod === 'bkash' && (
                      <span className="w-2 h-2 rounded-full bg-white" />
                    )}
                  </div>
                  <span className="text-[10px] text-slate-400 block mt-0.5">Send Money / Pay</span>
                </button>

                <button
                  type="button"
                  onClick={() => setPaymentMethod('nagad')}
                  className={`px-3 py-2 rounded-xl border text-left cursor-pointer transition-colors ${
                    paymentMethod === 'nagad'
                      ? 'bg-white/[0.12] border-white/35 ring-1 ring-white/20 text-white shadow-[0_8px_24px_rgba(255,255,255,0.07),inset_0_1px_0_rgba(255,255,255,0.2)] font-bold backdrop-blur-[18px]'
                      : 'bg-[rgba(16,18,24,0.72)] text-slate-400 border-x-white/10 border-t-white/15 border-b-white/5 shadow-[inset_0_1px_0_rgba(255,255,255,0.1)] backdrop-blur-[18px] hover:border-white/20 hover:text-white'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-slate-100">Nagad</span>
                    {paymentMethod === 'nagad' && (
                      <span className="w-2 h-2 rounded-full bg-white" />
                    )}
                  </div>
                  <span className="text-[10px] text-slate-400 block mt-0.5">Send Money / Pay</span>
                </button>

                <button
                  type="button"
                  onClick={() => setPaymentMethod('rocket')}
                  className={`px-3 py-2 rounded-xl border text-left cursor-pointer transition-colors ${
                    paymentMethod === 'rocket'
                      ? 'bg-white/[0.12] border-white/35 ring-1 ring-white/20 text-white shadow-[0_8px_24px_rgba(255,255,255,0.07),inset_0_1px_0_rgba(255,255,255,0.2)] font-bold backdrop-blur-[18px]'
                      : 'bg-[rgba(16,18,24,0.72)] text-slate-400 border-x-white/10 border-t-white/15 border-b-white/5 shadow-[inset_0_1px_0_rgba(255,255,255,0.1)] backdrop-blur-[18px] hover:border-white/20 hover:text-white'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-slate-100">Rocket</span>
                    {paymentMethod === 'rocket' && (
                      <span className="w-2 h-2 rounded-full bg-white" />
                    )}
                  </div>
                  <span className="text-[10px] text-slate-400 block mt-0.5">Send Money / Pay</span>
                </button>
              </div>
            </div>

            {/* 3. Account Type (Personal vs Merchant) & Official Numbers */}
            <div className="rounded-2xl border border-violet-200/10 bg-white/[0.025] p-3 space-y-2 shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_10px_28px_rgba(0,0,0,0.24)] backdrop-blur-[18px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="hidden sm:block text-[11px] font-bold text-slate-300">
                  2. StreamPulse Official Account Details:
                </label>
                <div className="flex items-center rounded-xl border border-white/10 bg-black/20 p-0.5 text-[10px]">
                  <button
                    type="button"
                    onClick={() => setAccountType('personal')}
                    className={`px-2.5 py-1 rounded-lg font-semibold transition-colors cursor-pointer whitespace-nowrap ${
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
                    className={`px-2.5 py-1 rounded-lg font-semibold transition-colors cursor-pointer whitespace-nowrap ${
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
              <div className="rounded-xl border border-white/10 bg-black/20 px-3 py-2 flex items-center justify-between gap-3 shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]">
                <div className="min-w-0">
                  <span className="text-[10px] text-slate-400 block uppercase font-medium">
                    {paymentMethod === 'bkash' ? 'bKash' : paymentMethod === 'nagad' ? 'Nagad' : 'Rocket'} {accountType === 'personal' ? 'Personal Number' : 'Merchant Number'}:
                  </span>
                  <span className="block truncate text-sm sm:text-base font-black font-mono text-white tracking-wider">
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
                  className="shrink-0 px-3 py-1.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] text-xs font-semibold text-slate-100 border border-white/15 hover:border-white/30 shadow-[inset_0_1px_0_rgba(255,255,255,0.12)] flex items-center space-x-1.5 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed backdrop-blur-[18px]"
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
              <div className="text-[10px] text-slate-400 leading-relaxed">
                {paymentMethod === 'rocket' ? (
                  <p>Open Rocket or dial <strong className="text-slate-200 font-mono">*322#</strong>, choose {accountType === 'personal' ? 'Send Money' : 'Merchant Pay'}, send <strong className="text-white font-mono">{finalAmountToPay} BDT</strong> to <strong className="text-white font-mono">{currentAccountNumber}</strong>, and use reference <strong className="text-slate-300">{currentUser.email.split('@')[0]}</strong>. Upload the payment confirmation.</p>
                ) : (
                  <p>Open {paymentMethod === 'bkash' ? 'bKash' : 'Nagad'}, choose {accountType === 'personal' ? 'Send Money' : 'Make Payment'}, send <strong className="text-slate-200 font-mono">{finalAmountToPay} BDT</strong> to <strong className="text-white font-mono">{currentAccountNumber}</strong>, and use reference <strong className="text-slate-300">{currentUser.email.split('@')[0]}</strong>. Upload the payment receipt.</p>
                )}
              </div>
            </div>

            {/* Streamlined Verification: Screenshot Upload (Primary) & Sender Mobile (Tracking) */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <label className="text-xs font-bold text-slate-200 block">
                  3. Payment Verification Proof:
                </label>
                <span className="text-[10px] text-slate-200 font-semibold bg-white/[0.08] border border-white/20 shadow-[inset_0_1px_0_rgba(255,255,255,0.14)] px-2 py-0.5 rounded-full backdrop-blur-[18px]">
                  No TrxID Required
                </span>
              </div>

              {/* 1. Primary Verification: Payment Receipt Screenshot Upload */}
              <div className="space-y-1.5">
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
                    className="min-h-16 px-3 py-2 rounded-xl border border-dashed border-violet-200/20 hover:border-violet-200/40 bg-white/[0.025] hover:bg-white/[0.05] flex items-center justify-center gap-3 text-left cursor-pointer transition-colors group"
                  >
                    <div className="w-9 h-9 rounded-xl bg-white/[0.04] border border-white/10 flex items-center justify-center text-slate-200 shrink-0 shadow-inner">
                      <Upload className="w-4 h-4" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <span className="text-xs text-white font-bold block">
                        Click to upload receipt screenshot or drag &amp; drop
                      </span>
                      <span className="text-[10px] text-slate-400 block mt-0.5">
                        Upload your bKash, Nagad, or Rocket confirmation screen or SMS screenshot
                      </span>
                    </div>
                    <span className="hidden sm:inline text-[10px] text-slate-300 font-medium px-2 py-0.5 rounded-full bg-white/[0.04] border border-white/10 whitespace-nowrap">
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
              <div className="pt-1 space-y-2">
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
