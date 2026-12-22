import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bell, BellOff, BookOpen, Clock } from 'lucide-react';
import { NotificationModal } from './components/NotificationModal';
import { ThCandleChart, type ChartOverlaySetup } from './components/ThCandleChart';
import { ThGuideModal } from './components/ThGuideModal';
import {
  formatCountdown,
  formatMyt,
  getThWindowStatus,
  type SnrLevel,
  type ThScanResult,
  type ThSetup,
} from './lib/tradingHoursEngine';
import type { Candle, MultiTfResponse, PushPreferences, RiskTier, Timeframe } from './types/trading';
import {
  getBrowserNotificationPermission,
  getExistingPushSubscription,
  playSetupChime,
  registerServiceWorker,
  sendBrowserNotification,
  sendTestWebPush,
  subscribeToWebPush,
  unsubscribeFromWebPush,
  updatePushTierPreferences,
  type NotificationPermissionState,
} from './utils/notifications';

import type { LifecycleSnapshot } from './lib/setupLifecycle';
type ScanResponse = ThScanResult & { mode: string; chartLevels: SnrLevel[]; lifecycle?: LifecycleSnapshot };

const STORAGE_PREFS = 'trading_hours_live_prefs_v1';
const TIERS: readonly RiskTier[] = ['low', 'medium', 'high'];
const TIER_ACCENT: Record<RiskTier, string> = { low: 'text-[#15803D]', medium: 'text-[#B45309]', high: 'text-[#BE185D]' };
const CHART_TFS: Timeframe[] = ['M1', 'M5', 'M15', 'H1', 'H4'];

interface Toast { id: string; title: string; body: string }

function loadPrefs(): { lotSize?: number; pushPrefs?: PushPreferences } {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_PREFS) ?? '{}') ?? {};
  } catch {
    return {};
  }
}

