import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { Check, Copy, Download, Film, ImagePlus, Loader2, Play, X } from 'lucide-react';
import { apiClient, PaymentGatewayConfig, UserProfile } from '../services/apiClient';

type StoreVideo = {
  id: string; title: string; description: string | null; thumbnail_url: string | null;
  preview_video_url: string | null; duration_label: string | null; resolution: string | null;
  format_type?: string | null; category?: string | null;
  price_bdt: number; is_active: boolean;
};
type Purchase = { id: string; video_id: string; payment_status: 'pending' | 'approved' | 'rejected'; payment_method: string | null; transaction_id: string | null };

let client: SupabaseClient | null = null;
function getClient() {
  const env = (import.meta as any).env || {};
  const url = env.VITE_SUPABASE_URL?.trim();
  const key = env.VITE_SUPABASE_ANON_KEY?.trim() || env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim();
  if (!url || !key) throw new Error('Video Store requires Supabase browser configuration.');
  return client ||= createClient(url, key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, storageKey: 'streempulse-auth' } });
}

export const VideoStore: React.FC<{ currentUser: UserProfile | null; onRequestSignIn: () => void }> = ({ currentUser, onRequestSignIn }) => {
  const [videos, setVideos] = useState<StoreVideo[]>([]);
  const [purchases, setPurchases] = useState<Purchase[]>([]);
  const [filter, setFilter] = useState<'all' | 'purchased'>('all');
  const [formatFilter, setFormatFilter] = useState<'All' | 'Shorts' | 'Live' | 'Videos'>('All');
  const [categoryFilter, setCategoryFilter] = useState('All Categories');
  const [selected, setSelected] = useState<StoreVideo | null>(null);
  const [preview, setPreview] = useState<StoreVideo | null>(null);
  const [method, setMethod] = useState('bKash');
  const [gatewayConfigs, setGatewayConfigs] = useState<PaymentGatewayConfig[]>([]);
  const [gatewayConfigsLoading, setGatewayConfigsLoading] = useState(false);
  const [gatewayConfigsError, setGatewayConfigsError] = useState('');
  const [copiedPaymentNumber, setCopiedPaymentNumber] = useState(false);
  const [transaction, setTransaction] = useState('');
  const [screenshot, setScreenshot] = useState<File | null>(null);
  const [screenshotPreview, setScreenshotPreview] = useState<string | null>(null);
  const [uploadingScreenshot, setUploadingScreenshot] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [failedThumbnailIds, setFailedThumbnailIds] = useState<Set<string>>(() => new Set());
  const [previewLoadState, setPreviewLoadState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const refreshRequestId = useRef(0);

  useEffect(() => () => {
    if (screenshotPreview) URL.revokeObjectURL(screenshotPreview);
  }, [screenshotPreview]);

  const refresh = useCallback(async () => {
    const requestId = ++refreshRequestId.current;
    try {
      const db = getClient();
      const [{ data: catalog, error: catalogError }, purchaseResult] = await Promise.all([
        db.from('store_videos').select('id,title,description,thumbnail_url,preview_video_url,duration_label,resolution,format_type,category,price_bdt,is_active').eq('is_active', true).order('created_at', { ascending: false }).order('id', { ascending: true }),
        currentUser ? db.from('user_video_purchases').select('id,video_id,payment_status,payment_method,transaction_id').eq('user_id', currentUser.id) : Promise.resolve({ data: [], error: null }),
      ]);
      if (catalogError) throw catalogError;
      if (purchaseResult.error) throw purchaseResult.error;
      if (requestId !== refreshRequestId.current) return;
      const nextVideos = (catalog || []) as StoreVideo[];
      setVideos((current) => current.length === nextVideos.length
        && current.every((video, index) => Object.keys(video).every((key) => video[key as keyof StoreVideo] === nextVideos[index]?.[key as keyof StoreVideo]))
        ? current
        : nextVideos);
      const nextPurchases = (purchaseResult.data || []) as Purchase[];
      setPurchases((current) => current.length === nextPurchases.length
        && current.every((purchase) => nextPurchases.some((next) => next.id === purchase.id
          && next.video_id === purchase.video_id
          && next.payment_status === purchase.payment_status
          && next.payment_method === purchase.payment_method
          && next.transaction_id === purchase.transaction_id))
        ? current
        : nextPurchases);
      setError('');
    } catch (e: any) {
      if (requestId === refreshRequestId.current) setError(e?.message || 'Unable to refresh the video catalog.');
    } finally {
      if (requestId === refreshRequestId.current) setLoading(false);
    }
  }, [currentUser?.id]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    if (!preview || previewLoadState !== 'loading') return;
    const timeout = window.setTimeout(() => setPreviewLoadState('failed'), 12000);
    return () => window.clearTimeout(timeout);
  }, [preview?.id, previewLoadState]);
  useEffect(() => {
    if (!selected) return;
    let cancelled = false;
    setGatewayConfigsLoading(true);
    setGatewayConfigsError('');
    void apiClient.getGatewayConfigs().then((configs) => {
      if (!cancelled) setGatewayConfigs(configs);
    }).catch((e: any) => {
      if (!cancelled) setGatewayConfigsError(e?.message || 'Unable to load current payment number.');
    }).finally(() => {
      if (!cancelled) setGatewayConfigsLoading(false);
    });
    return () => { cancelled = true; };
  }, [selected?.id]);
  useEffect(() => {
    if (!currentUser) return;
    const timer = window.setInterval(() => void refresh(), 10000);
    return () => window.clearInterval(timer);
  }, [currentUser?.id, refresh]);

  const submitPurchase = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!currentUser) { onRequestSignIn(); return; }
    if (!selected) return;
    if (!screenshot) {
      setError('Please attach a payment screenshot before submitting your purchase request.');
      return;
    }
    setBusy(true); setError('');
    try {
      setUploadingScreenshot(true);
      let paymentScreenshotUrl: string;
      try {
        paymentScreenshotUrl = await apiClient.uploadVideoPaymentScreenshot(screenshot);
      } catch (uploadError: any) {
        const reason = typeof uploadError?.message === 'string' && uploadError.message.trim()
          ? uploadError.message.trim()
          : 'Please check your connection and try again.';
        throw new Error(`Screenshot upload failed: ${reason}`);
      } finally {
        setUploadingScreenshot(false);
      }
      const { error: insertError } = await getClient().from('user_video_purchases').insert({ user_id: currentUser.id, video_id: selected.id, payment_status: 'pending', payment_method: method, transaction_id: transaction.trim() || null, payment_screenshot_url: paymentScreenshotUrl });
      if (insertError) throw insertError;
      setSelected(null); setTransaction(''); setScreenshot(null); setScreenshotPreview(null); await refresh();
    } catch (e: any) { setError(e?.code === '23505' ? 'An order for this video already exists.' : e?.message || 'Unable to submit purchase.'); }
    finally { setBusy(false); setUploadingScreenshot(false); }
  };

  const chooseScreenshot = (file?: File) => {
    setError('');
    if (!file) { setScreenshot(null); setScreenshotPreview(null); return; }
    const allowed = new Set(['image/jpeg', 'image/png', 'image/webp']);
    if (!allowed.has(file.type)) { setScreenshot(null); setScreenshotPreview(null); setError('Choose a JPEG, PNG, or WebP image.'); return; }
    if (file.size <= 0 || file.size > 5 * 1024 * 1024) { setScreenshot(null); setScreenshotPreview(null); setError('Screenshot must be between 1 byte and 5 MB.'); return; }
    setScreenshot(file);
    setScreenshotPreview(URL.createObjectURL(file));
  };

  const selectedPaymentNumber = gatewayConfigs.find((config) =>
    config.provider?.toLowerCase() === method.toLowerCase() && config.account_type?.toLowerCase() === 'personal' && config.is_active,
  )?.phone_number?.trim() || '';

  const copyPaymentNumber = async () => {
    if (!selectedPaymentNumber) return;
    try {
      await navigator.clipboard.writeText(selectedPaymentNumber);
      setCopiedPaymentNumber(true);
      window.setTimeout(() => setCopiedPaymentNumber(false), 1800);
    } catch {
      setError('Could not copy the payment number. Please copy it manually.');
    }
  };

  const download = async (video: StoreVideo) => {
    if (!currentUser) return onRequestSignIn();
    setBusy(true); setError('');
    try {
      const { data, error: rpcError } = await getClient().rpc('get_purchased_video_link', { p_video_id: video.id });
      if (rpcError) throw rpcError;
      if (typeof data !== 'string' || !data) throw new Error('No approved purchase was found for this video.');
      window.open(data, '_blank', 'noopener,noreferrer');
    } catch (e: any) { setError(e?.message || 'Could not retrieve the download link.'); }
    finally { setBusy(false); }
  };

  const categories = Array.from(new Set(['Gaming', 'Entertainment', ...videos.map((video) => video.category?.trim()).filter((category): category is string => Boolean(category))])).sort((a, b) => {
    if (a === 'Gaming') return -1;
    if (b === 'Gaming') return 1;
    if (a === 'Entertainment') return -1;
    if (b === 'Entertainment') return 1;
    return a.localeCompare(b);
  });
  const activeVideoCountsByCategory = videos.reduce<Record<string, number>>((counts, video) => {
    const category = video.category?.trim() || 'General';
    counts[category] = (counts[category] || 0) + 1;
    return counts;
  }, {});
  const categoryCountSummary = Object.entries(activeVideoCountsByCategory).sort(([categoryA], [categoryB]) => {
    if (categoryA === 'General') return 1;
    if (categoryB === 'General') return -1;
    return categoryA.localeCompare(categoryB);
  });
  const shownVideos = videos.filter((video) => {
    if (filter === 'purchased' && !purchases.some((p) => p.video_id === video.id && p.payment_status === 'approved')) return false;
    const format = video.format_type?.trim() || 'Videos';
    const category = video.category?.trim() || 'General';
    return (formatFilter === 'All' || format === formatFilter) && (categoryFilter === 'All Categories' || category === categoryFilter);
  });
  const closePreview = () => {
    setPreview(null);
    setPreviewLoadState('loading');
  };
  return <section className="space-y-7">
    <header><h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-white">Video Store</h1><p className="mt-2 text-sm text-slate-400">Ready-to-stream copyright-free videos for your 24/7 broadcasts.</p></header>
    <div className="flex gap-2 border-b border-slate-800">
      {(['all', 'purchased'] as const).map((value) => <button key={value} onClick={() => setFilter(value)} className={`px-4 py-2.5 text-xs font-semibold border-b-2 transition-colors ${filter === value ? 'border-red-500 text-white' : 'border-transparent text-slate-400 hover:text-white'}`}>{value === 'all' ? 'All Videos' : 'My Purchased Videos'}</button>)}
    </div>
    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex flex-wrap gap-1.5" aria-label="Filter by video format">
        {(['All', 'Shorts', 'Live', 'Videos'] as const).map((format) => <button key={format} onClick={() => setFormatFilter(format)} className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${formatFilter === format ? 'border-slate-600 bg-slate-800 text-white' : 'border-transparent text-slate-400 hover:bg-slate-900 hover:text-white'}`}>{format}</button>)}
      </div>
      <label className="flex items-center gap-2 text-xs text-slate-400">Category<select value={categoryFilter} onChange={(event) => setCategoryFilter(event.target.value)} className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-xs text-slate-200 focus:border-slate-600 focus:outline-none"><option>All Categories</option>{categories.map((category) => <option key={category}>{category}</option>)}</select></label>
    </div>
    {error && <p role="alert" className="rounded-xl border border-red-800/70 bg-red-950/30 px-4 py-3 text-xs text-red-200">{error}</p>}
    {loading && videos.length === 0 ? <div className="flex justify-center py-16"><Loader2 className="h-6 w-6 animate-spin text-red-400" /></div> : shownVideos.length === 0 ? <div className="py-16 text-center text-sm text-slate-400">{filter === 'purchased' ? 'Your approved purchases will appear here.' : 'No videos are available yet.'}</div> :
      <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">{shownVideos.map((video) => {
        const purchase = purchases.find((item) => item.video_id === video.id);
        return <article key={video.id} className="overflow-hidden rounded-2xl border border-slate-800 bg-[#111522]">
          <div className="relative aspect-video bg-slate-900">{video.thumbnail_url?.trim() && !failedThumbnailIds.has(video.id) ? <img src={video.thumbnail_url.trim()} alt={video.title} loading="lazy" onError={() => setFailedThumbnailIds((previous) => new Set(previous).add(video.id))} className="h-full w-full object-cover" /> : <div className="flex h-full items-center justify-center"><Film className="h-10 w-10 text-slate-700" /></div>}
            {video.preview_video_url?.trim() && <button onClick={() => { setPreviewLoadState('loading'); setPreview(video); }} className="absolute inset-0 flex items-center justify-center bg-black/20 text-white transition hover:bg-black/40" aria-label={`Preview ${video.title}`}><span className="flex h-12 w-12 items-center justify-center rounded-full bg-black/60"><Play className="h-5 w-5 fill-current" /></span></button>}
          </div>
          <div className="space-y-3 p-4"><div><h2 className="font-semibold text-white">{video.title}</h2>{video.description && <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-slate-400">{video.description}</p>}</div>
            <div className="flex items-center justify-between text-xs text-slate-400"><span>{video.duration_label || 'Video loop'}</span><span>{video.resolution || '1080p'}</span><strong className="text-sm font-semibold text-white">৳{Number(video.price_bdt).toLocaleString()}</strong></div>
            {(video.format_type?.trim() || video.category?.trim()) && <div className="flex gap-1.5">{video.format_type?.trim() && <span className="rounded-md border border-slate-800 bg-slate-950/60 px-2 py-1 text-[10px] text-slate-400">{video.format_type.trim()}</span>}{video.category?.trim() && <span className="rounded-md border border-slate-800 bg-slate-950/60 px-2 py-1 text-[10px] text-slate-400">{video.category.trim()}</span>}</div>}
            {purchase?.payment_status === 'approved' ? <button disabled={busy} onClick={() => void download(video)} className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-60"><Download className="h-4 w-4" />Download Video</button> : purchase?.payment_status === 'pending' ? <button disabled className="w-full rounded-xl border border-amber-700/50 bg-amber-950/30 px-4 py-2.5 text-xs font-semibold text-amber-300">Approval Pending</button> : <button onClick={() => currentUser ? setSelected(video) : onRequestSignIn()} className="w-full rounded-xl bg-red-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-red-500">Buy Now</button>}
          </div>
        </article>;
      })}</div>}
    {!loading && categoryCountSummary.length > 0 && <div className="border-t border-slate-800 pt-4" aria-label="Active video counts by category"><div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-slate-500">{categoryCountSummary.map(([category, count]) => <span key={category}>{category} · {count}</span>)}</div></div>}

    {selected && <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/85 p-4 backdrop-blur-sm" onMouseDown={(e) => { if (e.target === e.currentTarget) setSelected(null); }}><form onSubmit={submitPurchase} className="w-full max-w-md space-y-5 rounded-2xl border border-slate-800 bg-slate-900 p-5 shadow-2xl">
      <div className="flex items-start justify-between"><div><h2 className="font-bold text-white">Purchase video</h2><p className="mt-1 text-xs text-slate-400">{selected.title} · ৳{Number(selected.price_bdt).toLocaleString()}</p></div><button type="button" onClick={() => setSelected(null)} aria-label="Close" className="text-slate-400 hover:text-white"><X className="h-5 w-5" /></button></div>
      <p className="text-xs leading-relaxed text-slate-400">Send the exact amount using your chosen payment method, then enter the transaction ID. Your download unlocks after approval.</p>
      <label className="block space-y-1.5 text-xs text-slate-300">Payment method<select value={method} onChange={(e) => setMethod(e.target.value)} className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-white"><option>bKash</option><option>Nagad</option><option>Rocket</option></select></label>
      <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-950 p-3"><div className="min-w-0"><span className="block text-[10px] font-medium uppercase tracking-wide text-slate-500">{method} · Personal</span><span className="mt-1 block truncate font-mono text-base font-bold tracking-wide text-white">{gatewayConfigsLoading ? 'Loading payment number…' : selectedPaymentNumber || 'Number unavailable'}</span></div><button type="button" onClick={() => void copyPaymentNumber()} disabled={!selectedPaymentNumber || gatewayConfigsLoading} className="flex shrink-0 items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-700 disabled:opacity-50">{copiedPaymentNumber ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}{copiedPaymentNumber ? 'Copied' : 'Copy'}</button></div>
      {gatewayConfigsError && <p className="text-[11px] text-amber-300">{gatewayConfigsError}</p>}
      <label className="block space-y-1.5 text-xs text-slate-300">Transaction ID <span className="text-slate-500">(optional)</span><input value={transaction} onChange={(e) => setTransaction(e.target.value)} className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-white placeholder:text-slate-600" placeholder="Enter transaction ID if available" /></label>
      <div className="space-y-2"><label htmlFor="video-payment-screenshot" className="block text-xs font-medium text-slate-300">Payment Screenshot <span className="text-red-400">(required)</span><span className="ml-1 text-slate-500">JPEG, PNG, or WebP · max 5 MB</span></label><input id="video-payment-screenshot" type="file" accept="image/jpeg,image/png,image/webp" aria-required="true" disabled={busy} onChange={(e) => chooseScreenshot(e.target.files?.[0])} className="block w-full cursor-pointer text-xs text-slate-400 file:mr-3 file:rounded-lg file:border file:border-slate-700 file:bg-slate-800 file:px-3 file:py-2 file:text-xs file:font-semibold file:text-slate-200 hover:file:bg-slate-700" />{screenshot && <div className="flex items-center gap-3 rounded-xl border border-slate-800 bg-slate-950 p-2.5"><ImagePlus className="h-4 w-4 shrink-0 text-emerald-400" />{screenshotPreview && <img src={screenshotPreview} alt="Payment screenshot preview" className="h-10 w-14 rounded-md object-cover" />}<span className="min-w-0 flex-1 truncate text-[11px] text-slate-300">{screenshot.name} · {(screenshot.size / 1024).toFixed(0)} KB</span><button type="button" disabled={busy} onClick={() => { chooseScreenshot(); const input = document.getElementById('video-payment-screenshot') as HTMLInputElement | null; if (input) input.value = ''; }} className="text-[11px] text-red-400 hover:text-red-300">Remove</button></div>}{uploadingScreenshot && <p className="flex items-center gap-2 text-[11px] text-slate-400"><Loader2 className="h-3.5 w-3.5 animate-spin" />Uploading screenshot securely to R2…</p>}</div>
      <button disabled={busy} className="w-full rounded-xl bg-red-600 px-4 py-3 text-xs font-semibold text-white hover:bg-red-500 disabled:opacity-60">{busy ? uploadingScreenshot ? 'Uploading screenshot…' : 'Submitting…' : 'Submit for approval'}</button>
    </form></div>}
    {preview?.preview_video_url?.trim() && <div className="fixed inset-0 z-[90] flex items-center justify-center bg-slate-950/90 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) closePreview(); }}><div className="w-full max-w-4xl overflow-hidden rounded-2xl border border-slate-800 bg-slate-900"><div className="flex items-center justify-between p-3"><span className="text-sm font-semibold text-white">{preview.title} preview</span><button onClick={closePreview} aria-label="Close preview" className="text-slate-400 hover:text-white"><X className="h-5 w-5" /></button></div><div className="relative flex min-h-48 items-center justify-center bg-black">{previewLoadState === 'failed' ? <div className="flex flex-col items-center gap-2 text-slate-500"><Film className="h-8 w-8" /><span className="text-xs">Preview unavailable</span></div> : <><video className="block max-h-[75vh] w-full bg-black" controls autoPlay src={preview.preview_video_url.trim()} onLoadedData={() => setPreviewLoadState('ready')} onError={() => setPreviewLoadState('failed')} /><div aria-hidden="true" className="pointer-events-none absolute inset-0 flex items-center justify-center"><span className="select-none text-4xl font-extrabold tracking-wider text-white/45 drop-shadow-[0_2px_5px_rgba(0,0,0,0.95)] sm:text-5xl md:text-6xl">StreamPulse</span></div></>}</div></div></div>}
  </section>;
};