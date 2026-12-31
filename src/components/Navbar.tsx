import React from 'react';
import { Bell, CreditCard, Gamepad2, Menu, Plus, Radio, Settings, ShoppingBag } from 'lucide-react';
import { hasActiveSubscription, UserProfile } from '../services/apiClient';

export interface NavbarProps {
  currentUser: UserProfile | null;
  activeStreamsCount: number;
  unreadNotificationsCount?: number;
  currentView: 'studio' | 'video-store' | 'game-store';
  isPlanModalOpen?: boolean;
  isSidebarCollapsed?: boolean;
  onToggleSidebarCollapse?: () => void;
  onOpenMobileSidebar?: () => void;
  onNavigateStudio: () => void;
  onNavigateVideoStore: () => void;
  onNavigateGameStore: () => void;
  isPlanModalOpen?: boolean;
  onOpenCreateModal: () => void;
  onOpenPlanModal: () => void;
  onOpenAuthModal: () => void;
  onOpenReferralModal?: () => void;
  onOpenTutorials?: () => void;
  onOpenNotificationsModal?: () => void;
  onOpenFeatures?: () => void;
  onOpenCompany?: () => void;
  onOpenCommunity?: () => void;
  onOpenSettings: () => void;
  showDashboardNav: boolean;
  onLogout: () => void;
}

export const Navbar: React.FC<NavbarProps> = ({
  currentUser,
  activeStreamsCount,
  unreadNotificationsCount = 0,
  isSidebarCollapsed = false,
  onToggleSidebarCollapse,
  onOpenMobileSidebar,
  onNavigateStudio,
  currentView,
  onNavigateVideoStore,
  onNavigateGameStore,
  isPlanModalOpen = false,
  onOpenCreateModal,
  onOpenPlanModal,
  onOpenAuthModal,
  onOpenReferralModal,
  onOpenTutorials,
  onOpenNotificationsModal,
  onOpenFeatures,
  onOpenCompany,
  onOpenCommunity,
  onOpenSettings,
  showDashboardNav,
  onLogout,
}) => {
  const isPlanActive = hasActiveSubscription(currentUser);

  return (
    <header className="authenticated-topbar bg-slate-950/90 backdrop-blur-md sticky top-0 z-40 shrink-0 transition-all">
      <div className="relative max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 min-h-16 flex items-center justify-between gap-3">
        {onOpenMobileSidebar && (
          <button
            type="button"
            onClick={onOpenMobileSidebar}
            className="lg:hidden p-2 rounded-xl bg-slate-900 border border-slate-800 text-slate-300 hover:text-white transition-colors cursor-pointer"
            aria-label="Open sidebar menu"
            title="Open sidebar menu"
          >
            <Menu className="w-5 h-5" />
          </button>
        )}
        <div className="flex items-center space-x-2 sm:space-x-3">
          {/* Broadcast Status Indicator */}
          {isPlanActive && (
            <div
              className={`flex items-center space-x-1.5 px-2.5 py-1 rounded-lg text-xs font-medium border ${
                activeStreamsCount > 0
                  ? 'bg-emerald-950/30 border-emerald-800/50 text-emerald-300'
                  : 'bg-slate-900 border-slate-800 text-slate-400'
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  activeStreamsCount > 0
                    ? 'bg-emerald-400 animate-pulse'
                    : 'bg-slate-500'
                }`}
              />
              <span className="hidden sm:inline">
                {activeStreamsCount > 0 ? `${activeStreamsCount} Live` : 'Standby'}
              </span>
            </div>
          )}

          {/* Primary Action Button (Create Stream) */}
          {isPlanActive && (
            <button
              onClick={onOpenCreateModal}
              className="flex items-center space-x-1.5 px-3 py-1.5 rounded-xl bg-red-600 hover:bg-red-500 text-white text-xs font-semibold shadow-sm transition-colors cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5 stroke-[2.5]" />
              <span className="hidden xs:inline">New Stream</span>
            </button>
          )}

        </div>
      </div>
      {showDashboardNav && (
        <nav aria-label="Dashboard navigation" className="dashboard-nav-pill mx-auto flex w-fit max-w-[calc(100%-1.5rem)] items-center justify-center gap-0.5 overflow-x-auto rounded-full border border-violet-200/15 bg-[#100b19]/90 px-1.5 py-1 shadow-[0_12px_36px_rgba(0,0,0,0.4),inset_0_1px_0_rgba(255,255,255,0.1)] backdrop-blur-xl sm:px-2">
          <button type="button" onClick={onNavigateStudio} aria-current={currentView === 'studio' && !isPlanModalOpen ? 'page' : undefined} className={`shrink-0 rounded-full px-2.5 py-2 text-xs font-medium transition hover:bg-violet-400/10 hover:text-white sm:px-3 ${currentView === 'studio' && !isPlanModalOpen ? 'bg-violet-400/15 text-white' : 'text-slate-200'}`}><Radio className="mr-1 inline h-3.5 w-3.5" />Studio</button>
          <button type="button" onClick={onNavigateVideoStore} aria-current={currentView === 'video-store' ? 'page' : undefined} className={`shrink-0 rounded-full px-2.5 py-2 text-xs font-medium transition hover:bg-violet-400/10 hover:text-white sm:px-3 ${currentView === 'video-store' ? 'bg-violet-400/15 text-white' : 'text-slate-200'}`}><ShoppingBag className="mr-1 inline h-3.5 w-3.5" />Videos</button>
          <button type="button" onClick={onNavigateGameStore} aria-current={currentView === 'game-store' ? 'page' : undefined} className={`shrink-0 rounded-full px-2.5 py-2 text-xs font-medium transition hover:bg-violet-400/10 hover:text-white sm:px-3 ${currentView === 'game-store' ? 'bg-violet-400/15 text-white' : 'text-slate-200'}`}><Gamepad2 className="mr-1 inline h-3.5 w-3.5" />Games</button>
          <button type="button" onClick={onOpenPlanModal} aria-current={isPlanModalOpen ? 'page' : undefined} className={`shrink-0 rounded-full px-2.5 py-2 text-xs font-semibold transition hover:bg-violet-400/10 hover:text-white sm:px-3 ${isPlanModalOpen ? 'bg-violet-400/15 text-white' : 'text-slate-200'}`}><CreditCard className="mr-1 inline h-3.5 w-3.5" />Pricing</button>
          <button type="button" onClick={onOpenReferralModal} className="shrink-0 rounded-full px-2.5 py-2 text-xs font-medium text-slate-200 transition hover:bg-violet-400/10 hover:text-white sm:px-3">Refer</button>
          <button type="button" onClick={onOpenNotificationsModal} className="shrink-0 rounded-full px-2.5 py-2 text-xs font-medium text-slate-200 transition hover:bg-violet-400/10 hover:text-white sm:px-3"><Bell className="mr-1 inline h-3.5 w-3.5" />Alerts{unreadNotificationsCount > 0 ? ` (${unreadNotificationsCount})` : ''}</button>
          <button type="button" onClick={onOpenSettings} className="shrink-0 rounded-full px-2.5 py-2 text-xs font-medium text-slate-200 transition hover:bg-violet-400/10 hover:text-white sm:px-3"><Settings className="mr-1 inline h-3.5 w-3.5" />Settings</button>
        </nav>
      )}
    </header>
  );
};
