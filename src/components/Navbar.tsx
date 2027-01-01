import React from 'react';
import { Bell, CreditCard, Gamepad2, Plus, Radio, Settings, ShoppingBag } from 'lucide-react';
import { hasActiveSubscription, UserProfile } from '../services/apiClient';

export interface NavbarProps {
  currentUser: UserProfile | null;
  activeStreamsCount: number;
  unreadNotificationsCount?: number;
  currentView: 'studio' | 'video-store' | 'game-store';
  isPlanModalOpen?: boolean;
  onNavigateStudio: () => void;
  onNavigateVideoStore: () => void;
  onNavigateGameStore: () => void;
  onOpenCreateModal: () => void;
  onOpenPlanModal: () => void;
  onOpenReferralModal?: () => void;
  onOpenTutorials?: () => void;
  onOpenNotificationsModal?: () => void;
  onOpenSettings: () => void;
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
  onOpenCreateModal,
  onOpenPlanModal,
  onOpenReferralModal,
  onOpenTutorials,
  onOpenNotificationsModal,
  onOpenSettings,
}) => {
  const isPlanActive = hasActiveSubscription(currentUser);

  return (
    <header className="authenticated-topbar sticky top-5 z-40 mx-auto mb-3 w-[min(98%,1260px)] shrink-0 rounded-full border border-violet-200/15 bg-[#0d0813]/75 px-3 py-2 shadow-[0_12px_42px_rgba(0,0,0,0.4),inset_0_1px_0_rgba(255,255,255,0.1),0_0_32px_rgba(139,92,246,0.08)] backdrop-blur-[18px] transition-all sm:px-4">
      <div className="flex min-h-10 flex-nowrap items-center justify-between gap-2 sm:gap-3">
        <button type="button" onClick={onNavigateStudio} className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-1 py-0.5 text-sm font-semibold tracking-tight text-white transition hover:bg-violet-400/10 sm:gap-1.5 sm:px-1.5">
          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-violet-500/15 text-violet-300"><Radio className="h-3 w-3" /></span>
          <span className="hidden sm:inline">StreamPulse</span>
        </button>
        <div className="authenticated-nav-items flex min-w-0 flex-1 flex-nowrap items-center justify-center gap-2 overflow-x-auto whitespace-nowrap font-semibold leading-none sm:gap-3">
          <button type="button" onClick={onNavigateStudio} aria-current={currentView === 'studio' && !isPlanModalOpen ? 'page' : undefined} className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 font-semibold leading-none transition hover:bg-violet-400/10 hover:text-white ${currentView === 'studio' && !isPlanModalOpen ? 'bg-violet-400/15 text-white' : 'text-slate-200'}`}>Studio</button>
          <button type="button" onClick={onNavigateVideoStore} aria-current={currentView === 'video-store' ? 'page' : undefined} className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 font-semibold leading-none transition hover:bg-violet-400/10 hover:text-white ${currentView === 'video-store' ? 'bg-violet-400/15 text-white' : 'text-slate-200'}`}><ShoppingBag className="h-3.5 w-3.5 shrink-0" />Videos</button>
          <button type="button" onClick={onNavigateGameStore} aria-current={currentView === 'game-store' ? 'page' : undefined} className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 font-semibold leading-none transition hover:bg-violet-400/10 hover:text-white ${currentView === 'game-store' ? 'bg-violet-400/15 text-white' : 'text-slate-200'}`}><Gamepad2 className="h-3.5 w-3.5 shrink-0" />Games</button>
          <button type="button" onClick={onOpenPlanModal} aria-current={isPlanModalOpen ? 'page' : undefined} className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 font-semibold leading-none transition hover:bg-violet-400/10 hover:text-white ${isPlanModalOpen ? 'bg-violet-400/15 text-white' : 'text-slate-200'}`}><CreditCard className="h-3.5 w-3.5 shrink-0" />Pricing</button>
          <button type="button" onClick={onOpenReferralModal} className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 font-semibold leading-none text-slate-200 transition hover:bg-violet-400/10 hover:text-white">Refer</button>
          <button type="button" onClick={onOpenNotificationsModal} className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 font-semibold leading-none text-slate-200 transition hover:bg-violet-400/10 hover:text-white"><Bell className="h-3.5 w-3.5 shrink-0" />Alerts{unreadNotificationsCount > 0 ? ` (${unreadNotificationsCount})` : ''}</button>
          <button type="button" onClick={onOpenSettings} className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 font-semibold leading-none text-slate-200 transition hover:bg-violet-400/10 hover:text-white"><Settings className="h-3.5 w-3.5 shrink-0" />Settings</button>
        </div>
        <button type="button" onClick={onOpenCreateModal} className="shrink-0 whitespace-nowrap rounded-full border border-violet-300/35 bg-gradient-to-r from-violet-500/25 to-purple-500/20 px-2.5 py-0.5 font-semibold leading-none text-white shadow-[0_4px_18px_rgba(139,92,246,0.18),inset_0_1px_0_rgba(255,255,255,0.14)] transition hover:border-violet-300/55 hover:from-violet-500/35 hover:to-purple-500/30 sm:px-3">{isPlanActive ? `New Stream${activeStreamsCount > 0 ? ` · ${activeStreamsCount} Live` : ''}` : 'View Plans'}</button>
      </div>
    </header>
  );
};
