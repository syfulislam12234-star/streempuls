/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Navbar } from './components/Navbar';
import { Sidebar } from './components/Sidebar';
import { StreamingDashboard } from './components/StreamingDashboard';
import { countConfirmedLiveStreams } from './components/liveStreamStatus';
import { VideoStore } from './components/VideoStore';
import { GameStore } from './components/GameStore';
import { PlanSelectionScreen } from './components/PlanSelectionScreen';
import { AuthModal } from './components/AuthModal';
import { NotificationsCenterModal } from './components/NotificationsCenterModal';
import { LegalTermsModal } from './components/LegalTermsModal';
import { TutorialsModal } from './components/TutorialsModal';
import { GmailManagerModal } from './components/GmailManagerModal';
import { UserReferralPortal } from './components/UserReferralPortal';
import { apiClient, getSubscriptionPeriodEnd, hasActiveSubscription, subscribeToCurrentUserProfile, UserProfile } from './services/apiClient';
import { Loader2, X, CreditCard, Volume2, Youtube, Facebook, Send, MessageCircle, Radio, ArrowRight, Check, BookOpen, Building2, Headphones, Sparkles, Video, Cloud, Wallet } from 'lucide-react';
import { RealtimeSyncProvider, useRealtimeSync } from './context/RealtimeSyncContext';

type AuthMode = 'login' | 'register';

/**
 * Custom hook that plays a subtle, pleasant notification chime
 * whenever RealtimeSyncProvider receives a new broadcast notice.
 */
export function useBroadcastNoticeSound(broadcastNotice: string | null) {
  const previousNoticeRef = useRef<string | null>(null);

  const playSubtleChime = useCallback(() => {
    try {
      const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioContextClass) return;
      const ctx = new AudioContextClass();

      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }

      const now = ctx.currentTime;

      // Primary tone: warm sine wave at 587.33 Hz (D5)
      const osc1 = ctx.createOscillator();
      const gain1 = ctx.createGain();
      osc1.type = 'sine';
      osc1.frequency.setValueAtTime(587.33, now);

      gain1.gain.setValueAtTime(0, now);
      gain1.gain.linearRampToValueAtTime(0.06, now + 0.02);
      gain1.gain.exponentialRampToValueAtTime(0.0001, now + 0.3);

      osc1.connect(gain1);
      gain1.connect(ctx.destination);

      // Secondary tone: bright, pleasant chime harmonic at 880 Hz (A5)
      const osc2 = ctx.createOscillator();
      const gain2 = ctx.createGain();
      osc2.type = 'sine';
      osc2.frequency.setValueAtTime(880, now + 0.08);

      gain2.gain.setValueAtTime(0, now + 0.08);
      gain2.gain.linearRampToValueAtTime(0.07, now + 0.1);
      gain2.gain.exponentialRampToValueAtTime(0.0001, now + 0.45);

      osc2.connect(gain2);
      gain2.connect(ctx.destination);

      osc1.start(now);
      osc1.stop(now + 0.32);
      osc2.start(now + 0.08);
      osc2.stop(now + 0.48);

      // Clean up audio context resources
      setTimeout(() => {
        try {
          ctx.close();
        } catch {}
      }, 600);
    } catch (e) {
      // Audio playback fails silently if browser policy blocks autoplay before interaction
      console.debug('[RealtimeSync Audio] Chime skipped:', e);
    }
  }, []);

  useEffect(() => {
    // Only trigger when a new, non-empty notice arrives that is different from previous
    if (broadcastNotice && broadcastNotice.trim() !== '' && broadcastNotice !== previousNoticeRef.current) {
      playSubtleChime();
    }
    previousNoticeRef.current = broadcastNotice;
  }, [broadcastNotice, playSubtleChime]);
}