export default function App() {
  const initialPrefs = useMemo(() => loadPrefs(), []);
  const [scan, setScan] = useState<ScanResponse | null>(null);
  const [market, setMarket] = useState<MultiTfResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const [lastTickAt, setLastTickAt] = useState(0);
  const [pulse, setPulse] = useState<'up' | 'down' | null>(null);
  const prevPrice = useRef<number | null>(null);
  const [chartTf, setChartTf] = useState<Timeframe>('M5');
  const [selectedTier, setSelectedTier] = useState<RiskTier>('low');
  const [lotSize, setLotSize] = useState<number>(initialPrefs.lotSize ?? 0.01);
  const [guideOpen, setGuideOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const seenIds = useRef<Set<string> | null>(null);
  const candleFetchAt = useRef(0);

  const [pushPrefs, setPushPrefs] = useState<PushPreferences>(
    initialPrefs.pushPrefs ?? { enabled: false, tiers: { low: true, medium: true, high: true } }
  );
  const [permission, setPermission] = useState<NotificationPermissionState>(() => getBrowserNotificationPermission());
  const [isSubscribed, setIsSubscribed] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushMsg, setPushMsg] = useState<string | null>(null);

  useEffect(() => {
    registerServiceWorker().then(async () => {
      setIsSubscribed(Boolean(await getExistingPushSubscription()));
      setPermission(getBrowserNotificationPermission());
    });
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_PREFS, JSON.stringify({ lotSize, pushPrefs }));
    } catch {
      /* ignore */
    }
  }, [lotSize, pushPrefs]);

  // 1-second clock
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(t);
  }, []);

  const toast = useCallback((title: string, body: string, notify: boolean) => {
    const id = String(Date.now()) + Math.random().toString(36).slice(2, 6);
    setToasts((p) => [{ id, title, body }, ...p].slice(0, 3));
    if (notify) {
      sendBrowserNotification(title, body, id);
      playSetupChime('setup');
    }
    window.setTimeout(() => setToasts((p) => p.filter((x) => x.id !== id)), 8000);
  }, []);

  // Per-second live scan polling
  useEffect(() => {
    let active = true;
    let inFlight = false;
    const tick = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const res = await fetch('/api/th/scan', { cache: 'no-store' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = (await res.json()) as ScanResponse;
        if (!active) return;
        setError(null);
        setScan(data);
        setLastTickAt(Date.now());
        if (prevPrice.current !== null && data.price !== prevPrice.current) {
          setPulse(data.price > prevPrice.current ? 'up' : 'down');
        }
        prevPrice.current = data.price;

        const current = new Set<string>();
        for (const t of TIERS) {
          const s = data.tiers[t].setup;
          if (s) {
            current.add(s.id + '::NEW');
            if (s.hitTp1) current.add(s.id + '::TP1');
            if (s.hitTp2) current.add(s.id + '::TP2');
          }
        }
        for (const r of data.lifecycle?.recentResolved ?? []) {
          current.add(r.id + '::' + r.outcome);
        }
        if (seenIds.current === null) {
          seenIds.current = current;
        } else {
          for (const t of TIERS) {
            const s = data.tiers[t].setup;
            if (!s) continue;
            const allowNotify = pushPrefs.enabled && pushPrefs.tiers[t];
            if (!seenIds.current.has(s.id + '::NEW')) {
              seenIds.current.add(s.id + '::NEW');
              toast(
                `⏰ Setup TH ${s.direction} · ${s.tierLabel}`,
                `${s.setupType} · Entry ${s.zoneBottom.toFixed(2)}–${s.zoneTop.toFixed(2)} · SL ${s.slPrice.toFixed(2)} · TP1 ${s.tp1Price.toFixed(2)}`,
                allowNotify
              );
            }
            if (s.hitTp1 && !seenIds.current.has(s.id + '::TP1')) {
              seenIds.current.add(s.id + '::TP1');
              toast(
                `🎯 HIT TP1 (+50p) · ${s.direction} (${s.tierLabel})`,
                `TP1 ${s.tp1Price.toFixed(2)} dicapai · baki ke TP2 ${s.tp2Price.toFixed(2)} / TP3 ${s.tp3Price.toFixed(2)}`,
                allowNotify
              );
            }
            if (s.hitTp2 && !seenIds.current.has(s.id + '::TP2')) {
              seenIds.current.add(s.id + '::TP2');
              toast(
                `🎯 HIT TP2 (+100p) · ${s.direction} (${s.tierLabel})`,
                `TP2 ${s.tp2Price.toFixed(2)} dicapai · baki ke TP3 ${s.tp3Price.toFixed(2)}`,
                allowNotify
              );
            }
          }
          for (const r of data.lifecycle?.recentResolved ?? []) {
            const key = r.id + '::' + r.outcome;
            if (!seenIds.current.has(key)) {
              seenIds.current.add(key);
              const allowNotify = pushPrefs.enabled && pushPrefs.tiers[r.tier];
              if (r.outcome === 'HIT_TP3') {
                toast(
                  `🏆 HIT TP3 (+150p) · ${r.direction} (${r.tier.toUpperCase()})`,
                  `Setup selesai pada ${r.triggerPrice.toFixed(2)} · kunci dibuka untuk setup baharu.`,
                  allowNotify
                );
              } else if (r.outcome === 'HIT_SL') {
                toast(
                  `🛑 HIT SL · ${r.direction} (${r.tier.toUpperCase()})`,
                  `SL ${r.slPrice.toFixed(2)} terkena (live ${r.triggerPrice.toFixed(2)}) · kunci dibuka untuk setup baharu.`,
                  allowNotify
                );
              }
            }
          }
        }

        if (Date.now() - candleFetchAt.current > 2000) {
          candleFetchAt.current = Date.now();
          const m = await fetch('/api/market/multi?instrument=XAU_USD', { cache: 'no-store' });
          if (m.ok && active) setMarket((await m.json()) as MultiTfResponse);
        }
      } catch (e) {
        if (active) setError((e as Error).message);
      } finally {
        inFlight = false;
      }
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, [toast, pushPrefs]);

  const win = getThWindowStatus(now);
  const price = scan?.price ?? null;
  const bid = market?.bid ?? null;
  const ask = market?.ask ?? null;
  const live = scan?.mode === 'tradingview_oanda' || scan?.mode === 'oanda';
  const fresh = lastTickAt > 0 && now - lastTickAt < 5000;
  const secLeft = 60 - Math.floor((now + 8 * 3600_000) / 1000) % 60;

  const overlays: ChartOverlaySetup[] = scan
    ? TIERS.flatMap((t) => (scan.tiers[t].setup ? [{ tier: t, setup: scan.tiers[t].setup as ThSetup }] : []))
    : [];
  const candles: Candle[] = market?.candlesByTf?.[chartTf] ?? [];

  const toggleMaster = async () => {
    setPushBusy(true);
    setPushMsg(null);
    try {
      if (!pushPrefs.enabled) {
        const next = { ...pushPrefs, enabled: true };
        const r = await subscribeToWebPush(next);
        setPermission(r.permission);
        setIsSubscribed(r.subscribed);
        setPushPrefs(next);
        setPushMsg(r.message);
      } else {
        await unsubscribeFromWebPush();
        setIsSubscribed(false);
        setPushPrefs((p) => ({ ...p, enabled: false }));
        setPushMsg('Push Notification telah dinyahaktifkan.');
      }
    } finally {
      setPushBusy(false);
    }
  };
  const toggleTier = async (tier: RiskTier) => {
    const next = { ...pushPrefs, tiers: { ...pushPrefs.tiers, [tier]: !pushPrefs.tiers[tier] } };
    setPushPrefs(next);
    if (isSubscribed) await updatePushTierPreferences(next);
  };
  const testPush = async () => {
    setPushBusy(true);
    try {
      const r = await sendTestWebPush({ title: '⏰ Trading Hours Live · Ujian Notifikasi', body: 'Makluman setup CSC Trading Hours XAUUSD sedia.' });
      setPushMsg(r.message);
      toast('⏰ Trading Hours Live · Ujian', r.ok ? 'Web Push ujian dihantar.' : 'Notifikasi dalam aplikasi dipaparkan.', true);
    } finally {
      setPushBusy(false);
    }
  };

  const pushOn = pushPrefs.enabled;

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-[#0F172A]">
      <header className="sticky top-0 z-30 border-b border-[#E2E8F0] bg-white/95 backdrop-blur-sm">
        <div className="mx-auto flex h-14 max-w-[1440px] items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex items-baseline gap-2">
            <span className="text-base font-bold tracking-tight sm:text-lg">⏰ Trading Hours Live</span>
            <span className="hidden text-xs text-[#64748B] sm:inline">CSC Trading Hours · XAUUSD</span>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => setGuideOpen(true)} className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[#CBD5E1] bg-white px-3 py-2 text-xs font-semibold hover:bg-[#F8FAFC]">
              <BookOpen className="h-3.5 w-3.5" /> <span className="hidden sm:inline">Panduan TH</span><span className="sm:hidden">TH</span>
            </button>
            <button type="button" onClick={() => setNotifOpen(true)} className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md px-3 py-2 text-xs font-semibold ${pushOn ? 'bg-[#1E3A8A] text-white' : 'border border-[#CBD5E1] bg-white'}`}>
              {pushOn ? <Bell className="h-3.5 w-3.5" /> : <BellOff className="h-3.5 w-3.5" />}
              {pushOn ? 'Push Aktif' : 'Notifikasi'}
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1440px] space-y-4 px-4 py-4 sm:px-6">
        {error && <div className="rounded-md border border-[#FECACA] bg-[#FEF2F2] px-3 py-2 text-xs text-[#B91C1C]">Sambungan terganggu ({error}). Cuba semula setiap saat…</div>}

        {/* Live price + TH window */}
        <section className="grid grid-cols-1 gap-3 lg:grid-cols-3">
          <div className="rounded-lg border border-[#E2E8F0] bg-white p-4">
            <div className="flex items-center justify-between text-xs text-[#64748B]">
              <span className="font-medium">XAUUSD · OANDA (TradingView)</span>
              <span className="inline-flex items-center gap-1.5">
                <span className={`inline-block h-2 w-2 rounded-full ${live && fresh ? 'animate-pulse bg-[#16A34A]' : 'bg-[#F59E0B]'}`} />
                {live && fresh ? 'LIVE · 1s' : scan ? 'Menyambung…' : 'Memuat…'}
              </span>
            </div>
            <div className={`mt-1 font-mono text-4xl font-bold tabular-nums transition-colors ${pulse === 'up' ? 'text-[#15803D]' : pulse === 'down' ? 'text-[#B91C1C]' : 'text-[#0F172A]'}`} data-testid="live-price">
              {price !== null ? price.toFixed(2) : '—'}
            </div>
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs tabular-nums text-[#475569]">
              <span>Bid {bid !== null ? bid.toFixed(2) : '—'}</span>
              <span>Ask {ask !== null ? ask.toFixed(2) : '—'}</span>
              {market && <span className={market.changePct >= 0 ? 'text-[#15803D]' : 'text-[#B91C1C]'}>{market.changePct >= 0 ? '+' : ''}{market.changePct.toFixed(2)}%</span>}
              <span>Suapan: {scan?.mode ?? '—'}</span>
            </div>
            <div className="mt-2 flex items-center gap-2 text-xs text-[#64748B]">
              <Clock className="h-3.5 w-3.5" />
              <span className="font-mono tabular-nums" data-testid="myt-clock">{formatMyt(now, true)} MYT</span>
              <span>· candle M1 tutup dalam <span className="font-mono tabular-nums">{secLeft}s</span></span>
            </div>
          </div>

          <div className={`rounded-lg border p-4 ${win.active ? 'border-[#16A34A] bg-[#F0FDF4]' : 'border-[#E2E8F0] bg-white'}`}>
            <div className="text-xs font-semibold tracking-wide text-[#64748B]">{win.statusLabel}</div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="font-mono text-3xl font-bold tabular-nums">{win.active ? win.current?.centreLabel : win.next.centreLabel}</span>
              <span className="text-sm text-[#475569]">{win.active ? win.current?.label : win.next.label} · {win.active ? win.current?.strength : win.next.strength}</span>
            </div>
            <div className="mt-2 text-xs text-[#475569]">
              {win.active ? 'Window tamat dalam ' : 'Window dibuka dalam '}
              <span className="font-mono text-base font-semibold tabular-nums text-[#0F172A]" data-testid="th-countdown">{formatCountdown(win.countdownMs)}</span>
            </div>
            {win.active && <div className="mt-1 text-[11px] text-[#64748B]">Seterusnya: {win.next.centreLabel}</div>}
            <div className="mt-2 flex gap-1">
              {[0, 15, 30, 45].map((m) => {
                const cur = (win.active ? win.current?.minute : -1) === m;
                return <span key={m} className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${cur ? 'bg-[#16A34A] text-white' : 'bg-[#F1F5F9] text-[#475569]'}`}>:{String(m).padStart(2, '0')}</span>;
              })}
            </div>
          </div>

          <div className="rounded-lg border border-[#E2E8F0] bg-white p-4 text-xs">
            <div className="font-semibold text-[#64748B]">SESI & STRUKTUR</div>
            {scan ? (
              <dl className="mt-2 grid grid-cols-2 gap-y-1.5">
                <dt className="text-[#64748B]">Sesi semasa</dt><dd className="font-medium">{scan.session.currentSession}</dd>
                <dt className="text-[#64748B]">Musim</dt><dd>{scan.session.seasonLabel}</dd>
                <dt className="text-[#64748B]">Trend aktif</dt><dd className="font-medium">{scan.trend.label}</dd>
                <dt className="text-[#64748B]">Arah H4</dt><dd className="font-medium">{scan.h4.label}</dd>
                <dt className="text-[#64748B]">H1 {scan.hourlyPath.hourLabel} path</dt><dd className="font-medium" data-testid="hourly-path">{scan.hourlyPath.pathLabel}{scan.hourlyPath.sourceTf ? ` · ${scan.hourlyPath.sourceTf}` : ''}</dd>
                <dt className="text-[#64748B]">Daily Open</dt><dd className="font-mono" data-testid="daily-open">{scan.sessionLevels.dayOpen?.toFixed(2) ?? '—'}</dd>
                <dt className="text-[#64748B]">Daily H / L</dt><dd className="font-mono">{scan.sessionLevels.dayHigh?.toFixed(2) ?? '—'} / {scan.sessionLevels.dayLow?.toFixed(2) ?? '—'}</dd>
                <dt className="text-[#64748B]">Struktur H1</dt><dd>{scan.h1.label}</dd>
                <dt className="text-[#64748B]">M15 / M5</dt><dd>{scan.m15.label} / {scan.m5.label}</dd>
                <dt className="text-[#64748B]">Asia H / L</dt><dd className="font-mono">{scan.sessionLevels.asiaHigh?.toFixed(2) ?? '—'} / {scan.sessionLevels.asiaLow?.toFixed(2) ?? '—'}</dd>
                <dt className="text-[#64748B]">Prev Day H / L</dt><dd className="font-mono">{scan.sessionLevels.prevDayHigh?.toFixed(2) ?? '—'} / {scan.sessionLevels.prevDayLow?.toFixed(2) ?? '—'}</dd>
                <dt className="text-[#64748B]">Sesi seterusnya</dt><dd>{scan.session.nextEvent ? `${scan.session.nextEvent.label} ${scan.session.nextEvent.timeLabel}` : '—'}</dd>
              </dl>
            ) : <p className="mt-2 text-[#64748B]">Memuatkan…</p>}
          </div>
        </section>

        {/* Chart */}
        <section className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex rounded-md border border-[#E2E8F0] bg-white p-0.5">
              {CHART_TFS.map((tf) => (
                <button key={tf} type="button" onClick={() => setChartTf(tf)} className={`cursor-pointer rounded px-3 py-1 font-mono text-xs font-medium ${chartTf === tf ? 'bg-[#1E3A8A] text-white' : 'text-[#64748B]'}`}>{tf}</button>
              ))}
            </div>
            <span className="text-[11px] text-[#64748B]">Imbasan M1/M5/M15/H1/H4 setiap saat · guna candle tertutup terkini</span>
          </div>
          <ThCandleChart candles={candles} timeframe={chartTf} levels={scan?.chartLevels ?? []} overlays={overlays} selectedTier={selectedTier} livePrice={price} />
        </section>

        {/* Risk tiers */}
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold tracking-tight">Imbasan 3 Tahap Risiko (CSC Trading Hours)</h2>
              <p className="text-xs text-[#64748B]">Setiap tahap guna level & confirmation TF berbeza. Tiada setup rekaan jika syarat TH belum lengkap.</p>
            </div>
            <div className="flex items-center gap-2 text-xs">
              <span className="text-[#64748B]">Saiz lot:</span>
              <div className="inline-flex rounded-md border border-[#E2E8F0] bg-[#F8FAFC] p-0.5">
                {[0.01, 0.05, 0.1].map((l) => (
                  <button key={l} type="button" onClick={() => setLotSize(l)} className={`cursor-pointer rounded px-2.5 py-1 font-mono text-xs ${lotSize === l ? 'bg-white shadow-xs' : 'text-[#64748B]'}`}>{l.toFixed(2)}</button>
                ))}
              </div>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            {TIERS.map((t) => {
              const r = scan?.tiers[t];
              const s = r?.setup ?? null;
              const sel = selectedTier === t;
              const mult = lotSize / 0.01;
              return (
                <button key={t} type="button" data-testid={`risk-card-${t}`} onClick={() => setSelectedTier(t)} className={`flex h-full cursor-pointer flex-col rounded-lg border p-4 text-left ${sel ? 'border-[#1E3A8A] ring-1 ring-[#1E3A8A] bg-white' : 'border-[#E2E8F0] bg-white hover:border-[#CBD5E1]'}`}>
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className={`text-sm font-semibold ${TIER_ACCENT[t]}`}>{r?.tierLabel ?? t}</div>
                      <p className="mt-0.5 text-xs text-[#64748B]">{r?.subtitle ?? ''}</p>
                    </div>
                    {s ? (
                      <span className={`font-mono text-xs font-bold ${s.direction === 'BUY' ? 'text-[#1D4ED8]' : 'text-[#BE185D]'}`}>{s.direction}</span>
                    ) : (
                      <span className="text-[11px] font-semibold text-[#64748B]">Menunggu</span>
                    )}
                  </div>
                  {s ? (
                    <>
                      <div className="mt-2 text-[11px] text-[#475569]"><span className="font-medium text-[#0F172A]">{s.setupType}</span> · {s.level.origin} <span className="font-mono">{s.level.price.toFixed(2)}</span></div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        {s.locked && (
                          <span className="inline-flex items-center rounded bg-[#EEF2FF] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#1E3A8A]">
                            {s.hitTp2 ? 'HIT TP2 ✓' : s.hitTp1 ? 'HIT TP1 ✓' : s.entered ? 'LOCKED · RUNNING' : 'LOCKED · WAITING ENTRY'}
                          </span>
                        )}
                        <span className="text-[11px] font-medium text-[#1E3A8A]">{s.statusLabel}</span>
                      </div>
                      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 border-t border-[#F1F5F9] pt-3 font-mono text-xs tabular-nums">
                        <div><dt className="font-sans text-[11px] text-[#64748B]">Kawasan Entry</dt><dd className="font-semibold text-[#1E3A8A]">{s.zoneBottom.toFixed(2)} – {s.zoneTop.toFixed(2)}</dd></div>
                        <div><dt className="font-sans text-[11px] text-[#64748B]">Jarak live</dt><dd>{s.inZone ? 'Dalam kawasan' : `${s.distancePips} pip`}</dd></div>
                        <div><dt className="font-sans text-[11px] text-[#B91C1C]">Stop Loss</dt><dd className="font-semibold text-[#B91C1C]">{s.slPrice.toFixed(2)} ({s.slPips}p)</dd></div>
                        <div><dt className="font-sans text-[11px] text-[#15803D]">TP1 / TP2 / TP3</dt><dd className="font-semibold text-[#15803D]">{s.tp1Price.toFixed(2)} / {s.tp2Price.toFixed(2)} / {s.tp3Price.toFixed(2)}</dd></div>
                        <div><dt className="font-sans text-[11px] text-[#64748B]">Confirmation</dt><dd>{s.confirmLabel}</dd></div>
                        <div><dt className="font-sans text-[11px] text-[#64748B]">Timing</dt><dd>{s.thWindowLabel}</dd></div>
                        <div className="col-span-2"><dt className="font-sans text-[11px] text-[#64748B]">Risiko @ {lotSize.toFixed(2)} lot (0.01 lot = 1 USC / $1)</dt><dd className="text-[#B91C1C]">-{(s.riskUscPer001 * mult).toFixed(2)} USC · Ikut trend ✓</dd></div>
                      </dl>
                    </>
                  ) : (
                    <>
                      <div className="mt-3 border-t border-[#F1F5F9] pt-3 text-xs font-semibold">{r?.stage ?? 'Memuatkan…'}</div>
                      <ul className="mt-2 space-y-1 text-xs">
                        {r?.steps.map((st) => (
                          <li key={st.label} className={st.done ? 'text-[#0F172A]' : 'text-[#94A3B8]'}>{st.done ? '✓' : '○'} {st.label}{st.time ? ` · ${formatMyt(st.time)}` : ''}</li>
                        ))}
                      </ul>
                      {r?.reason && <p className="mt-auto pt-3 text-[11px] leading-relaxed text-[#64748B]">{r.reason}</p>}
                    </>
                  )}
                </button>
              );
            })}
          </div>
          {scan?.lifecycle && scan.lifecycle.recentResolved.length > 0 && (
            <div className="rounded-lg border border-[#E2E8F0] bg-white p-3">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#64748B]">Sejarah Setup Selesai (TP / SL)</div>
              <div className="mt-2 flex flex-wrap gap-2">
                {scan.lifecycle.recentResolved.slice(0, 6).map((r) => (
                  <div key={r.id + r.resolvedAt} className="inline-flex items-center gap-2 rounded-md border border-[#E2E8F0] bg-[#F8FAFC] px-2.5 py-1 text-[11px]">
                    <span className="font-semibold uppercase text-[#475569]">{r.tier}</span>
                    <span className={`font-mono font-bold ${r.direction === 'BUY' ? 'text-[#1D4ED8]' : 'text-[#BE185D]'}`}>{r.direction}</span>
                    <span className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                      r.outcome === 'HIT_TP3'
                        ? 'bg-[#DCFCE7] text-[#15803D]'
                        : r.outcome === 'HIT_SL'
                          ? 'bg-[#FEE2E2] text-[#B91C1C]'
                          : 'bg-[#F1F5F9] text-[#475569]'
                    }`}>
                      {r.outcome === 'HIT_TP3' ? 'HIT TP3 🏆' : r.outcome === 'HIT_SL' ? 'HIT SL 🛑' : 'TERLEPAS'}
                    </span>
                    <span className="font-mono text-[#64748B]">@{r.triggerPrice.toFixed(2)} · {formatMyt(r.resolvedAt)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      </main>

      <footer className="mt-8 border-t border-[#E2E8F0] bg-white">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-2 px-4 py-4 text-xs text-[#64748B] sm:px-6">
          <span>Trading Hours Live · CSC Trading Hours (XAUUSD · MYT UTC+8) · Rujukan sahaja, bukan jaminan keuntungan.</span>
          <button type="button" onClick={() => setGuideOpen(true)} className="cursor-pointer font-medium text-[#1E3A8A] hover:underline">Buka Panduan TH</button>
        </div>
      </footer>

      <ThGuideModal open={guideOpen} onClose={() => setGuideOpen(false)} />
      <NotificationModal
        open={notifOpen}
        onClose={() => setNotifOpen(false)}
        pushPrefs={pushPrefs}
        permission={permission}
        isSubscribed={isSubscribed}
        busy={pushBusy}
        statusMessage={pushMsg}
        onToggleMaster={toggleMaster}
        onToggleTier={toggleTier}
        onSendTest={testPush}
      />
      <div className="pointer-events-none fixed right-4 bottom-4 z-40 flex w-[calc(100%-2rem)] max-w-sm flex-col gap-2">
        {toasts.map((t) => (
          <div key={t.id} className="pointer-events-auto rounded-lg border border-[#CBD5E1] bg-white p-3 shadow-lg">
            <div className="text-xs font-semibold">{t.title}</div>
            <div className="text-[11px] text-[#475569]">{t.body}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
