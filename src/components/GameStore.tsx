import React, { useCallback, useEffect, useState } from 'react';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { Check, Copy, Download, Gamepad2, Loader2, X } from 'lucide-react';
import { apiClient, PaymentGatewayConfig, UserProfile } from '../services/apiClient';

type Game = { id: string; title: string; description: string | null; cover_image_url: string | null; category: string | null; price_bdt: number };
type GamePurchase = { game_id: string; payment_status: 'pending' | 'approved' | 'rejected' };

let gameStoreClient: SupabaseClient | null = null;
function getGameStoreClient() {
  const env = (import.meta as any).env || {};
  const url = env.VITE_SUPABASE_URL?.trim();
  const key = env.VITE_SUPABASE_ANON_KEY?.trim() || env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim();
  if (!url || !key) throw new Error('Game Store requires Supabase browser configuration.');
  return gameStoreClient ||= createClient(url, key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, storageKey: 'streempulse-auth' } });
}

export const GameStore: React.FC<{ currentUser: UserProfile | null; onRequestSignIn: () => void }> = ({ currentUser, onRequestSignIn }) => {
  const [games, setGames] = useState<Game[]>([]);
  const [categoryFilter, setCategoryFilter] = useState('All');
  const [purchases, setPurchases] = useState<GamePurchase[]>([]);
  const [selected, setSelected] = useState<Game | null>(null);
  const [gatewayConfigs, setGatewayConfigs] = useState<PaymentGatewayConfig[]>([]);
  const [gatewayConfigsLoading, setGatewayConfigsLoading] = useState(false);
  const [gatewayConfigsError, setGatewayConfigsError] = useState('');
  const [copiedPaymentNumber, setCopiedPaymentNumber] = useState(false);
  const [screenshot, setScreenshot] = useState<File | null>(null);
  const [method, setMethod] = useState('bKash');
  const [transactionId, setTransactionId] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const db = getGameStoreClient();
      const [catalogResult, purchaseResult] = await Promise.all([
        db.from('store_games').select('id,title,description,cover_image_url,category,price_bdt').eq('is_active', true).order('created_at', { ascending: false }),
        currentUser ? db.from('user_game_purchases').select('game_id,payment_status').eq('user_id', currentUser.id) : Promise.resolve({ data: [], error: null }),
      ]);
      if (catalogResult.error) throw catalogResult.error;
      if (purchaseResult.error) throw purchaseResult.error;
      setGames(catalogResult.data || []);
      setPurchases((purchaseResult.data || []) as GamePurchase[]);
      setError('');
    } catch (e: any) {
      setError(e?.message || 'Unable to load games. Apply the Game Store migration and verify Supabase configuration.');
    } finally {
      setLoading(false);
    }
  }, [currentUser?.id]);

  const gameCategories = Array.from(new Set(games
    .map((game) => game.category?.trim())
    .filter((category): category is string => Boolean(category))))
    .sort((a, b) => a.localeCompare(b));
  const visibleGames = games.filter((game) => categoryFilter === 'All' || game.category?.trim() === categoryFilter);

  useEffect(() => { void refresh(); }, [refresh]);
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

  const selectedPaymentNumber = gatewayConfigs.find((config) =>
    config.provider?.toLowerCase() === method.toLowerCase()
      && config.account_type?.toLowerCase() === 'personal'
      && config.is_active,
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

  const submitPurchase = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!currentUser) { onRequestSignIn(); return; }
    if (!selected) return;
    if (!screenshot) { setError('Please attach a payment screenshot before submitting.'); return; }
    setBusy(true);
    setError('');
    try {
      let screenshotUrl: string;
      try {
        screenshotUrl = await apiClient.uploadVideoPaymentScreenshot(screenshot);
      } catch (uploadError: any) {
        const reason = typeof uploadError?.message === 'string' && uploadError.message.trim()
          ? uploadError.message.trim()
          : 'Please check your connection and try again.';
        throw new Error(`Screenshot upload failed: ${reason}`);
      }
      const { error: insertError } = await getGameStoreClient().from('user_game_purchases').insert({
        user_id: currentUser.id,
        game_id: selected.id,
        payment_status: 'pending',
        payment_method: method.trim().toLowerCase(),
        transaction_id: transactionId.trim() || null,
        payment_screenshot_url: screenshotUrl,
      });
      if (insertError) throw insertError;
      setSelected(null);
      setScreenshot(null);
      setTransactionId('');
      await refresh();
    } catch (e: any) {
      setError(e?.code === '23505' ? 'A purchase request for this game already exists.' : e?.message || 'Unable to submit game purchase.');
    } finally {
      setBusy(false);
    }
  };

  const downloadGame = async (game: Game) => {
    if (!currentUser) { onRequestSignIn(); return; }
    setBusy(true);
    setError('');
    try {
      const { data, error: rpcError } = await getGameStoreClient().rpc('get_purchased_game_link', { p_game_id: game.id });
      if (rpcError) throw rpcError;
      if (typeof data !== 'string' || !data) throw new Error('No approved purchase was found for this game.');
      window.open(data, '_blank', 'noopener,noreferrer');
    } catch (e: any) {
      setError(e?.message || 'Could not retrieve the game download link.');
    } finally {
      setBusy(false);
    }
  };

  return <section className="space-y-7">
    <header><h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-white">Game Store</h1><p className="mt-2 text-sm text-slate-400">Browse downloadable games to play on your own device.</p></header>
    {error && <p role="alert" className="rounded-xl border border-red-800/70 bg-red-950/30 px-4 py-3 text-xs text-red-200">{error}</p>}
    {!loading && games.length > 0 && <div className="flex flex-wrap gap-1.5 border-b border-slate-800 pb-3" aria-label="Filter games by category">
      {['All', ...gameCategories].map((category) => <button key={category} type="button" onClick={() => setCategoryFilter(category)} aria-pressed={categoryFilter === category} className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${categoryFilter === category ? 'bg-slate-800 text-white' : 'text-slate-400 hover:bg-slate-900 hover:text-white'}`}>{category}</button>)}
    </div>}
    {loading ? <div className="flex justify-center py-16"><Loader2 className="h-6 w-6 animate-spin text-red-400" /></div> : games.length === 0 ? <div className="py-16 text-center text-sm text-slate-400">No games are available yet.</div> : visibleGames.length === 0 ? <div className="py-16 text-center text-sm text-slate-400">No games in this category.</div> :
      <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">{visibleGames.map((game) => {
        const purchase = purchases.find((item) => item.game_id === game.id);
        return <article key={game.id} className="overflow-hidden rounded-2xl border border-slate-800 bg-[#111522]">
          <div className="flex aspect-video items-center justify-center bg-slate-900">{game.cover_image_url ? <img src={game.cover_image_url} alt={game.title} className="h-full w-full object-cover" /> : <Gamepad2 className="h-12 w-12 text-slate-700" />}</div>
          <div className="space-y-3 p-4"><div><h2 className="font-semibold text-white">{game.title}</h2>{game.category?.trim() && <span className="mt-1 inline-block text-[11px] text-slate-500">{game.category.trim()}</span>}{game.description && <p className="mt-1 line-clamp-3 text-xs leading-relaxed text-slate-400">{game.description}</p>}</div>
            <strong className="block text-sm font-semibold text-white">৳{Number(game.price_bdt).toLocaleString()}</strong>
            {purchase?.payment_status === 'approved' ? <button disabled={busy} onClick={() => void downloadGame(game)} className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-60"><Download className="h-4 w-4" />Download Game</button> : purchase?.payment_status === 'pending' ? <button disabled className="w-full rounded-xl border border-amber-700/50 bg-amber-950/30 px-4 py-2.5 text-xs font-semibold text-amber-300">Approval Pending</button> : <button onClick={() => currentUser ? setSelected(game) : onRequestSignIn()} className="w-full rounded-xl bg-red-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-red-500">Buy Game</button>}
          </div>
        </article>;
      })}</div>}

    {selected && <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/85 p-4 backdrop-blur-sm" onMouseDown={(event) => { if (event.target === event.currentTarget) setSelected(null); }}><form onSubmit={submitPurchase} className="w-full max-w-md space-y-5 rounded-2xl border border-slate-800 bg-slate-900 p-5 shadow-2xl">
      <div className="flex items-start justify-between"><div><h2 className="font-bold text-white">Buy game</h2><p className="mt-1 text-xs text-slate-400">{selected.title} · ৳{Number(selected.price_bdt).toLocaleString()}</p></div><button type="button" onClick={() => setSelected(null)} aria-label="Close" className="text-slate-400 hover:text-white"><X className="h-5 w-5" /></button></div>
      <p className="text-xs leading-relaxed text-slate-400">Send the exact amount using your chosen payment method, then enter the transaction ID. Your game download will be available after approval.</p>
      <label className="block space-y-1.5 text-xs text-slate-300">Payment method<select value={method} onChange={(event) => setMethod(event.target.value)} className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-white"><option>bKash</option><option>Nagad</option><option>Rocket</option></select></label>
      <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-950 p-3"><div className="min-w-0"><span className="block text-[10px] font-medium uppercase tracking-wide text-slate-500">{method} · Personal</span><span className="mt-1 block truncate font-mono text-base font-bold tracking-wide text-white">{gatewayConfigsLoading ? 'Loading payment number…' : selectedPaymentNumber || 'Number unavailable'}</span></div><button type="button" onClick={() => void copyPaymentNumber()} disabled={!selectedPaymentNumber || gatewayConfigsLoading} className="flex shrink-0 items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-700 disabled:opacity-50">{copiedPaymentNumber ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}{copiedPaymentNumber ? 'Copied' : 'Copy'}</button></div>
      {gatewayConfigsError && <p className="text-[11px] text-amber-300">{gatewayConfigsError}</p>}
      <label className="block space-y-1.5 text-xs text-slate-300">Transaction ID <span className="text-slate-500">(optional)</span><input value={transactionId} onChange={(event) => setTransactionId(event.target.value)} className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-white placeholder:text-slate-600" placeholder="Enter transaction ID if available" /></label>
      <label className="block space-y-1.5 text-xs text-slate-300">Payment screenshot <span className="text-red-400">(required)</span><input type="file" accept="image/jpeg,image/png,image/webp" disabled={busy} onChange={(event) => {
        setError('');
        const file = event.target.files?.[0];
        if (!file) { setScreenshot(null); return; }
        if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) { setScreenshot(null); setError('Choose a JPEG, PNG, or WebP screenshot.'); return; }
        if (file.size <= 0 || file.size > 5 * 1024 * 1024) { setScreenshot(null); setError('Screenshot must be between 1 byte and 5 MB.'); return; }
        setScreenshot(file);
      }} className="block w-full text-xs text-slate-400 file:mr-3 file:rounded-lg file:border file:border-slate-700 file:bg-slate-800 file:px-3 file:py-2 file:text-xs file:font-semibold file:text-slate-200" />{screenshot && <span className="block truncate text-[11px] text-slate-400">{screenshot.name}</span>}</label>
      <button disabled={busy} className="w-full rounded-xl bg-red-600 px-4 py-3 text-xs font-semibold text-white hover:bg-red-500 disabled:opacity-60">{busy ? 'Submitting…' : 'Submit for approval'}</button>
    </form></div>}
  </section>;
};