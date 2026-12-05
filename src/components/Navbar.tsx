import React from 'react';
import { Menu, Plus } from 'lucide-react';
import { hasActiveSubscription, UserProfile } from '../services/apiClient';

export interface NavbarProps {
  currentUser: UserProfile | null;
  activeStreamsCount: number;
  unreadNotificationsCount?: number;
  currentView?: 'studio';
  isSidebarCollapsed?: boolean;
  onToggleSidebarCollapse?: () => void;
  onOpenMobileSidebar?: () => void;
  onNavigateStudio?: () => void;
  isPlanModalOpen?: boolean;
  onOpenCreateModal: () => void;
  onOpenPlanModal: () => void;
  onOpenAuthModal: () => void;
  onOpenReferralModal?: () => void;
  onOpenTutorials?: () => void;
  onOpenNotificationsModal?: () => void;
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
  isPlanModalOpen = false,
  onOpenCreateModal,
  onOpenPlanModal,
  onOpenAuthModal,
  onOpenReferralModal,
  onOpenTutorials,
  onOpenNotificationsModal,
  onLogout,
}) => {
  const isPlanActive = hasActiveSubscription(currentUser);

  return (
    <header className="bg-slate-950/90 backdrop-blur-md sticky top-0 z-40 h-16 shrink-0 transition-all">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-full flex items-center justify-between">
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
    </header>
  );
};
