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
    <header className="authenticated-topbar sticky top-3 z-40 mx-auto mb-5 w-[min(96%,1240px)] shrink-0 rounded-full border border-violet-200/15 bg-[#100b19]/90 px-2 py-2 shadow-[0_12px_36px_rgba(0,0,0,0.4),inset_0_1px_0_rgba(255,255,255,0.1)] backdrop-blur-xl transition-all sm:top-4 sm:px-3">
      <div className="flex min-h-12 items-center justify-between gap-2">
        <button type="button" onClick={onNavigateStudio} className="flex shrink-0 items-center gap-2 rounded-full px-2 py-1.5 text-sm font-semibold tracking-tight text-white transition hover:bg-violet-400/10 sm:px-3">
          <span className="flex h-8 w-8 items-center justify-center rounded-full bg-violet-500/15 text-violet-300"><Radio className="h-4 w-4" /></span>
          <span className="hidden sm:inline">StreamPulse</span>
        </button>
        <div className="flex min-w-0 flex-1 items-center justify-center gap-0.5 overflow-x-auto text-[11px] sm:gap-1 sm:text-xs">
          <button type="button" onClick={onNavigateStudio} aria-current={currentView === 'studio' && !isPlanModalOpen ? 'page' : undefined} className={`shrink-0 rounded-full px-2 py-2 font-medium transition hover:bg-violet-400/10 hover:text-white sm:px-2.5 ${currentView === 'studio' && !isPlanModalOpen ? 'bg-violet-400/15 text-white' : 'text-slate-200'}`}>Studio</button>
          <button type="button" onClick={onNavigateVideoStore} aria-current={currentView === 'video-store' ? 'page' : undefined} className={`shrink-0 rounded-full px-2 py-2 font-medium transition hover:bg-violet-400/10 hover:text-white sm:px-2.5 ${currentView === 'video-store' ? 'bg-violet-400/15 text-white' : 'text-slate-200'}`}><ShoppingBag className="mr-1 inline h-3.5 w-3.5" />Videos</button>
          <button type="button" onClick={onNavigateGameStore} aria-current={currentView === 'game-store' ? 'page' : undefined} className={`shrink-0 rounded-full px-2 py-2 font-medium transition hover:bg-violet-400/10 hover:text-white sm:px-2.5 ${currentView === 'game-store' ? 'bg-violet-400/15 text-white' : 'text-slate-200'}`}><Gamepad2 className="mr-1 inline h-3.5 w-3.5" />Games</button>
          <button type="button" onClick={onOpenPlanModal} aria-current={isPlanModalOpen ? 'page' : undefined} className={`shrink-0 rounded-full px-2 py-2 font-semibold transition hover:bg-violet-400/10 hover:text-white sm:px-2.5 ${isPlanModalOpen ? 'bg-violet-400/15 text-white' : 'text-slate-200'}`}><CreditCard className="mr-1 inline h-3.5 w-3.5" />Pricing</button>
          <button type="button" onClick={onOpenReferralModal} className="shrink-0 rounded-full px-2 py-2 font-medium text-slate-200 transition hover:bg-violet-400/10 hover:text-white sm:px-2.5">Refer</button>
          <button type="button" onClick={onOpenNotificationsModal} className="shrink-0 rounded-full px-2 py-2 font-medium text-slate-200 transition hover:bg-violet-400/10 hover:text-white sm:px-2.5"><Bell className="mr-1 inline h-3.5 w-3.5" />Alerts{unreadNotificationsCount > 0 ? ` (${unreadNotificationsCount})` : ''}</button>
          <button type="button" onClick={onOpenSettings} className="shrink-0 rounded-full px-2 py-2 font-medium text-slate-200 transition hover:bg-violet-400/10 hover:text-white sm:px-2.5"><Settings className="mr-1 inline h-3.5 w-3.5" />Settings</button>
        </div>
        <button type="button" onClick={onOpenCreateModal} className="shrink-0 rounded-full border border-violet-300/35 bg-gradient-to-r from-violet-500/25 to-purple-500/20 px-3 py-2 text-[11px] font-semibold text-white shadow-[0_4px_18px_rgba(139,92,246,0.18),inset_0_1px_0_rgba(255,255,255,0.14)] transition hover:border-violet-300/55 hover:from-violet-500/35 hover:to-purple-500/30 sm:px-4 sm:text-xs">{isPlanActive ? `New Stream${activeStreamsCount > 0 ? ` · ${activeStreamsCount} Live` : ''}` : 'View Plans'}</button>
      </div>
    </header>
  );
};
