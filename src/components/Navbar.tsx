import React, { useState } from 'react';
import { Bell, CreditCard, Gamepad2, LogOut, Plus, Radio, Settings, ShoppingBag } from 'lucide-react';
import streamPulseLogo from '../assets/images/streempulse-logo.png';
import { UserProfile } from '../services/apiClient';

export interface NavbarProps {
  currentUser: UserProfile | null;
  activeStreamsCount: number;
  unreadNotificationsCount?: number;
  currentView: 'studio' | 'video-store' | 'game-store';
  isPlanModalOpen?: boolean;
  onNavigateStudio: () => void;
  onNavigateVideoStore: () => void;
  onNavigateGameStore: () => void;
  onOpenPlanModal: () => void;
  onOpenTutorials?: () => void;
  onOpenNotificationsModal?: () => void;
  onOpenSettings: () => void;
  onLogout: () => void;
}

export const Navbar: React.FC<NavbarProps> = ({
  currentUser,
  activeStreamsCount,
  unreadNotificationsCount = 0,
  onNavigateStudio,
  currentView,
  onNavigateVideoStore,
  onNavigateGameStore,
  isPlanModalOpen = false,
  onOpenPlanModal,
  onOpenTutorials,
  onOpenNotificationsModal,
  onOpenSettings,
  onLogout,
}) => {
  const [logoLoadFailed, setLogoLoadFailed] = useState(false);

  return (
    <header className="authenticated-topbar sticky top-5 z-40 mx-auto mb-3 w-[min(98%,1260px)] shrink-0 rounded-full border border-violet-200/15 bg-[#0d0813]/75 px-3 py-2 shadow-[0_12px_42px_rgba(0,0,0,0.4),inset_0_1px_0_rgba(255,255,255,0.1),0_0_32px_rgba(139,92,246,0.08)] backdrop-blur-[18px] transition-all sm:px-4">
      <div className="flex min-h-10 flex-nowrap items-center justify-between gap-2 sm:gap-3">
        <button type="button" onClick={onNavigateStudio} aria-label="StreamPulse" className="flex shrink-0 items-center whitespace-nowrap rounded-full px-1 py-0.5 text-sm font-semibold tracking-tight text-white transition hover:bg-violet-400/10 sm:px-1.5">
          <span className="flex h-[42px] w-[42px] max-h-full max-w-full shrink-0 items-center justify-center overflow-hidden rounded-xl border border-violet-300/20 bg-[#100b19]/90 shadow-[0_0_18px_rgba(139,92,246,0.2)]">
            {logoLoadFailed ? (
              <Radio aria-hidden="true" className="h-4 w-4 text-violet-200" />
            ) : (
              <img src={streamPulseLogo} alt="" onError={() => setLogoLoadFailed(true)} className="h-[42px] w-[42px] max-h-full max-w-full shrink-0 object-cover" />
            )}
          </span>
        </button>
        <div className="authenticated-nav-items flex min-w-0 flex-1 flex-nowrap items-center justify-start gap-2 overflow-x-auto px-1 whitespace-nowrap font-semibold leading-none md:justify-center sm:gap-3">
          <button type="button" onClick={onNavigateStudio} aria-current={currentView === 'studio' && !isPlanModalOpen ? 'page' : undefined} className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-0.5 font-semibold leading-none transition hover:bg-violet-400/10 hover:text-white ${currentView === 'studio' && !isPlanModalOpen ? 'bg-violet-400/15 text-white' : 'text-slate-200'}`}>Studio</button>
          <button type="button" onClick={onNavigateVideoStore} aria-current={currentView === 'video-store' ? 'page' : undefined} className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-0.5 font-semibold leading-none transition hover:bg-violet-400/10 hover:text-white ${currentView === 'video-store' ? 'bg-violet-400/15 text-white' : 'text-slate-200'}`}><ShoppingBag className="h-3.5 w-3.5 shrink-0" />Videos</button>
          <button type="button" onClick={onNavigateGameStore} aria-current={currentView === 'game-store' ? 'page' : undefined} className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-0.5 font-semibold leading-none transition hover:bg-violet-400/10 hover:text-white ${currentView === 'game-store' ? 'bg-violet-400/15 text-white' : 'text-slate-200'}`}><Gamepad2 className="h-3.5 w-3.5 shrink-0" />Games</button>
          <button type="button" onClick={onOpenPlanModal} aria-current={isPlanModalOpen ? 'page' : undefined} className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-0.5 font-semibold leading-none transition hover:bg-violet-400/10 hover:text-white ${isPlanModalOpen ? 'bg-violet-400/15 text-white' : 'text-slate-200'}`}><CreditCard className="h-3.5 w-3.5 shrink-0" />Pricing</button>
          <button type="button" onClick={onOpenNotificationsModal} className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-0.5 font-semibold leading-none text-slate-200 transition hover:bg-violet-400/10 hover:text-white"><Bell className="h-3.5 w-3.5 shrink-0" />Alerts{unreadNotificationsCount > 0 ? ` (${unreadNotificationsCount})` : ''}</button>
          <button type="button" onClick={onOpenSettings} className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-0.5 font-semibold leading-none text-slate-200 transition hover:bg-violet-400/10 hover:text-white"><Settings className="h-3.5 w-3.5 shrink-0" />Settings</button>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
          <button type="button" onClick={onLogout} className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-white/10 bg-white/[0.04] px-2 py-1.5 text-[10px] font-semibold text-slate-200 transition hover:border-rose-300/25 hover:bg-rose-400/10 hover:text-rose-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-300/70 sm:gap-1.5 sm:px-2.5 sm:text-[11px]" aria-label="Sign out">
            <LogOut className="h-3 w-3 shrink-0" />Sign Out
          </button>
        </div>
      </div>
    </header>
  );
};
