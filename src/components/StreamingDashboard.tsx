import React, { useState, useEffect, useRef } from 'react';
import {
  Play,
  Square,
  Plus,
  Tv,
  Film,
  Pencil,
  Trash2,
  Eye,
  Sparkles,
  Radio,
  RefreshCw,
  Loader2,
  AlertCircle,
  Video,
  ShieldCheck,
  Zap,
  Wifi,
  Bell,
  Users,
  BookOpen,
  CreditCard,
  Cloud,
  Server,
} from 'lucide-react';
import { CreateLiveStreamModal } from './CreateLiveStreamModal';
import { VideoPreviewModal } from './VideoPreviewModal';
import { apiClient, getSubscriptionTier, hasActiveSubscription, parseSubscriptionDate, refreshCurrentUserProfile, SUBSCRIPTION_TIER_LIMITS, StreamRecord, UserProfile } from '../services/apiClient';
import { countConfirmedLiveStreams, isConfirmedLiveStatus } from './liveStreamStatus';

interface StreamingDashboardProps {
  currentUser?: UserProfile | null;
  isCreateModalOpen: boolean;
  setIsCreateModalOpen: (open: boolean) => void;
  onActiveStreamsChange?: (count: number) => void;
  onOpenPlanModal?: () => void;
  onOpenTutorials?: () => void;
  onOpenNotificationsModal?: () => void;
  onUploadVideo?: () => void;
}

const LiveElapsedTimer: React.FC<{ startedAt: string | null }> = ({ startedAt }) => {
  const startTime = (() => {
    if (typeof startedAt !== 'string' || !startedAt.trim()) return null;
    const timestamp = startedAt.trim();
    // API timestamps are ISO strings. Treat timezone-less ISO values as UTC,
    // rather than letting the browser interpret them in the viewer's locale.
    const normalizedTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(timestamp)
      ? `${timestamp}Z`
      : timestamp;
    const parsed = Date.parse(normalizedTimestamp);
    return Number.isFinite(parsed) ? parsed : null;
  })();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const intervalId = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(intervalId);
  }, []);

  const elapsedSeconds = startTime === null || startTime > now
    ? 0
    : Math.floor((now - startTime) / 1000);
  const hours = Math.floor(elapsedSeconds / 3600);
  const minutes = Math.floor((elapsedSeconds % 3600) / 60);
  const seconds = elapsedSeconds % 60;
  const duration = hours > 0
    ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;

  return <span className="inline-flex items-center rounded-md bg-slate-950/80 px-2 py-1 font-mono text-xs font-semibold tabular-nums text-white">{duration}</span>;
};

const hasValidPaidPlan = (profile: UserProfile | null | undefined): boolean => {
  const paidTiers = ['weekly', 'basic', 'pro', 'business'];
  const status = String(profile?.subscription_status || '').trim().toLowerCase();
  if (['cancelled', 'inactive'].includes(status)) return false;
  const retainedTier = typeof profile?.paid_plan_tier === 'string'
    && paidTiers.includes(profile.paid_plan_tier.trim().toLowerCase())
    ? profile.paid_plan_tier.trim().toLowerCase()
    : null;
  const retainedExpiryValue = profile?.paid_plan_expires_at;
  const retainedExpiry = retainedExpiryValue === undefined || retainedExpiryValue === null || retainedExpiryValue === ''
    ? null
    : parseSubscriptionDate(retainedExpiryValue);
  if (retainedTier && retainedExpiry !== null && retainedExpiry > Date.now()) return true;

  const tier = [profile?.subscription_tier, profile?.plan_tier]
    .find((value) => typeof value === 'string' && paidTiers.includes(value.trim().toLowerCase()));
  if (!tier || !['active', 'paid', 'expired'].includes(status)) return false;
  const expiryValues = [profile?.paid_plan_expires_at, profile?.expires_at]
    .filter((value) => value !== undefined && value !== null && value !== '');
  if (!expiryValues.length) return false;
  const parsedExpiries = expiryValues.map(parseSubscriptionDate).filter((value): value is number => value !== null);
  if (!parsedExpiries.length || !parsedExpiries.some((expiry) => expiry > Date.now())) return false;
  return true;
};

const getRollingFreeUsage = (profile: UserProfile | null | undefined): number => {
  const cutoff = Date.now() - 72 * 60 * 60 * 1000;
  return Math.min(3600, (profile?.free_stream_usage_events || []).reduce((sum, event) => {
    const recordedAt = parseSubscriptionDate(event.recorded_at);
    return recordedAt !== null && recordedAt >= cutoff && recordedAt <= Date.now()
      ? sum + Math.max(0, Math.floor(Number(event.seconds_used) || 0)) : sum;
  }, 0));
};

interface BroadcastCardMediaProps {
  title: string;
  thumbnailUrl: string | null;
  videoUrl: string;
  orientation: StreamRecord['orientation'];
}