function MainApp() {
  const { broadcastNotice, platformSettings } = useRealtimeSync();

  // Play subtle notification sound when RealtimeSyncProvider receives a new broadcast notice
  useBroadcastNoticeSound(broadcastNotice);

  const [currentUser, setCurrentUser] = useState<UserProfile | null>(null);
  const [subscriptionCheckNow, setSubscriptionCheckNow] = useState(() => Date.now());
  const [isLoadingUser, setIsLoadingUser] = useState<boolean>(true);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState<boolean>(false);
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState<boolean>(false);
  const [activeStreamsCount, setActiveStreamsCount] = useState<number>(0);
  const liveCountRequestRef = useRef(0);
  const [unreadNotificationsCount, setUnreadNotificationsCount] = useState<number>(0);
  const [isCreateModalOpen, setIsCreateModalOpen] = useState<boolean>(false);
  const [isPlanModalOpen, setIsPlanModalOpen] = useState<boolean>(false);
  const [currentView, setCurrentView] = useState<'studio' | 'video-store' | 'game-store'>(() => window.location.pathname === '/video-store' ? 'video-store' : window.location.pathname === '/game-store' ? 'game-store' : 'studio');
  const [isReferralModalOpen, setIsReferralModalOpen] = useState<boolean>(false);
  const [isAuthModalOpen, setIsAuthModalOpen] = useState<boolean>(false);
  const [authModalMode, setAuthModalMode] = useState<AuthMode>('login');
  const [landingEmail, setLandingEmail] = useState('');
  const [isCommunityOpen, setIsCommunityOpen] = useState(false);
  const [isFeaturesOpen, setIsFeaturesOpen] = useState(false);
  const [isCompanyOpen, setIsCompanyOpen] = useState(false);
  const [isNotificationsModalOpen, setIsNotificationsModalOpen] = useState<boolean>(false);
  const [isTutorialsModalOpen, setIsTutorialsModalOpen] = useState<boolean>(false);
  const [isGmailModalOpen, setIsGmailModalOpen] = useState<boolean>(false);
  const [isLegalModalOpen, setIsLegalModalOpen] = useState<boolean>(false);
  const [legalInitialTab, setLegalInitialTab] = useState<'terms' | 'privacy'>('terms');
  const [legalInitialSection, setLegalInitialSection] = useState<string | undefined>(undefined);
  const isPlanActive = hasActiveSubscription(currentUser, subscriptionCheckNow);

  const whatsappDigits = platformSettings.whatsapp_number.replace(/[^0-9]/g, '');
  const platformLinks = [
    { label: 'YouTube', url: platformSettings.youtube_url, Icon: Youtube, iconClassName: 'text-red-400' },
    { label: 'Facebook', url: platformSettings.facebook_url, Icon: Facebook, iconClassName: 'text-blue-400' },
    { label: 'Telegram', url: platformSettings.telegram_url, Icon: Send, iconClassName: 'text-sky-400' },
    ...(whatsappDigits
      ? [{ label: `WhatsApp: ${platformSettings.whatsapp_number}`, url: `https://wa.me/${whatsappDigits}`, Icon: MessageCircle, iconClassName: 'text-emerald-400' }]
      : []),
  ].filter((link) => Boolean(link.url));

  const handleNavigateToVideoStore = () => {
    setCurrentView('video-store');
    if (window.location.pathname !== '/video-store') window.history.pushState({}, '', '/video-store');
    setIsPlanModalOpen(false);
  };

  const handleNavigateToGameStore = () => {
    setCurrentView('game-store');
    if (window.location.pathname !== '/game-store') window.history.pushState({}, '', '/game-store');
    setIsPlanModalOpen(false);
  };

  useEffect(() => {
    const onPopState = () => setCurrentView(window.location.pathname === '/video-store' ? 'video-store' : window.location.pathname === '/game-store' ? 'game-store' : 'studio');
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const handleOpenLegal = (tab?: 'terms' | 'privacy', sectionId?: string) => {
    setLegalInitialTab(tab || 'terms');
    setLegalInitialSection(sectionId);
    setIsLegalModalOpen(true);
  };

  // 1. Fetch current authenticated user session on mount
  const refreshUser = useCallback(async () => {
    try {
      const user = await apiClient.getCurrentUser();
      setCurrentUser(user);
    } catch (e) {
      console.warn('[StreamPulse Auth] Error fetching current user:', e);
      setCurrentUser(null);
    } finally {
      setIsLoadingUser(false);
    }
  }, []);

  useEffect(() => {
    refreshUser();
  }, [refreshUser]);

  useEffect(() => {
    if (!currentUser?.id) {
      setActiveStreamsCount(0);
      setUnreadNotificationsCount(0);
    }
  }, [currentUser?.id]);

  const openAuthModal = (mode: AuthMode = 'login') => {
    setLandingEmail('');
    setAuthModalMode(mode);
    setIsAuthModalOpen(true);
  };

  const openPlansAndBilling = () => {
    setIsCommunityOpen(false);
    setIsNotificationsModalOpen(false);
    setIsGmailModalOpen(false);
    setIsLegalModalOpen(false);
    setIsFeaturesOpen(false);
    setIsCompanyOpen(false);
    setIsTutorialsModalOpen(false);
    setIsPlanModalOpen(true);
  };

  const closeDashboardInfoOverlays = () => {
    setIsFeaturesOpen(false);
    setIsCompanyOpen(false);
    setIsCommunityOpen(false);
  };

  const openDashboardInfo = (dialog: 'features' | 'company' | 'community') => {
    setIsPlanModalOpen(false);
    setIsTutorialsModalOpen(false);
    setIsReferralModalOpen(false);
    setIsNotificationsModalOpen(false);
    setIsGmailModalOpen(false);
    setIsLegalModalOpen(false);
    closeDashboardInfoOverlays();
    if (dialog === 'features') setIsFeaturesOpen(true);
    if (dialog === 'company') setIsCompanyOpen(true);
    if (dialog === 'community') setIsCommunityOpen(true);
  };

  const openDashboardResources = () => {
    setIsPlanModalOpen(false);
    setIsFeaturesOpen(false);
    setIsCompanyOpen(false);
    setIsCommunityOpen(false);
    setIsReferralModalOpen(false);
    setIsNotificationsModalOpen(false);
    setIsGmailModalOpen(false);
    setIsLegalModalOpen(false);
    setIsTutorialsModalOpen(true);
  };

  const handleNavigateToStudio = () => {
    setCurrentView('studio');
    if (window.location.pathname !== '/') window.history.pushState({}, '', '/');
    setIsPlanModalOpen(false);
  };

  const openLandingSignup = () => {
    if (!landingEmail.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(landingEmail.trim())) return;
    setAuthModalMode('register');
    setIsAuthModalOpen(true);
  };

  const scrollToLandingSection = (sectionId: string) => {
    document.getElementById(sectionId)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  // Re-evaluate the guard exactly when the current billing period ends, even
  // if the expiry worker has not yet written an `expired` status to the row.
  useEffect(() => {
    const periodEnd = getSubscriptionPeriodEnd(currentUser);
    if (periodEnd === null || periodEnd <= subscriptionCheckNow) return;

    const maxTimerDelay = 2_147_483_647;
    const timer = window.setTimeout(
      () => setSubscriptionCheckNow(Date.now()),
      Math.min(periodEnd - subscriptionCheckNow + 25, maxTimerDelay),
    );
    return () => window.clearTimeout(timer);
  }, [
    currentUser?.id,
    currentUser?.current_period_end,
    currentUser?.expires_at,
    currentUser?.paid_plan_expires_at,
    subscriptionCheckNow,
  ]);

  // Keep the account guard bound to the current `profiles` row instead of the
  // auth token's user metadata. A payment approval updates the layout as soon
  // as Supabase emits the profile event; a short locked-state poll is retained
  // for projects where Realtime has not yet been enabled for `profiles`.
  useEffect(() => {
    if (!currentUser?.id) return;

    let isMounted = true;
    const refreshLatestUser = async () => {
      const latestUser = await apiClient.getCurrentUser();
      if (isMounted && latestUser?.id === currentUser.id) setCurrentUser(latestUser);
    };
    const onForeground = () => {
      if (document.visibilityState === 'visible') void refreshLatestUser();
    };
    const unsubscribe = subscribeToCurrentUserProfile(currentUser.id, (latestUser) => {
      if (isMounted) setCurrentUser(latestUser);
    });
    const lockedProfilePoll = isPlanActive
      ? undefined
      : window.setInterval(() => void refreshLatestUser(), 5000);

    window.addEventListener('focus', onForeground);
    document.addEventListener('visibilitychange', onForeground);
    return () => {
      isMounted = false;
      unsubscribe();
      if (lockedProfilePoll) window.clearInterval(lockedProfilePoll);
      window.removeEventListener('focus', onForeground);
      document.removeEventListener('visibilitychange', onForeground);
    };
  }, [
    currentUser?.id,
    currentUser?.plan_tier,
    currentUser?.subscription_tier,
    currentUser?.subscription_status,
    currentUser?.status,
    isPlanActive,
  ]);

  // 2. Sync live streams count from real backend
  useEffect(() => {
    liveCountRequestRef.current++;
    const fetchStreamCount = async () => {
      const requestId = ++liveCountRequestRef.current;
      if (!currentUser?.id) return;
      try {
        const streams = await apiClient.getStreams();
        if (requestId === liveCountRequestRef.current && Array.isArray(streams)) {
          const liveCount = countConfirmedLiveStreams(streams);
          setActiveStreamsCount((current) => current === liveCount ? current : liveCount);
        }
      } catch (e) {
        // Graceful handling
      }
    };

    if (!currentUser?.id) return;
    fetchStreamCount();
    const intervalId = setInterval(fetchStreamCount, 4000);
    return () => clearInterval(intervalId);
  }, [currentUser?.id]);

  // 3. Poll notifications unread count
  useEffect(() => {
    if (!currentUser?.id) return;
    const fetchUnread = async () => {
      try {
        const notifData = await apiClient.getNotifications(currentUser.id);
        setUnreadNotificationsCount(notifData.unreadCount);
      } catch (e) {}
    };
    fetchUnread();
    const interval = setInterval(fetchUnread, 10000);
    return () => clearInterval(interval);
  }, [currentUser?.id]);

  // Logout handler
  const handleLogout = async () => {
    await apiClient.logoutUser();
    setCurrentUser(null);
    setIsPlanModalOpen(false);
    setIsMobileSidebarOpen(false);
    openAuthModal('login');
  };

  return (
    <div className={`min-h-screen text-slate-100 font-sans selection:bg-violet-500/40 selection:text-white ${!currentUser && currentView === 'studio' ? 'bg-[#07040c]' : 'authenticated-shell bg-slate-950 flex'}`}>
      {!currentUser && currentView === 'studio' ? (
        <div className="landing-shell relative min-h-screen overflow-hidden bg-[#07040c] text-white">
          <div aria-hidden="true" className="landing-beam landing-beam-left" />
          <div aria-hidden="true" className="landing-beam landing-beam-right" />
          <nav className="landing-nav fixed left-1/2 top-5 z-40 flex w-[min(94vw,760px)] -translate-x-1/2 items-center justify-between gap-2 rounded-full border border-white/10 bg-white/[0.045] px-3 py-2 shadow-[0_12px_40px_rgba(0,0,0,0.35),inset_0_1px_0_rgba(255,255,255,0.08)] backdrop-blur-[18px] sm:px-4">
            <button type="button" onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })} className="flex shrink-0 items-center gap-2 text-sm font-semibold tracking-tight text-white hover:text-violet-200">
              <span className="flex h-8 w-8 items-center justify-center rounded-full bg-violet-500/15 text-violet-300 shadow-[0_0_20px_rgba(168,85,247,0.3)]"><Radio className="h-4 w-4" /></span>
              <span className="hidden sm:inline">StreamPulse</span>
            </button>
            <div className="flex min-w-0 items-center justify-center gap-1 overflow-x-auto text-[11px] text-slate-300 sm:gap-2 sm:text-xs">
              <button type="button" onClick={() => currentUser ? handleNavigateToStudio() : openAuthModal('login')} className="whitespace-nowrap rounded-full border border-violet-300/20 bg-violet-400/[0.07] px-2.5 py-2 font-medium text-violet-100 transition hover:border-violet-300/40 hover:bg-violet-400/15 sm:px-3">Live Studio</button>
              <button type="button" onClick={() => scrollToLandingSection('features')} className="whitespace-nowrap rounded-full px-2 py-2 hover:text-white sm:px-3">Features</button>
              <button type="button" onClick={() => scrollToLandingSection('resources')} className="whitespace-nowrap rounded-full px-2 py-2 hover:text-white sm:px-3">Resources</button>
              <button type="button" onClick={() => scrollToLandingSection('company')} className="whitespace-nowrap rounded-full px-2 py-2 hover:text-white sm:px-3">Company</button>
              <button type="button" onClick={() => scrollToLandingSection('pricing')} className="whitespace-nowrap rounded-full px-2 py-2 hover:text-white sm:px-3">Pricing</button>
            </div>
            <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
              <button type="button" onClick={() => setIsCommunityOpen(true)} className="rounded-full border border-violet-300/25 bg-white/[0.04] px-3 py-2 text-[11px] font-medium text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] transition hover:border-violet-300/50 hover:bg-violet-400/10 sm:px-4 sm:text-xs">Contact</button>
              {currentUser ? (
                <button type="button" onClick={handleNavigateToStudio} className="rounded-full border border-violet-300/35 bg-violet-500/15 px-3 py-2 text-[11px] font-semibold text-violet-100 shadow-[inset_0_1px_0_rgba(255,255,255,0.12)] transition hover:bg-violet-400/25 sm:px-4 sm:text-xs">Dashboard</button>
              ) : (
                <button type="button" onClick={() => openAuthModal('register')} className="rounded-full border border-violet-300/35 bg-gradient-to-r from-violet-500/25 to-purple-500/20 px-3 py-2 text-[11px] font-semibold text-white shadow-[0_4px_18px_rgba(139,92,246,0.18),inset_0_1px_0_rgba(255,255,255,0.14)] transition hover:border-violet-300/55 hover:from-violet-500/35 hover:to-purple-500/30 sm:px-4 sm:text-xs">Sign Up</button>
              )}
            </div>
          </nav>

          <main>
            <section className="relative z-10 mx-auto flex min-h-[760px] max-w-6xl flex-col items-center justify-center px-5 pb-24 pt-32 text-center sm:min-h-[820px] sm:pt-28">
              <div className="relative z-10 flex items-center gap-2 rounded-full border border-violet-300/15 bg-white/[0.035] px-3.5 py-2 text-[11px] text-violet-100/90 shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] backdrop-blur-xl sm:text-xs"><span className="h-2 w-2 animate-pulse rounded-full bg-violet-400 shadow-[0_0_14px_5px_rgba(168,85,247,0.5)]" />3-Day Free Trial <span className="text-violet-300/60">•</span> Direct RTMP</div>
              <h1 className="relative z-10 mt-7 max-w-4xl text-5xl font-semibold leading-[0.98] tracking-[-0.055em] text-white sm:text-7xl lg:text-[5.5rem]">Your Channel. Always Live.<br /><span className="text-white">One Seamless Hub.</span></h1>
              <p className="relative z-10 mt-6 max-w-2xl text-sm leading-7 text-slate-300 sm:text-base">Run 24/7 YouTube live streams with direct RTMP keys—no heavy GPU, no OAuth friction, just upload and go live.</p>
              <form onSubmit={(event) => { event.preventDefault(); openLandingSignup(); }} className="relative z-10 mt-8 flex w-full max-w-xl flex-col gap-2 rounded-full border border-white/10 bg-white/[0.045] p-2 shadow-[0_18px_50px_rgba(0,0,0,0.4),inset_0_1px_0_rgba(255,255,255,0.1)] backdrop-blur-[18px] sm:flex-row sm:items-center sm:pl-5">
                <input type="email" required value={landingEmail} onChange={(event) => setLandingEmail(event.target.value)} placeholder="Enter your email to start..." className="min-w-0 flex-1 bg-transparent px-3 py-3 text-sm text-white outline-none placeholder:text-slate-500 sm:px-0" aria-label="Email address to start free trial" />
                <button type="submit" className="flex shrink-0 items-center justify-center gap-2 rounded-full bg-gradient-to-r from-violet-500 to-purple-500 px-6 py-3 text-sm font-semibold text-white shadow-[0_6px_22px_rgba(168,85,247,0.32),inset_0_1px_0_rgba(255,255,255,0.28)] transition hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-300">Start Free Trial<ArrowRight className="h-4 w-4" /></button>
              </form>
              <p className="relative z-10 mt-5 text-xs text-slate-400 sm:text-sm">Trusted by creators running non-stop music, lofi &amp; live streams.</p>
              <div className="relative z-10 mt-20 w-full max-w-4xl border-t border-white/[0.08] pt-5">
                <p className="mb-4 text-[11px] text-slate-400 sm:text-xs">Built for creators. Powered by reliable cloud streaming.</p>
                <div className="flex flex-wrap items-center justify-center gap-x-7 gap-y-3 text-[10px] font-medium uppercase tracking-[0.16em] text-slate-500 sm:gap-x-10"><span className="inline-flex items-center gap-2"><Radio className="h-3.5 w-3.5 text-violet-300" />Direct RTMP</span><span className="inline-flex items-center gap-2"><Check className="h-3.5 w-3.5 text-violet-300" />24/7 Uptime</span><span className="inline-flex items-center gap-2"><Cloud className="h-3.5 w-3.5 text-violet-300" />FFmpeg Cloud</span><span className="inline-flex items-center gap-2"><Wallet className="h-3.5 w-3.5 text-violet-300" />bKash &amp; Nagad</span><span className="inline-flex items-center gap-2"><Sparkles className="h-3.5 w-3.5 text-violet-300" />Instant Setup</span></div>
              </div>
            </section>

            <section id="features" className="landing-section mx-auto max-w-6xl scroll-mt-28 px-5 py-20 sm:px-8">
              <div className="mb-8 text-center"><p className="text-xs font-medium uppercase tracking-[0.22em] text-violet-300">Made for always-on creators</p><h2 className="mt-3 text-3xl font-semibold tracking-tight text-white sm:text-4xl">Everything your stream needs.</h2></div>
              <div className="grid gap-4 md:grid-cols-3">{[{ icon: Radio, title: 'Direct RTMP Keys', text: 'Connect your YouTube stream key directly—no OAuth setup or extra complexity.' }, { icon: Video, title: '24/7 Automated Streaming', text: 'Upload your video once and let cloud streaming keep your channel live.' }, { icon: Wallet, title: 'Local bKash/Nagad Billing', text: 'Choose clear plans and pay through familiar local payment channels.' }].map(({ icon: Icon, title, text }) => <article key={title} className="rounded-3xl border border-white/10 bg-white/[0.035] p-6 shadow-[inset_0_1px_0_rgba(255,255,255,0.1),0_18px_38px_rgba(0,0,0,0.2)] backdrop-blur-[18px]"><span className="flex h-10 w-10 items-center justify-center rounded-2xl border border-violet-300/15 bg-violet-400/10 text-violet-200"><Icon className="h-4 w-4" /></span><h3 className="mt-5 text-base font-semibold text-white">{title}</h3><p className="mt-2 text-sm leading-6 text-slate-400">{text}</p></article>)}</div>
            </section>

            <section id="resources" className="landing-section mx-auto max-w-6xl scroll-mt-28 px-5 py-20 sm:px-8"><div className="rounded-[2rem] border border-white/10 bg-white/[0.025] p-6 shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] backdrop-blur-[18px] sm:p-10"><div className="flex items-center gap-3"><BookOpen className="h-5 w-5 text-violet-300" /><p className="text-xs font-medium uppercase tracking-[0.22em] text-violet-300">Quick start</p></div><h2 className="mt-3 text-3xl font-semibold tracking-tight">From upload to always live.</h2><div className="mt-8 grid gap-6 md:grid-cols-3">{[{ n: '01', title: 'Copy YouTube Stream Key', text: 'Create a YouTube live stream and copy its RTMP stream key.' }, { n: '02', title: 'Upload Video', text: 'Add the video you want StreamPulse to broadcast.' }, { n: '03', title: 'Go Live 24/7', text: 'Add your destination and start reliable cloud streaming.' }].map((step) => <div key={step.n} className="border-t border-white/10 pt-4"><span className="font-mono text-xs text-violet-300">{step.n}</span><h3 className="mt-3 text-sm font-semibold text-white">{step.title}</h3><p className="mt-2 text-sm leading-6 text-slate-400">{step.text}</p></div>)}</div></div></section>

            <section id="pricing" className="landing-section scroll-mt-24 border-y border-white/[0.06] bg-[#090612]/80 px-3 py-14 sm:px-6"><div className="mx-auto max-w-7xl"><PlanSelectionScreen currentUser={{ id: 'visitor', email: 'visitor@streampulse.io', full_name: 'Visitor', role: 'user', subscription_tier: 'basic', subscription_status: 'unpaid', channel_limit: 1, video_limit: 1, duration_days: 3, hour_limit: 3, has_watermark: true, is_brand_free: false, price_bdt: 0, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }} isVisitor onRequestSignIn={() => openAuthModal('login')} onPlanActivated={() => openAuthModal('register')} onLogout={() => openAuthModal('login')} onOpenLegal={handleOpenLegal} /></div></section>

            <section id="company" className="landing-section mx-auto flex max-w-6xl scroll-mt-28 flex-col gap-6 px-5 py-20 sm:flex-row sm:items-end sm:justify-between sm:px-8"><div><span className="flex h-10 w-10 items-center justify-center rounded-2xl border border-violet-300/15 bg-violet-400/10 text-violet-200"><Building2 className="h-4 w-4" /></span><h2 className="mt-4 text-2xl font-semibold tracking-tight">Built for creators, by StreamPulse.</h2><p className="mt-2 max-w-xl text-sm leading-6 text-slate-400">A focused cloud studio for dependable 24/7 YouTube and custom RTMP broadcasting.</p></div><div className="flex flex-wrap gap-4 text-xs text-slate-400"><button type="button" onClick={() => handleOpenLegal('terms')} className="hover:text-violet-200">Terms</button><button type="button" onClick={() => handleOpenLegal('privacy')} className="hover:text-violet-200">Privacy</button><button type="button" onClick={() => handleOpenLegal('terms', 'aup')} className="hover:text-violet-200">Acceptable Use</button><button type="button" onClick={() => setIsCommunityOpen(true)} className="hover:text-violet-200">Support</button></div></section>
          </main>
          <footer className="border-t border-white/[0.06] px-5 py-6 text-center text-xs text-slate-500">StreamPulse <span className="px-1.5 text-slate-700">·</span> Built for creators. Powered by reliable cloud streaming.</footer>
        </div>
      ) : (
      <>
      {/* Sleek, Collapsible Modern Side Navigation Bar (Sidebar) */}
      <Sidebar
        currentUser={currentUser}
        activeStreamsCount={activeStreamsCount}
        unreadNotificationsCount={unreadNotificationsCount}
        isCollapsed={isSidebarCollapsed}
        onToggleCollapse={() => setIsSidebarCollapsed((prev: boolean) => !prev)}
        isMobileOpen={isMobileSidebarOpen}
        onCloseMobile={() => setIsMobileSidebarOpen(false)}
        onOpenMobile={() => setIsMobileSidebarOpen(true)}
        onNavigateStudio={handleNavigateToStudio}
        currentView={currentView}
        onNavigateVideoStore={handleNavigateToVideoStore}
        onNavigateGameStore={handleNavigateToGameStore}
        isPlanModalOpen={isPlanModalOpen}
        onOpenCreateModal={() => setIsCreateModalOpen(true)}
        onOpenPlanModal={openPlansAndBilling}
        onOpenAuthModal={() => openAuthModal('login')}
        onOpenReferralModal={() => setIsReferralModalOpen(true)}
        onOpenTutorials={() => setIsTutorialsModalOpen(true)}
        onOpenNotificationsModal={() => setIsNotificationsModalOpen(true)}
        onOpenGmail={() => setIsGmailModalOpen(true)}
        onOpenLegal={handleOpenLegal}
        onLogout={handleLogout}
      />

      {/* Main Content Area adjusting dynamically with left margin so it never overlaps sidebar */}
      <div
        className={`flex-1 flex flex-col min-w-0 transition-all duration-300 ease-in-out ${
          isSidebarCollapsed ? 'lg:pl-[88px]' : 'lg:pl-64'
        }`}
      >
        {/* Unified Top Navigation Bar across both Mobile and Desktop */}
        <Navbar
          currentUser={currentUser}
          activeStreamsCount={activeStreamsCount}
          unreadNotificationsCount={unreadNotificationsCount}
          isSidebarCollapsed={isSidebarCollapsed}
          onToggleSidebarCollapse={() => setIsSidebarCollapsed((prev: boolean) => !prev)}
          onOpenMobileSidebar={() => setIsMobileSidebarOpen(true)}
          onNavigateStudio={handleNavigateToStudio}
          onNavigateVideoStore={handleNavigateToVideoStore}
          onNavigateGameStore={handleNavigateToGameStore}
          isPlanModalOpen={isPlanModalOpen}
          onOpenCreateModal={() => setIsCreateModalOpen(true)}
          onOpenPlanModal={openPlansAndBilling}
          onOpenAuthModal={() => openAuthModal('login')}
          onOpenReferralModal={() => setIsReferralModalOpen(true)}
          onOpenTutorials={openDashboardResources}
          onOpenNotificationsModal={() => setIsNotificationsModalOpen(true)}
          onOpenFeatures={() => openDashboardInfo('features')}
          onOpenCompany={() => openDashboardInfo('company')}
          onOpenCommunity={() => setIsCommunityOpen(true)}
          onOpenSettings={() => openAuthModal('login')}
          currentView={currentView}
          showDashboardNav={!isLoadingUser && Boolean(currentUser) && currentView === 'studio'}
          onLogout={handleLogout}
        />
        <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
          {isLoadingUser ? (
            <div className="flex flex-col items-center justify-center min-h-[60vh] space-y-3">
              <Loader2 className="w-8 h-8 text-red-500 animate-spin" />
              <p className="text-sm text-slate-400">Loading user profile and studio permissions...</p>
            </div>
          ) : currentView === 'video-store' ? (
            <VideoStore currentUser={currentUser} onRequestSignIn={() => openAuthModal('login')} />
          ) : currentView === 'game-store' ? (
            <GameStore currentUser={currentUser} onRequestSignIn={() => openAuthModal('login')} />
          ) : !currentUser ? (
            <PlanSelectionScreen
              currentUser={{
                id: 'visitor', email: 'visitor@streampulse.io', full_name: 'Visitor', role: 'user',
                subscription_tier: 'basic', subscription_status: 'unpaid',
                channel_limit: 1, video_limit: 1, duration_days: 3, hour_limit: 3,
                has_watermark: true, is_brand_free: false, price_bdt: 0,
                created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
              }}
              isVisitor
              onRequestSignIn={() => openAuthModal('login')}
              onPlanActivated={() => openAuthModal('register')}
              onLogout={() => openAuthModal('login')}
              onOpenLegal={handleOpenLegal}
            />
          ) : !isPlanActive ? (
            /* ==================================================================== */
            /* POST-LOGIN PLAN GUARD: LOCKED VIEW (Subscription Selection Screen)   */
            /* When user.subscription_status !== 'active', instantly locks main     */
            /* dashboard view and renders clean, button-driven plan selection cards */
            /* ==================================================================== */
            <PlanSelectionScreen
              currentUser={
                currentUser || {
                  id: 'usr-unpaid-test-01',
                  email: 'newuser@streampulse.io',
                  full_name: 'New Streamer',
                  role: 'user',
                  subscription_tier: 'basic',
                  subscription_status: 'unpaid',
                  channel_limit: 1,
                  video_limit: 1,
                  duration_days: 3,
                  hour_limit: 3,
                  has_watermark: true,
                  is_brand_free: false,
                  price_bdt: 0,
                  created_at: new Date().toISOString(),
                  updated_at: new Date().toISOString(),
                }
              }
              onPlanActivated={(updatedUser) => {
                setCurrentUser(updatedUser);
                setIsPlanModalOpen(false);
              }}
              onLogout={handleLogout}
              onClose={() => setIsPlanModalOpen(false)}
              onOpenLegal={handleOpenLegal}
            />
          ) : (
            /* ==================================================================== */
            /* UNLOCKED VIEW: Primary Streaming Dashboard (active subscription)     */
            /* ==================================================================== */
            <StreamingDashboard
              currentUser={currentUser}
              isCreateModalOpen={isCreateModalOpen}
              setIsCreateModalOpen={setIsCreateModalOpen}
              onActiveStreamsChange={setActiveStreamsCount}
              onOpenPlanModal={openPlansAndBilling}
              onOpenTutorials={() => setIsTutorialsModalOpen(true)}
              onOpenNotificationsModal={() => setIsNotificationsModalOpen(true)}
              onUploadVideo={() => setIsCreateModalOpen(true)}
            />
          )}
        </main>

        {/* Clean, Non-intrusive Footer */}
        <footer className="bg-slate-950 py-6 text-center text-xs text-slate-400 mt-auto">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 flex flex-col sm:flex-row items-center justify-between gap-3">
            <div className="flex items-center space-x-2">
              <span className="font-bold text-slate-300">StreamPulse</span>
              <span>&middot;</span>
              <span>24/7 Automated Live Broadcasting Studio</span>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-3 text-slate-400 text-xs">
              <button
                onClick={() => setIsTutorialsModalOpen(true)}
                className="hover:text-red-400 underline cursor-pointer text-red-400/90 font-semibold transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98]"
              >
                Tutorials &amp; Guides
              </button>
              <span>&middot;</span>
              <button
                onClick={() => handleOpenLegal('terms')}
                className="hover:text-white underline cursor-pointer transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98]"
              >
                Terms of Service
              </button>
              <span>&middot;</span>
              <button
                onClick={() => handleOpenLegal('privacy')}
                className="hover:text-white underline cursor-pointer transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98]"
              >
                Privacy Policy
              </button>
              <span>&middot;</span>
              <button
                onClick={() => handleOpenLegal('terms', 'aup')}
                className="hover:text-amber-300 underline cursor-pointer text-amber-400/90 transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98]"
              >
                Acceptable Use Policy (AUP)
              </button>
            </div>
            {platformLinks.length > 0 && (
              <div className="flex flex-wrap items-center justify-center gap-2" aria-label="Platform social and support links">
                {platformLinks.map(({ label, url, Icon, iconClassName }) => (
                  <a
                    key={label}
                    href={url}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={label}
                    aria-label={label}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900/60 px-2.5 py-1.5 text-slate-300 transition-colors hover:border-slate-700 hover:bg-slate-800 hover:text-white"
                  >
                    <Icon className={`h-3.5 w-3.5 ${iconClassName}`} aria-hidden="true" />
                    <span>{label}</span>
                  </a>
                ))}
              </div>
            )}
            <p className="text-slate-400 hidden xl:block">
              Continuous cloud streaming for YouTube &amp; Custom RTMP
            </p>
          </div>
        </footer>
      </div>

      </>
      )}
      {isCommunityOpen && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[#05030a]/80 p-4 backdrop-blur-md" onClick={() => setIsCommunityOpen(false)}>
          <div role="dialog" aria-modal="true" aria-labelledby="community-title" onClick={(event) => event.stopPropagation()} className="authenticated-info-dialog w-full max-w-md rounded-3xl border border-white/10 bg-[#100d18]/95 p-6 text-white shadow-[0_24px_80px_rgba(0,0,0,0.65),inset_0_1px_0_rgba(255,255,255,0.12)] backdrop-blur-[18px]">
            <div className="flex items-start justify-between"><div><span className="flex h-10 w-10 items-center justify-center rounded-2xl border border-violet-300/20 bg-violet-400/10 text-violet-200"><Headphones className="h-4 w-4" /></span><h2 id="community-title" className="mt-4 text-xl font-semibold">Contact StreamPulse</h2><p className="mt-2 text-sm text-slate-400">Reach our team through an available support channel.</p></div><button type="button" onClick={() => setIsCommunityOpen(false)} aria-label="Close contact dialog" className="rounded-xl p-2 text-slate-400 hover:bg-white/5 hover:text-white"><X className="h-4 w-4" /></button></div>
            <div className="mt-6 grid gap-3">
              {platformLinks.map(({ label, url, Icon }) => <a key={label} href={url} target="_blank" rel="noopener noreferrer" className="flex items-center justify-between rounded-2xl border border-white/10 bg-white/[0.035] px-4 py-3 text-sm text-slate-200 transition hover:border-violet-300/30 hover:bg-violet-400/[0.06]"><span className="flex items-center gap-3"><Icon className="h-4 w-4 text-violet-300" />{label}</span><ArrowRight className="h-4 w-4 text-slate-500" /></a>)}
              {platformLinks.length === 0 && <p className="rounded-2xl border border-white/10 bg-white/[0.035] px-4 py-3 text-sm text-slate-400">Support links are not currently configured. Please check back later.</p>}
            </div>
            <div className="mt-6 flex justify-end"><button type="button" onClick={() => setIsCommunityOpen(false)} className="rounded-full border border-white/10 bg-white/[0.05] px-5 py-2.5 text-sm font-medium text-white hover:bg-white/10">Back to Studio</button></div>
          </div>
        </div>
      )}
      {currentUser && isFeaturesOpen && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[#05030a]/80 p-4 backdrop-blur-md" onClick={closeDashboardInfoOverlays}>
          <section role="dialog" aria-modal="true" aria-labelledby="dashboard-features-title" onClick={(event) => event.stopPropagation()} className="authenticated-info-dialog w-full max-w-2xl rounded-3xl border border-white/10 bg-[#100d18]/95 p-6 text-white shadow-2xl sm:p-8">
            <div className="flex items-start justify-between gap-4"><div><p className="text-xs font-semibold uppercase tracking-[0.2em] text-violet-300">StreamPulse Studio</p><h2 id="dashboard-features-title" className="mt-2 text-2xl font-semibold">Built for reliable, always-on streams.</h2><p className="mt-2 text-sm text-slate-400">A focused cloud workflow from stream key to continuous broadcast.</p></div><button type="button" onClick={closeDashboardInfoOverlays} aria-label="Close features" className="rounded-xl p-2 text-slate-400 hover:bg-white/5 hover:text-white"><X className="h-5 w-5" /></button></div>
            <div className="mt-6 grid gap-3 sm:grid-cols-2">{[{ icon: Radio, title: 'Direct RTMP Keys', text: 'Connect directly to your YouTube destination.' }, { icon: Cloud, title: '24/7 Cloud Uptime', text: 'Keep broadcasts running without a dedicated PC or GPU.' }, { icon: Video, title: 'R2 Direct Upload', text: 'Upload and manage broadcast media in your studio.' }, { icon: Wallet, title: 'Local Billing', text: 'Plans support bKash, Nagad, and Rocket checkout.' }].map(({ icon: Icon, title, text }) => <article key={title} className="rounded-2xl border border-white/10 bg-white/[0.035] p-4"><Icon className="h-5 w-5 text-violet-300" /><h3 className="mt-3 text-sm font-semibold">{title}</h3><p className="mt-1 text-sm leading-6 text-slate-400">{text}</p></article>)}</div>
            <div className="mt-6 flex justify-end"><button type="button" onClick={closeDashboardInfoOverlays} className="rounded-full border border-white/10 bg-white/[0.05] px-5 py-2.5 text-sm font-medium text-white hover:bg-white/10">Back to Studio</button></div>
          </section>
        </div>
      )}
      {currentUser && isCompanyOpen && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[#05030a]/80 p-4 backdrop-blur-md" onClick={closeDashboardInfoOverlays}>
          <section role="dialog" aria-modal="true" aria-labelledby="dashboard-company-title" onClick={(event) => event.stopPropagation()} className="authenticated-info-dialog w-full max-w-lg rounded-3xl border border-white/10 bg-[#100d18]/95 p-6 text-white shadow-2xl sm:p-8">
            <div className="flex items-start justify-between gap-4"><div><p className="text-xs font-semibold uppercase tracking-[0.2em] text-violet-300">About</p><h2 id="dashboard-company-title" className="mt-2 text-2xl font-semibold">StreamPulse</h2><p className="mt-3 text-sm leading-6 text-slate-400">Cloud tools for creators running dependable 24/7 YouTube and custom RTMP broadcasts.</p></div><button type="button" onClick={closeDashboardInfoOverlays} aria-label="Close company information" className="rounded-xl p-2 text-slate-400 hover:bg-white/5 hover:text-white"><X className="h-5 w-5" /></button></div>
            <div className="mt-6 flex flex-wrap gap-x-5 gap-y-3 border-t border-white/10 pt-5 text-sm"><button type="button" onClick={() => { closeDashboardInfoOverlays(); handleOpenLegal('terms'); }} className="text-slate-300 hover:text-violet-200">Terms</button><button type="button" onClick={() => { closeDashboardInfoOverlays(); handleOpenLegal('privacy'); }} className="text-slate-300 hover:text-violet-200">Privacy</button><button type="button" onClick={() => { closeDashboardInfoOverlays(); handleOpenLegal('terms', 'aup'); }} className="text-slate-300 hover:text-violet-200">Acceptable Use Policy</button></div>
            <div className="mt-6 flex justify-end"><button type="button" onClick={closeDashboardInfoOverlays} className="rounded-full border border-white/10 bg-white/[0.05] px-5 py-2.5 text-sm font-medium text-white hover:bg-white/10">Back to Studio</button></div>
          </section>
        </div>
      )}

      {/* Auth Modal (Account registration, login, and 1-click verification helpers) */}
      <AuthModal
        isOpen={isAuthModalOpen}
        onClose={() => setIsAuthModalOpen(false)}
        initialMode={authModalMode}
        initialEmail={landingEmail}
        onAuthSuccess={async (user) => {
          setCurrentUser(user);
          setIsPlanModalOpen(false);
          const latestUser = await apiClient.getCurrentUser();
          if (latestUser) setCurrentUser(latestUser);
        }}
        onOpenLegal={handleOpenLegal}
      />

      {/* Notifications Modal */}
      {currentUser && (
        <NotificationsCenterModal
          currentUser={currentUser}
          isOpen={isNotificationsModalOpen}
          onClose={() => setIsNotificationsModalOpen(false)}
          onUserUpdated={(updated) => setCurrentUser(updated)}
        />
      )}

      {/* Legal Terms & Privacy Modal */}
      <LegalTermsModal
        isOpen={isLegalModalOpen}
        onClose={() => setIsLegalModalOpen(false)}
        initialTab={legalInitialTab}
        initialSectionId={legalInitialSection}
      />

      {/* Tutorials Modal */}
      <TutorialsModal
        isOpen={isTutorialsModalOpen}
        onClose={() => setIsTutorialsModalOpen(false)}
        currentUser={currentUser}
      />

      {/* Promocodes & Creator Referral Portal */}
      {currentUser && (
        <UserReferralPortal
          isOpen={isReferralModalOpen}
          onClose={() => setIsReferralModalOpen(false)}
          currentUser={currentUser}
          onUserUpdated={(updated) => setCurrentUser(updated)}
          onOpenPlanModal={() => {
            setIsReferralModalOpen(false);
            openPlansAndBilling();
          }}
        />
      )}

      {/* Plans & Billing Management Modal (Pop-up overlay with zero dead clicks) */}
      {isPlanModalOpen && (
        <div className="fixed inset-0 z-[110] flex items-center justify-center bg-slate-950/85 backdrop-blur-md p-3 sm:p-6 overflow-y-auto animate-in fade-in duration-200" onClick={() => setIsPlanModalOpen(false)}>
          <div role="dialog" aria-modal="true" aria-labelledby="plans-modal-title" className="relative w-full max-w-6xl bg-slate-900 border border-slate-800 rounded-3xl shadow-2xl p-5 sm:p-7 my-auto max-h-[92vh] flex flex-col overflow-hidden" onClick={(event) => event.stopPropagation()}>
            {/* Modal Header */}
            <div className="flex items-center justify-between pb-4 border-b border-slate-800 shrink-0 mb-4 sm:mb-6">
              <div className="flex items-center space-x-3 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-red-600/10 border border-red-500/20 text-red-400 flex items-center justify-center shrink-0">
                  <CreditCard className="w-5 h-5" />
                </div>
                <div className="min-w-0 truncate">
                  <h3 id="plans-modal-title" className="text-base sm:text-lg font-bold text-white tracking-tight truncate">
                    Subscription Plans &amp; Billing
                  </h3>
                  <p className="text-xs text-slate-400 truncate">
                    Configure your live broadcast channels, video storage, and streaming quotas
                  </p>
                </div>
              </div>
              <button
                onClick={() => setIsPlanModalOpen(false)}
                className="p-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white transition-colors cursor-pointer shrink-0 ml-3"
                aria-label="Close billing modal"
                title="Close"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Modal Scrollable Content */}
      <div className="flex-1 overflow-y-auto pr-1">
              <PlanSelectionScreen
                currentUser={
                  currentUser || {
                    id: 'usr-unpaid-test-01',
                    email: 'streamer@streampulse.io',
                    full_name: 'Streamer',
                    role: 'user',
                    subscription_tier: 'basic',
                    subscription_status: 'unpaid',
                    channel_limit: 1,
                    video_limit: 1,
                    duration_days: 3,
                    hour_limit: 3,
                    has_watermark: true,
                    is_brand_free: false,
                    price_bdt: 0,
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString(),
                  }
                }
                onPlanActivated={(updatedUser) => {
                  setCurrentUser(updatedUser);
                  setIsPlanModalOpen(false);
                }}
                onLogout={handleLogout}
                onClose={() => setIsPlanModalOpen(false)}
                onOpenLegal={handleOpenLegal}
              />
            </div>
          </div>
        </div>
      )}

      {/* Gmail Integration Modal */}
      <GmailManagerModal
        isOpen={isGmailModalOpen}
        onClose={() => setIsGmailModalOpen(false)}
      />

      {/* Real-Time Auto-Sync Live Toast Notification */}
      {broadcastNotice && (
        <div className="fixed bottom-6 right-6 z-50 flex items-center space-x-3 bg-slate-900/95 border border-emerald-500/50 text-white px-4 py-3 rounded-2xl shadow-2xl backdrop-blur-md animate-fade-in">
          <span className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse" />
          <Volume2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          <span className="text-xs font-bold text-emerald-400 uppercase tracking-wider">Live Sync:</span>
          <span className="text-xs text-slate-200">{broadcastNotice}</span>
        </div>
      )}
    </div>
  );
}

export default function App() {
  return (
    <RealtimeSyncProvider>
      <MainApp />
    </RealtimeSyncProvider>
  );
}