const BroadcastCardMedia: React.FC<BroadcastCardMediaProps> = ({ title, thumbnailUrl, videoUrl, orientation }) => {
  const [thumbnailFailed, setThumbnailFailed] = useState(false);
  const [videoFailed, setVideoFailed] = useState(false);
  const [signedPreviewUrl, setSignedPreviewUrl] = useState<string | null>(null);
  const [requestingSignedPreview, setRequestingSignedPreview] = useState(false);
  const showVideo = !thumbnailUrl || thumbnailFailed;
  const isVertical = orientation === 'vertical';
  const resolvedVideoUrl = signedPreviewUrl || videoUrl;
  const hintedVideoUrl = resolvedVideoUrl && !resolvedVideoUrl.includes('#') ? `${resolvedVideoUrl}#t=0.1` : resolvedVideoUrl;

  useEffect(() => {
    setThumbnailFailed(false);
    setVideoFailed(false);
    setSignedPreviewUrl(null);
    setRequestingSignedPreview(false);
  }, [thumbnailUrl, videoUrl]);

  useEffect(() => {
    if (!/\.r2\.cloudflarestorage\.com\//i.test(videoUrl)) return;
    let active = true;
    setRequestingSignedPreview(true);
    apiClient.getR2PreviewUrl(videoUrl)
      .then((previewUrl) => {
        if (active && previewUrl) setSignedPreviewUrl(previewUrl);
        else if (active) setVideoFailed(true);
      })
      .catch(() => { if (active) setVideoFailed(true); })
      .finally(() => { if (active) setRequestingSignedPreview(false); });
    return () => { active = false; };
  }, [videoUrl]);

  const handleVideoError = () => {
    if (signedPreviewUrl || requestingSignedPreview) {
      setVideoFailed(true);
      return;
    }
    setRequestingSignedPreview(true);
    apiClient.getR2PreviewUrl(videoUrl)
      .then((previewUrl) => {
        if (previewUrl) setSignedPreviewUrl(previewUrl);
        else setVideoFailed(true);
      })
      .catch(() => setVideoFailed(true))
      .finally(() => setRequestingSignedPreview(false));
  };

  const fallback = (
    <div className="absolute inset-0 flex items-center justify-center bg-slate-950 text-slate-600">
      <Video className="w-12 h-12 stroke-[1.5] text-slate-500" />
    </div>
  );

  const media = (
    <>
      {!showVideo && thumbnailUrl && (
        <img
          src={thumbnailUrl}
          alt={title}
          className="absolute inset-0 h-full w-full object-cover"
          onError={() => setThumbnailFailed(true)}
        />
      )}
      {showVideo && !videoFailed && resolvedVideoUrl
        && (!/\.r2\.cloudflarestorage\.com\//i.test(videoUrl) || signedPreviewUrl) && (
        <video
          src={hintedVideoUrl}
          preload="metadata"
          muted
          playsInline
          aria-label={`Preview of ${title}`}
          className="absolute inset-0 h-full w-full object-cover"
          onLoadedMetadata={(event) => {
            const video = event.currentTarget;
            if (Number.isFinite(video.duration) && video.duration <= 0.1) {
              setVideoFailed(true);
              return;
            }
            video.currentTime = 0.1;
          }}
          onError={handleVideoError}
        />
      )}
      {(videoFailed || !resolvedVideoUrl && (!thumbnailUrl || thumbnailFailed)) && fallback}
    </>
  );

  return isVertical ? (
    <div className="relative flex h-[210px] w-full items-center justify-center overflow-hidden bg-slate-950 group">
      <div className="relative h-full aspect-[9/16] overflow-hidden">{media}</div>
    </div>
  ) : (
    <div className="relative aspect-video max-h-[210px] w-full overflow-hidden bg-slate-950 group">{media}</div>
  );
};

export const StreamingDashboard: React.FC<StreamingDashboardProps> = ({
  currentUser,
  isCreateModalOpen,
  setIsCreateModalOpen,
  onActiveStreamsChange,
  onOpenPlanModal,
  onOpenTutorials,
  onOpenNotificationsModal,
  onUploadVideo,
}) => {
  const subscriptionTier = getSubscriptionTier(currentUser);
  const [quotaProfile, setQuotaProfile] = useState<UserProfile | null>(currentUser || null);
  const tierLimits = SUBSCRIPTION_TIER_LIMITS[subscriptionTier ?? 'basic'];
  const isBrandFree = Boolean(currentUser?.is_brand_free)
    || (hasActiveSubscription(currentUser) && subscriptionTier !== null);
  const quotaProfileTier = getSubscriptionTier(quotaProfile);
  const isPaidPlanActive = hasValidPaidPlan(quotaProfile);
  const freeQuotaUsedSeconds = Math.min(3600, Number(quotaProfile?.free_lifetime_seconds_used ?? quotaProfile?.free_rolling_seconds_used ?? getRollingFreeUsage(quotaProfile)) || 0);
  const freeQuotaRemainingSeconds = Math.max(0, 3600 - freeQuotaUsedSeconds);
  const isFreeQuotaExhausted = !isPaidPlanActive && quotaProfileTier === 'free' && freeQuotaUsedSeconds >= 3600;
  const [streams, setStreams] = useState<StreamRecord[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);
  const [stopPendingIds, setStopPendingIds] = useState<Set<string>>(() => new Set());
  const stopPendingIdsRef = useRef(new Set<string>());
  const transitionRequestsRef = useRef(new Set<string>());
  const [actionError, setActionError] = useState<string | null>(null);
  const quotaLimitError = actionError?.includes('3-day streaming limit')
    || actionError?.includes('3-day streaming quota')
    || actionError?.includes('60-minute lifetime Free streaming limit')
    || actionError?.includes('60-minute lifetime Free Plan streaming quota');
  const visibleActionError = quotaLimitError && isPaidPlanActive ? null : actionError;

  // Modal States
  const [editingStream, setEditingStream] = useState<StreamRecord | null>(null);
  const [createVideoSourceMode, setCreateVideoSourceMode] = useState<'upload' | 'library'>('library');
  const [previewingStream, setPreviewingStream] = useState<{ title: string; videoUrl: string } | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);

  const isPollingRef = useRef(false);
  const refreshQueuedRef = useRef(false);
  const stoppingSinceRef = useRef(new Map<string, number>());

  useEffect(() => {
    setQuotaProfile(currentUser || null);
  }, [currentUser]);

  useEffect(() => {
    if (isPaidPlanActive) {
      setActionError((error) => error?.includes('3-day streaming limit')
        || error?.includes('3-day streaming quota')
        || error?.includes('60-minute lifetime Free streaming limit')
        || error?.includes('60-minute lifetime Free Plan streaming quota')
        || error?.includes('FREE_LIFETIME_QUOTA_EXHAUSTED') ? null : error);
    }
  }, [isPaidPlanActive]);

  useEffect(() => {
    if (!currentUser?.id) return;
    let mounted = true;
    const refresh = async () => {
      const profile = await refreshCurrentUserProfile();
      if (mounted && profile?.id === currentUser.id) setQuotaProfile(profile);
    };
    void refresh();
    const intervalId = window.setInterval(() => { void refresh(); }, 5000);
    return () => {
      mounted = false;
      window.clearInterval(intervalId);
    };
  }, [currentUser?.id]);

  // 1. Fetch Streams from backend
  const loadStreams = async (showLoadingSpinner = false) => {
    if (!currentUser?.id) return;
    if (isPollingRef.current) {
      refreshQueuedRef.current = true;
      return;
    }
    isPollingRef.current = true;
    if (showLoadingSpinner) setIsLoading(true);

    try {
      const data = await apiClient.getStreams();
      if (Array.isArray(data)) {
        const activeStoppingIds = new Set(data.filter((stream) => stream.status === 'stopping').map((stream) => stream.id));
        const timedOutStops = data.filter((stream) => {
          const stoppingAt = stoppingSinceRef.current.get(stream.id);
          return stream.status === 'stopping' && stoppingAt && Date.now() - stoppingAt >= 30_000;
        });
        const forceStoppedIds = new Set<string>();
        await Promise.all(timedOutStops.map(async (stream) => {
          try {
            await apiClient.forceStopStream(stream.id);
            forceStoppedIds.add(stream.id);
          } catch {
            // Keep showing the pending state if the server cannot confirm/release it.
          }
        }));
        const reconciledData = data.map((stream) => forceStoppedIds.has(stream.id)
          ? { ...stream, status: 'stopped' as StreamRecord['status'] }
          : stream);
        for (const id of forceStoppedIds) stoppingSinceRef.current.delete(id);
        for (const stream of data) {
          if (stream.status === 'stopping' && !stoppingSinceRef.current.has(stream.id)) {
            stoppingSinceRef.current.set(stream.id, Date.now());
          } else if (stream.status !== 'stopping') {
            stoppingSinceRef.current.delete(stream.id);
          }
        }
        for (const id of stoppingSinceRef.current.keys()) {
          if (!activeStoppingIds.has(id)) stoppingSinceRef.current.delete(id);
        }
        const streamById = new Map(reconciledData.map((stream) => [stream.id, stream]));
        for (const stream of reconciledData) {
          if (stream.status === 'stopped' || stream.status === 'idle' || stream.status === 'failed') {
            transitionRequestsRef.current.delete(stream.id);
            stopPendingIdsRef.current.delete(stream.id);
          }
        }
        for (const id of stopPendingIdsRef.current) {
          const status = streamById.get(id)?.status;
          if (status === 'stopped' || status === 'idle' || status === 'failed') stopPendingIdsRef.current.delete(id);
        }
        for (const stream of reconciledData) {
          if (stream.status === 'stopping') stopPendingIdsRef.current.add(stream.id);
        }
        const pendingStops = new Set(stopPendingIdsRef.current);
        setStopPendingIds(pendingStops);
        setStreams(reconciledData);
        const liveCount = countConfirmedLiveStreams(reconciledData);
        if (onActiveStreamsChange) {
          onActiveStreamsChange(liveCount);
        }
      }
    } catch (err: any) {
      // Keep existing data gracefully
    } finally {
      isPollingRef.current = false;
      if (showLoadingSpinner) setIsLoading(false);
      if (refreshQueuedRef.current) {
        refreshQueuedRef.current = false;
        void loadStreams(false);
      }
    }
  };

  useEffect(() => {
    loadStreams(true);

    // Refresh stream health while this dashboard is open.
    const pollId = setInterval(() => {
      if (typeof document !== 'undefined' && !document.hidden) {
        loadStreams(false);
      }
    }, 2000);

    const refreshOnForeground = () => {
      if (document.visibilityState === 'visible') void loadStreams(false);
    };
    window.addEventListener('focus', refreshOnForeground);
    document.addEventListener('visibilitychange', refreshOnForeground);

    return () => {
      clearInterval(pollId);
      window.removeEventListener('focus', refreshOnForeground);
      document.removeEventListener('visibilitychange', refreshOnForeground);
    };
  }, [currentUser?.id]);

  // 2. Start Live Stream action
  const handleStartLive = async (stream: StreamRecord) => {
    if (transitionRequestsRef.current.has(stream.id) || stream.status === 'stopping' || stopPendingIdsRef.current.has(stream.id)) return;
    transitionRequestsRef.current.add(stream.id);
    setActionLoadingId(stream.id);
    setActionError(null);
    try {
      await apiClient.startStream(stream.id);
      await loadStreams(false);
    } catch (err: any) {
      transitionRequestsRef.current.delete(stream.id);
      setStreams((current) => current.map((item) => item.id === stream.id && item.status === 'starting'
        ? { ...item, status: 'stopped', last_error: err.message || 'The start request failed before the stream became live.' }
        : item));
      const latestProfile = await refreshCurrentUserProfile();
      if (latestProfile?.id === currentUser?.id) setQuotaProfile(latestProfile);
      if (err.code === 'FREE_LIFETIME_QUOTA_EXHAUSTED'
        && (hasValidPaidPlan(latestProfile) || hasValidPaidPlan(quotaProfile) || hasValidPaidPlan(currentUser))) {
        setActionError(null);
        return;
      }
      setActionError(err.code === 'FREE_LIFETIME_QUOTA_EXHAUSTED'
        ? 'Your Free streaming limit of 60 minutes has been reached. Upgrade to a paid plan to start streaming again.'
        : err.code === 'STREAM_SLOT_LIMIT_REACHED'
          ? `${err.message} Active: ${err.activeCount} / ${err.maxAllowed}.`
          : err.message || 'Unable to start live stream. Please check your destination key.');
    } finally {
      transitionRequestsRef.current.delete(stream.id);
      setActionLoadingId(null);
    }
  };

  // 3. Stop Live Stream action
  const handleStopLive = async (stream: StreamRecord) => {
    if (transitionRequestsRef.current.has(stream.id)) return;
    transitionRequestsRef.current.add(stream.id);
    stopPendingIdsRef.current.add(stream.id);
    setStopPendingIds((current) => new Set(current).add(stream.id));
    setActionLoadingId(stream.id);
    setActionError(null);
    try {
      await apiClient.stopStream(stream.id);
      await loadStreams(false);
    } catch (err: any) {
      stopPendingIdsRef.current.delete(stream.id);
      setStopPendingIds((current) => {
        const next = new Set(current);
        next.delete(stream.id);
        return next;
      });
      setActionError(err.message || 'Unable to stop live stream. Please try again.');
    } finally {
      transitionRequestsRef.current.delete(stream.id);
      setActionLoadingId(null);
    }
  };

  const handleForceStop = async (stream: StreamRecord) => {
    if (transitionRequestsRef.current.has(stream.id)) return;
    transitionRequestsRef.current.add(stream.id);
    stopPendingIdsRef.current.add(stream.id);
    setStopPendingIds((current) => new Set(current).add(stream.id));
    setActionLoadingId(stream.id);
    setActionError(null);
    try {
      await apiClient.forceStopStream(stream.id);
      await loadStreams(false);
    } catch (err: any) {
      stopPendingIdsRef.current.delete(stream.id);
      setStopPendingIds((current) => {
        const next = new Set(current);
        next.delete(stream.id);
        return next;
      });
      setActionError(err.message || 'Unable to force stop stream. Please try again.');
    } finally {
      transitionRequestsRef.current.delete(stream.id);
      setActionLoadingId(null);
    }
  };

  // 4. Delete Stream action
  const handleDeleteStream = async (id: string) => {
    setActionLoadingId(id);
    setActionError(null);
    try {
      await apiClient.deleteStream(id);
      setDeleteConfirmId(null);
      await loadStreams(false);
    } catch (err: any) {
      setActionError(err.message || 'Failed to delete stream.');
    } finally {
      setActionLoadingId(null);
    }
  };

  // 5. Callback on successful creation or update from 3-step modal
  const handleModalSuccess = (savedStream: StreamRecord, autoStart: boolean) => {
    setEditingStream(null);
    loadStreams(false);
    if (autoStart) {
      handleStartLive(savedStream);
    }
  };

  const activeStatuses = ['queued', 'starting', 'active', 'live', 'running', 'reconnecting', 'stopping'];
  const liveStreams = streams.filter((s) => activeStatuses.includes(s.status));
  const readyStreams = streams.filter((s) => !activeStatuses.includes(s.status));
  const maxActiveStreams = subscriptionTier === 'business' ? 5 : subscriptionTier === 'pro' ? 3 : 1;

  const renderDashboard = () => (
    <div className="space-y-8 text-[15px] sm:text-base">
      {/* ==================================================================== */}
      {/* ==================================================================== */}
      {/* Cloud Studio Workspace Header                                         */}
      {/* ==================================================================== */}
      <section className="rounded-2xl bg-slate-900 border border-slate-700 p-6 sm:p-8">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-6">
          <div className="space-y-2 max-w-2xl">
            <h1 className="text-2xl sm:text-3xl font-bold text-white tracking-tight">
              Live Broadcasting Studio
            </h1>
            <p className="text-sm sm:text-base text-slate-400 leading-relaxed">
              Create and manage your broadcasts.
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap gap-3">
            <button
              onClick={() => {
                setEditingStream(null);
                setCreateVideoSourceMode('library');
                setIsCreateModalOpen(true);
              }}
              className="w-full sm:w-auto flex items-center justify-center space-x-2 px-5 py-3 rounded-xl bg-red-600 hover:bg-red-500 text-white font-semibold text-xs sm:text-sm transition-colors cursor-pointer shadow-sm"
            >
              <Plus className="w-4 h-4 stroke-[2.5]" />
              <span>Create Stream</span>
            </button>
            {onUploadVideo && (
              <button
                type="button"
                onClick={() => {
                  setEditingStream(null);
                  setCreateVideoSourceMode('upload');
                  onUploadVideo();
                }}
                className="w-full sm:w-auto flex items-center justify-center space-x-2 px-5 py-3 rounded-xl border border-violet-300/20 bg-white/[0.04] text-slate-100 font-semibold text-xs sm:text-sm transition-colors hover:bg-violet-400/10"
              >
                <Video className="w-4 h-4" />
                <span>Upload Video</span>
              </button>
            )}
          </div>
        </div>
      </section>

      {isFreeQuotaExhausted && !isPaidPlanActive && (
        <section role="alert" className="flex flex-col gap-3 rounded-2xl border border-amber-700/60 bg-amber-950/50 p-4 text-sm text-amber-100 sm:flex-row sm:items-center sm:justify-between">
          <span>Your Free streaming limit of 60 minutes has been reached. Upgrade to a paid plan to start streaming again.</span>
          {onOpenPlanModal && <button type="button" onClick={onOpenPlanModal} className="shrink-0 rounded-lg bg-amber-500 px-4 py-2 font-semibold text-slate-950 hover:bg-amber-400">Upgrade plan</button>}
        </section>
      )}

      {quotaProfileTier === 'free' && (
        <div className="text-xs text-slate-400">
          Free streaming: {Math.floor(freeQuotaUsedSeconds / 60)} of 60 minutes used · {Math.floor(freeQuotaRemainingSeconds / 60)} minutes remaining
        </div>
      )}

      {/* ==================================================================== */}
      {/* Studio Metrics & Infrastructure Health Overview                       */}
      {/* ==================================================================== */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <div className="p-5 sm:p-6 rounded-2xl bg-slate-900 border border-slate-800 space-y-1.5">
          <div className="text-sm font-medium text-slate-400">Active Broadcasts</div>
          <div className="text-2xl font-bold text-white font-mono flex items-center space-x-2">
            <span>{liveStreams.length}</span>
            <span className="text-sm font-normal text-slate-500">
              / {maxActiveStreams} Slots
            </span>
          </div>
          <div className="text-sm text-emerald-400 flex items-center space-x-1">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
            <span>Broadcast Engine Active</span>
          </div>
        </div>

        <div className="p-5 sm:p-6 rounded-2xl bg-slate-900 border border-slate-800 space-y-1.5">
          <div className="text-sm font-medium text-slate-400">Total Configured</div>
          <div className="text-2xl font-bold text-white font-mono">
            {streams.length}
          </div>
          <div className="text-sm text-slate-400">
            {readyStreams.length} Standby / Scheduled
          </div>
        </div>

        <div className="p-5 sm:p-6 rounded-2xl bg-slate-900 border border-slate-800 space-y-1.5">
          <div className="text-sm font-medium text-slate-400">Subscription Tier</div>
          <div className="text-2xl font-bold text-white capitalize">
            {subscriptionTier}
          </div>
          <div className="text-sm text-slate-400">
            {tierLimits.hour_limit && tierLimits.hour_limit > 0
              ? `${tierLimits.hour_limit} Hours Quota`
              : 'Continuous Unmetered'}
          </div>
        </div>

        <div className="p-5 sm:p-6 rounded-2xl bg-slate-900 border border-slate-800 space-y-1.5">
          <div className="text-sm font-medium text-slate-400">Platform Health</div>
          <div className="text-xl sm:text-2xl font-bold text-emerald-400 flex items-center space-x-1.5">
            <span className="w-2 h-2 rounded-full bg-emerald-400" />
            <span>Operational</span>
          </div>
          <div className="text-sm text-slate-400">
            Adaptive FFmpeg Output
          </div>
        </div>
      </div>

      {/* Global Error Banner (Friendly feedback) */}
      {visibleActionError && (
        <div className="p-4 rounded-2xl bg-red-950/70 border border-red-800 text-red-200 text-sm flex items-center justify-between shadow-lg">
          <div className="flex items-center space-x-2.5">
            <AlertCircle className="w-5 h-5 text-red-400 shrink-0" />
            <span>{visibleActionError}</span>
          </div>
          {visibleActionError.includes('Upgrade to a paid plan') && onOpenPlanModal && (
            <button onClick={onOpenPlanModal} className="ml-3 shrink-0 rounded-lg bg-amber-500 px-3 py-1.5 font-semibold text-slate-950 hover:bg-amber-400">
              Upgrade plan
            </button>
          )}
          <button
            onClick={() => setActionError(null)}
            className="text-red-400 hover:text-white font-bold px-2 py-1 cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {/* ==================================================================== */}
      {/* Active Subscription & Purchased Limits Status Banner */}
      {/* ==================================================================== */}
      {currentUser && (
        <div className="p-5 sm:p-6 rounded-3xl bg-slate-900/90 border border-slate-800 shadow-xl flex flex-col md:flex-row md:items-center justify-between gap-5">
          <div className="flex items-start sm:items-center space-x-3.5">
            <div
              className={`w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 border ${
                subscriptionTier === 'business'
                  ? 'bg-purple-500/10 border-purple-500/20 text-purple-400'
                  : subscriptionTier === 'pro'
                  ? 'bg-red-500/10 border-red-500/20 text-red-400'
                  : subscriptionTier === 'basic'
                  ? 'bg-blue-500/10 border-blue-500/20 text-blue-400'
                  : 'bg-emerald-500/10 border-emerald-500/20 text-emerald-400'
              }`}
            >
              <ShieldCheck className="w-5 h-5" />
            </div>

            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-base sm:text-lg font-extrabold text-white tracking-tight">
                  {subscriptionTier?.toUpperCase() ?? 'BASIC'} PLAN
                </span>
                <span className="text-xs font-mono uppercase px-2.5 py-1 rounded-full bg-emerald-950/80 text-emerald-300 border border-emerald-800/60 font-bold">
                  Status: Active (Unlocked)
                </span>
                {isBrandFree ? (
                  <span className="text-xs px-2.5 py-1 rounded-full bg-slate-800 text-slate-300 border border-slate-700">
                    Brand-Free
                  </span>
                ) : (
                  <span className="text-xs px-2.5 py-1 rounded-full bg-amber-950/80 text-amber-300 border border-amber-800/60">
                    Watermarked (Trial)
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-slate-400">
                <span className="flex items-center space-x-1">
                  <span className="text-slate-200 font-semibold">Active: {liveStreams.length} / {maxActiveStreams}</span>
                  <span>Streams</span>
                </span>
                <span>&middot;</span>
                <span className="flex items-center space-x-1">
                  <span className="text-slate-200 font-semibold">{tierLimits.video_limit}</span>
                  <span>Videos</span>
                </span>
                <span>&middot;</span>
                <span className="flex items-center space-x-1.5 text-sky-400 font-mono text-xs bg-sky-950/40 px-2.5 py-1 rounded-md border border-sky-800/40">
                  <Cloud className="w-3.5 h-3.5 text-sky-400" />
                  <span>R2 Direct Upload: Active</span>
                </span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 self-start md:self-center shrink-0">
            {onOpenTutorials && (
              <button
                onClick={onOpenTutorials}
                className="px-3.5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-sm font-semibold text-slate-200 hover:text-white border border-slate-700 transition-colors cursor-pointer flex items-center space-x-2"
                title="Watch Video Guides & 24/7 Setup Tutorials"
              >
                <BookOpen className="w-3.5 h-3.5 text-red-400" />
                <span>Video Tutorials</span>
              </button>
            )}
            {onOpenNotificationsModal && (
              <button
                onClick={onOpenNotificationsModal}
                className="px-3.5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-sm font-semibold text-slate-200 hover:text-white border border-slate-700 transition-colors cursor-pointer flex items-center space-x-2"
                title="Automated Expiry & 1-Click Renewal Alerts"
              >
                <Bell className="w-3.5 h-3.5 text-red-400" />
                <span>Expiry Alerts</span>
              </button>
            )}
            {onOpenPlanModal && (
              <button
                onClick={onOpenPlanModal}
                className="px-3.5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-sm font-semibold text-slate-200 hover:text-white border border-slate-700 transition-colors cursor-pointer flex items-center space-x-2"
              >
                <Zap className="w-3.5 h-3.5 text-amber-400" />
                <span>Change Plan</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* ==================================================================== */}
      {/* Live Stream Cards Section */}
      {/* ==================================================================== */}
      <section className="space-y-4">
        {/* Section Header */}
        <div className="flex items-center justify-between">
          <div className="flex items-center space-x-3">
            <h2 className="text-2xl font-bold text-white tracking-tight">Your Broadcasts</h2>
            <span className="text-xs font-semibold px-2.5 py-0.5 rounded-full bg-slate-800 text-slate-300 border border-slate-700">
              {streams.length} total
            </span>
          </div>

          <button
            onClick={() => loadStreams(true)}
            className="flex items-center space-x-1.5 px-3 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-xs text-slate-400 hover:text-slate-200 border border-slate-800 transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] hover:shadow-sm cursor-pointer"
            title="Refresh stream status"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin text-red-400' : ''}`} />
            <span className="hidden sm:inline">Refresh</span>
          </button>
        </div>

        {/* Loading State */}
        {isLoading && streams.length === 0 ? (
          <div className="p-12 text-center rounded-3xl bg-slate-900/50 border border-slate-800 space-y-3">
            <Loader2 className="w-8 h-8 text-red-500 animate-spin mx-auto" />
            <p className="text-sm text-slate-400">Loading your live broadcasts...</p>
          </div>
        ) : streams.length === 0 ? (
          /* ==================================================================== */
          /* Friendly Empty State */
          /* ==================================================================== */
          <div className="rounded-3xl bg-slate-900/60 border border-slate-800/80 p-8 sm:p-14 text-center space-y-5 shadow-lg">
            <div className="w-20 h-20 rounded-3xl bg-red-600/10 border border-red-500/20 text-red-500 flex items-center justify-center mx-auto shadow-inner">
              <Radio className="w-10 h-10 stroke-[1.75]" />
            </div>

            <div className="max-w-md mx-auto space-y-2">
              <h3 className="text-xl font-bold text-white">No Live Streams Yet</h3>
              <p className="text-sm text-slate-400">
                You haven't created any live broadcasts yet. Going live takes less than a minute: choose a video, connect your destination, and start broadcasting!
              </p>
            </div>

            <div className="pt-2 flex flex-col sm:flex-row items-center justify-center gap-3">
              <button
                onClick={() => {
                  setEditingStream(null);
                  setIsCreateModalOpen(true);
                }}
                className="w-full sm:w-auto inline-flex items-center justify-center space-x-2 px-6 py-3.5 rounded-2xl bg-red-600 hover:bg-red-500 text-white font-bold text-sm shadow-xl shadow-red-950/60 hover:shadow-red-500/25 transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] cursor-pointer"
              >
                <Plus className="w-4 h-4 stroke-[2.5]" />
                <span>Create Your First Live Stream</span>
              </button>

              {onOpenTutorials && (
                <button
                  type="button"
                  onClick={onOpenTutorials}
                  className="w-full sm:w-auto inline-flex items-center justify-center space-x-2 px-5 py-3.5 rounded-2xl bg-slate-800 hover:bg-slate-700 text-slate-200 hover:text-white font-semibold text-sm border border-slate-700 transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] cursor-pointer"
                >
                  <BookOpen className="w-4 h-4 text-red-400" />
                  <span>Watch 24/7 Setup Tutorials</span>
                </button>
              )}
            </div>
          </div>
        ) : (
          /* ==================================================================== */
          /* Stream Cards Grid */
          /* ==================================================================== */
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
            {streams.map((stream) => {
              const isLive = isConfirmedLiveStatus(stream.status);
              const isTransitioning = ['starting', 'stopping'].includes(stream.status);
              const isConfigurationLocked = isLive || isTransitioning;
              const streamMedia = stream as StreamRecord & {
                thumbnail?: string | null;
                thumbnailUrl?: string | null;
                thumbnail_url?: string | null;
                poster?: string | null;
                videoUrl?: string | null;
                streamUrl?: string | null;
                video?: string | Record<string, unknown> | null;
                source_url?: string | null;
                publicUrl?: string | null;
                public_url?: string | null;
                url?: string | null;
                key?: string | null;
                objectKey?: string | null;
                object_key?: string | null;
                normalized_object_key?: string | null;
                asset?: Record<string, unknown> | null;
                media?: Record<string, unknown> | null;
              };
              const streamVideo = typeof streamMedia.video === 'string' ? null : streamMedia.video;
              const nestedAssets: Array<Record<string, unknown>> = [streamMedia.asset, streamMedia.media, streamVideo]
                .filter((asset): asset is Record<string, unknown> => asset !== null && asset !== undefined);
              const getField = (source: Record<string, unknown> | undefined, ...keys: string[]) => keys.map((key) => source?.[key]);
              const getFirstMediaUrl = (values: unknown[]) => values.find(
                (value): value is string => typeof value === 'string' && Boolean(value.trim()),
              )?.trim() || null;
              const thumbnailUrl = getFirstMediaUrl([
                streamMedia.thumbnail_url, streamMedia.thumbnailUrl, streamMedia.thumbnail, streamMedia.poster,
                ...nestedAssets.flatMap((asset) => getField(asset, 'thumbnail_url', 'thumbnailUrl', 'thumbnail', 'poster')),
              ]);
              const videoReference = getFirstMediaUrl([
                streamMedia.video_url, streamMedia.videoUrl, streamMedia.streamUrl,
                ...getField(streamVideo || undefined, 'url', 'src', 'publicUrl', 'public_url', 'video_url', 'videoUrl'),
                ...nestedAssets.flatMap((asset) => getField(asset, 'video_url', 'videoUrl', 'source_url', 'url', 'publicUrl', 'public_url')),
                streamMedia.publicUrl, streamMedia.public_url, streamMedia.url,
              ]);
              const videoKey = getFirstMediaUrl([
                streamMedia.normalized_object_key, streamMedia.objectKey, streamMedia.object_key, streamMedia.key,
                ...nestedAssets.flatMap((asset) => getField(asset, 'normalized_object_key', 'objectKey', 'object_key', 'key')),
              ]);
              const videoUrl = videoReference || (videoKey && /^(?:https?:)?\/\//i.test(videoKey)
                ? videoKey
                : videoKey ? `/uploads/${videoKey.replace(/^\/+/, '')}` : '');
              const isActionLoading = actionLoadingId === stream.id;
              const isStopPending = stream.status === 'stopping' || stopPendingIds.has(stream.id);
              const showStoppingControl = isStopPending && !isLive && stream.status !== 'starting';
              const stoppingAt = stoppingSinceRef.current.get(stream.id);
              const canForceStop = stream.status === 'stopping'
                && typeof stoppingAt === 'number'
                && Number.isFinite(stoppingAt)
                && Date.now() - stoppingAt > 60_000;

              return (
                <div
                  key={stream.id}
                  className={`rounded-2xl border border-slate-700 transition-colors flex flex-col justify-between overflow-hidden ${isLive ? 'bg-slate-900' : 'bg-slate-900/70'}`}
                >
                  {/* Card Media Preview Header */}
                    <div className="relative">
                    <BroadcastCardMedia
                      title={stream.title}
                      thumbnailUrl={thumbnailUrl}
                      videoUrl={videoUrl}
                      orientation={stream.orientation}
                    />

                      {isLive && (
                        <div className="absolute bottom-3 left-3 z-10">
                          <LiveElapsedTimer
                            startedAt={(() => {
                              const timestamps = stream as StreamRecord & { last_started_at?: string | null };
                              return timestamps.last_started_at || null;
                            })()}
                          />
                        </div>
                      )}

                    {/* Status badge anchored to the outer preview, including vertical previews. */}
                    <div className="absolute top-3 left-3 z-10">
                      <div
                        className={`flex items-center space-x-1.5 px-2.5 py-1 rounded-md text-xs font-semibold uppercase tracking-wide border ${
                          isLive
                            ? 'bg-slate-950/80 border-emerald-500/50 text-emerald-400'
                            : 'bg-slate-950/80 border-slate-600 text-slate-300'
                        }`}
                      >
                        <span
                          className={`w-2 h-2 rounded-full ${
                            isLive ? 'bg-emerald-400 animate-pulse' : 'bg-slate-400'
                          }`}
                        />
                        <span>{isLive ? 'LIVE' : isTransitioning ? stream.status.toUpperCase() : 'STOPPED'}</span>
                      </div>
                    </div>
                  </div>

                  {/* Card Content Body */}
                  <div className="p-5 flex-1 flex flex-col justify-between space-y-4">
                    <div className="space-y-1.5">
                      <h3 className="text-base font-bold text-white line-clamp-1 tracking-tight" title={stream.title}>
                        {stream.title}
                      </h3>
                    </div>

                    {/* Buttons Section (Large, Friendly, Touch-First) */}
                    <div className="space-y-2 pt-2 border-t border-slate-800/80">
                      {/* Primary Toggle: Start Live / Stop Live */}
                        {isLive || (isTransitioning && stream.status !== 'stopping') ? (
                        <button
                          onClick={() => handleStopLive(stream)}
                          disabled={isActionLoading}
                      className="w-full flex items-center justify-center space-x-2 py-3 rounded-xl bg-rose-700 hover:bg-rose-600 disabled:opacity-60 text-white font-semibold text-sm transition-colors cursor-pointer"
                        >
                          {isActionLoading ? (
                            <>
                              <Loader2 className="w-4 h-4 animate-spin" />
                              <span>Stopping stream...</span>
                            </>
                          ) : (
                            <>
                              <Square className="w-4 h-4 fill-current" />
                          <span>Stop</span>
                            </>
                          )}
                        </button>
                      ) : showStoppingControl ? (
                        <div className="space-y-2">
                          <button
                            type="button"
                            disabled
                            className="w-full flex items-center justify-center space-x-2 py-3 rounded-xl bg-slate-700/70 text-slate-300 font-semibold text-sm cursor-not-allowed"
                          >
                            <Loader2 className="w-4 h-4 animate-spin" />
                            <span>Stopping...</span>
                          </button>
                          {canForceStop && (
                            <button
                              type="button"
                              onClick={() => handleForceStop(stream)}
                              disabled={isActionLoading}
                              className="w-full py-2 rounded-xl bg-amber-600 hover:bg-amber-500 disabled:opacity-60 text-white text-xs font-bold"
                            >
                              {isActionLoading ? 'Force stopping...' : 'Force Stop'}
                            </button>
                          )}
                        </div>
                      ) : isTransitioning ? (
                        <div className="space-y-2">
                          <button
                            disabled
                            className="w-full flex items-center justify-center space-x-2 py-3 rounded-2xl bg-slate-700/70 text-slate-300 font-bold text-sm cursor-not-allowed"
                          >
                            <Loader2 className="w-4 h-4 animate-spin" />
                          <span>{stream.status === 'stopping' ? 'Stopping...' : 'Starting...'}</span>
                          </button>
                          {canForceStop && (
                            <button
                              type="button"
                              onClick={() => handleForceStop(stream)}
                              disabled={isActionLoading}
                              className="w-full py-2 rounded-xl bg-amber-600 hover:bg-amber-500 disabled:opacity-60 text-white text-xs font-bold"
                            >
                              {isActionLoading ? 'Force stopping...' : 'Force Stop'}
                            </button>
                          )}
                        </div>
                      ) : isStopPending ? (
                        <button
                          type="button"
                          disabled
                          className="w-full flex items-center justify-center space-x-2 py-3 rounded-xl bg-slate-700/70 text-slate-300 font-semibold text-sm cursor-not-allowed"
                        >
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span>Stopping...</span>
                        </button>
                      ) : (
                        <button
                          onClick={() => handleStartLive(stream)}
                          disabled={isActionLoading || isStopPending || isFreeQuotaExhausted}
                          className="w-full flex items-center justify-center space-x-2 py-3 rounded-xl bg-red-600 hover:bg-red-500 disabled:opacity-60 text-white font-semibold text-sm transition-colors cursor-pointer"
                        >
                          {isActionLoading ? (
                            <>
                              <Loader2 className="w-4 h-4 animate-spin" />
                              <span>{isFreeQuotaExhausted ? 'Quota reached' : 'Start'}</span>
                            </>
                          ) : (
                            <>
                              <Play className="w-4 h-4 fill-current" />
                              <span>{isFreeQuotaExhausted ? 'Quota reached' : 'Start'}</span>
                            </>
                          )}
                        </button>
                      )}

                      {/* Secondary Action Buttons: Edit, Preview, and Delete */}
                      <div className="grid grid-cols-3 gap-2 pt-1">
                        {/* Edit Button */}
                        <button
                          onClick={() => {
                            setEditingStream(stream);
                            setIsCreateModalOpen(true);
                          }}
                          disabled={isConfigurationLocked}
                          title={isConfigurationLocked ? 'Stop the stream and wait until it is Ready before editing.' : 'Edit stream'}
                          className="flex items-center justify-center space-x-1.5 py-2 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-50 disabled:cursor-not-allowed text-slate-200 text-xs font-semibold transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] hover:shadow-md cursor-pointer"
                        >
                          <Pencil className="w-3.5 h-3.5 text-slate-400" />
                          <span>Edit</span>
                        </button>

                        {/* Preview Button */}
                        <button
                          onClick={() =>
                            setPreviewingStream({
                              title: stream.title,
                              videoUrl: stream.video_url,
                            })
                          }
                          className="flex items-center justify-center space-x-1.5 py-2 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] hover:shadow-md cursor-pointer"
                        >
                          <Eye className="w-3.5 h-3.5 text-slate-400" />
                          <span>Preview</span>
                        </button>

                        {/* Delete Button with inline confirmation */}
                        {deleteConfirmId === stream.id ? (
                          <button
                            onClick={() => handleDeleteStream(stream.id)}
                            disabled={isConfigurationLocked}
                            className="flex items-center justify-center space-x-1 py-2 px-3 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-bold transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] hover:shadow-lg hover:shadow-red-500/25 cursor-pointer"
                            title="Confirm delete"
                          >
                            <span>Confirm</span>
                          </button>
                        ) : (
                          <button
                            onClick={() => setDeleteConfirmId(stream.id)}
                            disabled={isConfigurationLocked}
                            className="flex items-center justify-center space-x-1.5 py-2 px-3 rounded-xl bg-slate-800 hover:bg-red-950/60 hover:text-red-300 disabled:opacity-50 disabled:cursor-not-allowed text-slate-400 text-xs font-semibold transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] hover:shadow-md cursor-pointer"
                            title={isConfigurationLocked ? 'Stop the stream and wait until it is Ready before deleting.' : 'Delete this stream'}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Delete</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );

  return (
    <div className="space-y-8 pb-12">
      {renderDashboard()}

      {/* ==================================================================== */}
      {/* 3-Step Guided Modal (Create / Edit Live Stream) */}
      {/* ==================================================================== */}
      <CreateLiveStreamModal
        isOpen={isCreateModalOpen}
        initialVideoSourceMode={createVideoSourceMode}
        onClose={() => {
          setIsCreateModalOpen(false);
          setEditingStream(null);
        }}
        onSuccess={handleModalSuccess}
        editingStream={editingStream}
        currentUser={currentUser}
      />

      {/* ==================================================================== */}
      {/* Friendly Video Preview Modal */}
      {/* ==================================================================== */}
      {previewingStream && (
        <VideoPreviewModal
          title={previewingStream.title}
          videoUrl={previewingStream.videoUrl}
          onClose={() => setPreviewingStream(null)}
        />
      )}

    </div>
  );
};

