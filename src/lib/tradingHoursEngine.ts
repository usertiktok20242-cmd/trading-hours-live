/**
 * CSC Trading Hours (TH) engine — XAUUSD
 *
 * Sources implemented:
 *  - CSC-Trading-Hours-Guide.md (windows XX:00/15/30/45 ±5 min, SNR, RBS/SBR, 3T, cutloss)
 *  - TRADING-HOUR-KNOWLEDGE.md / Trading-Hour.md (window ranges, FC in same H1, LTF roles)
 *  - CSC_TH_v2.md (Nov 2026 official plan): H4 structure = direction, SNR on H4/H1,
 *    M15 BODY close = confirmation / invalidation (wick & M5 break do not invalidate),
 *    M5 = fine timing, entry area 3–5 USD around level, SL = beyond rejection wick + 20 pips ($2),
 *    TP1 +50 pips ($5), TP2 +100 pips ($10), sessions with DST, FC exception 6.5.
 *
 * Non-repaint: only CLOSED candles are used for structure, levels and confirmations.
 */
import type { Candle, Timeframe } from '../types/trading.js';

export const PIP = 0.1; // Gold: 1 pip = $0.10
export const MYT_OFFSET_MS = 8 * 60 * 60 * 1000;

export const TF_MS: Record<Timeframe, number> = {
  M1: 60_000,
  M5: 5 * 60_000,
  M15: 15 * 60_000,
  M30: 30 * 60_000,
  H1: 60 * 60_000,
  H4: 4 * 60 * 60_000,
  D1: 24 * 60 * 60_000,
};

export type ThDirection = 'BUY' | 'SELL';
export type RiskTier = 'low' | 'medium' | 'high';
export type Bias = 'BULLISH' | 'BEARISH' | 'SIDEWAYS';

export interface ThCandles {
  M1?: Candle[];
  M5?: Candle[];
  M15?: Candle[];
  M30?: Candle[];
  H1?: Candle[];
  H4?: Candle[];
  D1?: Candle[];
}

// ---------------------------------------------------------------------------
// Time helpers (MYT, UTC+8 — no DST in Malaysia)
// ---------------------------------------------------------------------------

export interface MytParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number; // 0 = Sunday
}

export function mytParts(ms: number): MytParts {
  const d = new Date(ms + MYT_OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    weekday: d.getUTCDay(),
  };
}

const pad = (n: number) => String(n).padStart(2, '0');

export function formatMyt(ms: number, withSeconds = false): string {
  const p = mytParts(ms);
  return pad(p.hour) + ':' + pad(p.minute) + (withSeconds ? ':' + pad(p.second) : '');
}

export function formatMytDateTime(ms: number): string {
  const p = mytParts(ms);
  return p.year + '-' + pad(p.month) + '-' + pad(p.day) + ' ' + pad(p.hour) + ':' + pad(p.minute);
}

/** UTC ms for a MYT wall-clock time. */
export function mytToUtc(year: number, month: number, day: number, hour = 0, minute = 0): number {
  return Date.UTC(year, month - 1, day, hour, minute) - MYT_OFFSET_MS;
}

export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return (h > 0 ? pad(h) + ':' : '') + pad(m) + ':' + pad(s);
}

// ---------------------------------------------------------------------------
// Trading Hours windows
// ---------------------------------------------------------------------------

export interface ThWindowDef {
  minute: 0 | 15 | 30 | 45;
  label: string;
  strength: string;
  practicalRange: string;
}

export const TH_WINDOWS: readonly ThWindowDef[] = [
  { minute: 0, label: 'XX:00', strength: 'Paling kuat (full hour)', practicalRange: 'XX:55–XX:05' },
  { minute: 15, label: 'XX:15', strength: 'Baik (quarter hour)', practicalRange: 'XX:10–XX:20' },
  { minute: 30, label: 'XX:30', strength: 'Baik (half hour)', practicalRange: 'XX:25–XX:35' },
  { minute: 45, label: 'XX:45', strength: 'Baik (three-quarter)', practicalRange: 'XX:40–XX:50' },
];

export const TH_TOLERANCE_MIN = 5;
export const ENTRY_AREA_USD = 3.0;

export interface ThWindowInfo {
  minute: number;
  label: string;
  /** centre time of the window (UTC ms) */
  centreAt: number;
  startAt: number;
  endAt: number;
  centreLabel: string;
  strength: string;
}

export interface ThWindowStatus {
  active: boolean;
  statusLabel: 'ACTIVE TH WINDOW' | 'NEXT TH WINDOW';
  current: ThWindowInfo | null;
  next: ThWindowInfo;
  /** ms until active window ends (when active) */
  endsInMs: number | null;
  /** ms until next window opens (when not active); 0 when active */
  startsInMs: number;
  countdownMs: number;
  nowMyt: string;
}

function windowInfo(centreAt: number): ThWindowInfo {
  const p = mytParts(centreAt);
  const minute = (Math.round(p.minute / 15) * 15) % 60 as 0 | 15 | 30 | 45;
  const def = TH_WINDOWS.find((w) => w.minute === minute) ?? TH_WINDOWS[0];
  return {
    minute,
    label: def.label,
    centreAt,
    startAt: centreAt - TH_TOLERANCE_MIN * 60_000,
    endAt: centreAt + TH_TOLERANCE_MIN * 60_000 + 59_999,
    centreLabel: formatMyt(centreAt),
    strength: def.strength,
  };
}

/** Quarter-hour centre nearest to ms (rounded), aligned to MYT quarter hours. */
function nearestQuarter(ms: number): number {
  const q = 15 * 60_000;
  // MYT offset is a whole number of hours, so UTC quarter boundaries == MYT quarter boundaries
  return Math.round(ms / q) * q;
}

export function getThWindowForTime(ms: number): ThWindowInfo | null {
  const centre = nearestQuarter(ms);
  const info = windowInfo(centre);
  return ms >= info.startAt && ms <= info.endAt ? info : null;
}

export function isInThWindow(ms: number): boolean {
  return getThWindowForTime(ms) !== null;
}

export function getThWindowStatus(nowMs: number): ThWindowStatus {
  const q = 15 * 60_000;
  const centre = nearestQuarter(nowMs);
  const info = windowInfo(centre);
  const active = nowMs >= info.startAt && nowMs <= info.endAt;
  if (active) {
    // next window after the current one
    const next = windowInfo(centre + q);
    return {
      active: true,
      statusLabel: 'ACTIVE TH WINDOW',
      current: info,
      next,
      endsInMs: info.endAt - nowMs + 1,
      startsInMs: 0,
      countdownMs: info.endAt - nowMs + 1,
      nowMyt: formatMyt(nowMs, true),
    };
  }
  // not active: next window is the upcoming centre whose start is after now
  let nextCentre = centre;
  if (windowInfo(nextCentre).startAt <= nowMs) nextCentre += q;
  // also handle the case where nearest centre is behind and next is further
  while (windowInfo(nextCentre).startAt <= nowMs) nextCentre += q;
  const next = windowInfo(nextCentre);
  return {
    active: false,
    statusLabel: 'NEXT TH WINDOW',
    current: null,
    next,
    endsInMs: null,
    startsInMs: next.startAt - nowMs,
    countdownMs: next.startAt - nowMs,
    nowMyt: formatMyt(nowMs, true),
  };
}

// ---------------------------------------------------------------------------
// Sessions (CSC_TH_v2 §5.2, DST-aware for London / US)
// ---------------------------------------------------------------------------

function tzOffsetMinutes(timeZone: string, ms: number): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const parts = dtf.formatToParts(new Date(ms));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? '0');
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return Math.round((asUtc - ms) / 60_000);
}

export function isUkDst(ms: number): boolean {
  return tzOffsetMinutes('Europe/London', ms) === 60;
}
export function isUsDst(ms: number): boolean {
  return tzOffsetMinutes('America/New_York', ms) === -240;
}

export interface SessionEvent {
  key: 'ASIA' | 'LONDON' | 'US_DATA' | 'NY';
  label: string;
  at: number;
  timeLabel: string;
  focus: string;
}

export interface SessionStatus {
  ukDst: boolean;
  usDst: boolean;
  seasonLabel: string;
  currentSession: string;
  today: SessionEvent[];
  nextEvent: SessionEvent | null;
}

export function getSessionStatus(nowMs: number): SessionStatus {
  const p = mytParts(nowMs);
  const ukDst = isUkDst(nowMs);
  const usDst = isUsDst(nowMs);
  const mk = (key: SessionEvent['key'], label: string, hour: number, minute: number, focus: string): SessionEvent => {
    const at = mytToUtc(p.year, p.month, p.day, hour, minute);
    return { key, label, at, timeLabel: pad(hour) + ':' + pad(minute), focus };
  };
  const today: SessionEvent[] = [
    mk('ASIA', 'Asia (sesi pagi)', 7, 0, 'Sesi pagi 7–9 pagi — cari setup & laksana plan harian (plan 7:45 pagi)'),
    mk('LONDON', 'London buka', ukDst ? 15 : 16, 0, 'Volatiliti meningkat — window TH utama'),
    mk('US_DATA', 'Data US', usDst ? 20 : 21, 30, 'NFP, CPI, FOMC — tiada entry baru ±30 min berita high-impact'),
    mk('NY', 'New York buka', usDst ? 21 : 22, 30, 'Volatiliti tinggi — setup high probability'),
  ];
  const mins = p.hour * 60 + p.minute;
  const londonOpen = (ukDst ? 15 : 16) * 60;
  const nyOpen = (usDst ? 21 : 22) * 60 + 30;
  let currentSession: string;
  if (mins >= 7 * 60 && mins < londonOpen) currentSession = 'Asia';
  else if (mins >= londonOpen && mins < nyOpen) currentSession = 'London';
  else if (mins >= nyOpen || mins < 5 * 60) currentSession = 'US / New York';
  else currentSession = 'Pra-Asia (pasaran baru buka)';

  let nextEvent = today.find((e) => e.at > nowMs) ?? null;
  if (!nextEvent) {
    const tomorrow = mytToUtc(p.year, p.month, p.day, 7, 0) + 24 * 60 * 60_000;
    nextEvent = { ...today[0], at: tomorrow };
  }
  return {
    ukDst,
    usDst,
    seasonLabel: ukDst || usDst ? 'Musim panas / DST (London/US)' : 'Musim sejuk (London/US)',
    currentSession,
    today,
    nextEvent,
  };
}

// ---------------------------------------------------------------------------
// Candle helpers
// ---------------------------------------------------------------------------

export function closedCandles(candles: Candle[] | undefined, tf: Timeframe, nowMs: number): Candle[] {
  if (!candles || candles.length === 0) return [];
  const dur = TF_MS[tf];
  // A candle is closed when its close time has passed. The feed marks only the latest bar incomplete,
  // so also require time-based closure to be safe.
  return candles.filter((c, i) => c.time + dur <= nowMs && (c.complete || i < candles.length - 1));
}

export interface Swing {
  index: number;
  time: number;
  price: number; // wick extreme
  bodyPrice: number; // body edge (max/min of open/close)
  type: 'H' | 'L';
}

export function findSwings(candles: Candle[], left = 2, right = 2): Swing[] {
  const out: Swing[] = [];
  for (let i = left; i < candles.length - right; i++) {
    const c = candles[i];
    let isHigh = true;
    let isLow = true;
    for (let k = i - left; k <= i + right; k++) {
      if (k === i) continue;
      if (candles[k].high >= c.high) isHigh = false;
      if (candles[k].low <= c.low) isLow = false;
    }
    if (isHigh) out.push({ index: i, time: c.time, price: c.high, bodyPrice: Math.max(c.open, c.close), type: 'H' });
    if (isLow) out.push({ index: i, time: c.time, price: c.low, bodyPrice: Math.min(c.open, c.close), type: 'L' });
  }
  return out.sort((a, b) => a.index - b.index);
}

export interface StructureResult {
  bias: Bias;
  label: string;
  lastHigh: Swing | null;
  prevHigh: Swing | null;
  lastLow: Swing | null;
  prevLow: Swing | null;
  lastEvent: string | null;
}

/** Market structure from swing sequence: HH+HL uptrend, LH+LL downtrend; otherwise last BOS direction. */
export function analyseStructure(candles: Candle[], tf: Timeframe, left = 2, right = 2): StructureResult {
  const swings = findSwings(candles, left, right);
  const highs = swings.filter((s) => s.type === 'H');
  const lows = swings.filter((s) => s.type === 'L');
  const lastHigh = highs[highs.length - 1] ?? null;
  const prevHigh = highs[highs.length - 2] ?? null;
  const lastLow = lows[lows.length - 1] ?? null;
  const prevLow = lows[lows.length - 2] ?? null;

  let bias: Bias = 'SIDEWAYS';
  if (lastHigh && prevHigh && lastLow && prevLow) {
    const hh = lastHigh.price > prevHigh.price;
    const hl = lastLow.price > prevLow.price;
    const lh = lastHigh.price < prevHigh.price;
    const ll = lastLow.price < prevLow.price;
    if (hh && hl) bias = 'BULLISH';
    else if (lh && ll) bias = 'BEARISH';
  }

  // Last break of structure by body close beyond the most recent swing before it
  let lastEvent: string | null = null;
  let bosDir: Bias | null = null;
  for (let i = candles.length - 1; i >= 0; i--) {
    const priorHighs = highs.filter((s) => s.index < i - right);
    const priorLows = lows.filter((s) => s.index < i - right);
    const ph = priorHighs[priorHighs.length - 1];
    const pl = priorLows[priorLows.length - 1];
    if (ph && candles[i].close > ph.price) {
      bosDir = 'BULLISH';
      lastEvent = 'BOS BUY ' + tf + ' ' + formatMyt(candles[i].time) + ' close > ' + ph.price.toFixed(2);
      break;
    }
    if (pl && candles[i].close < pl.price) {
      bosDir = 'BEARISH';
      lastEvent = 'BOS SELL ' + tf + ' ' + formatMyt(candles[i].time) + ' close < ' + pl.price.toFixed(2);
      break;
    }
  }
  if (bias === 'SIDEWAYS' && bosDir) bias = bosDir;

  const seq =
    lastHigh && prevHigh && lastLow && prevLow
      ? (lastHigh.price > prevHigh.price ? 'HH' : 'LH') + '/' + (lastLow.price > prevLow.price ? 'HL' : 'LL')
      : 'swing kurang';
  const label =
    (bias === 'BULLISH' ? 'Bullish' : bias === 'BEARISH' ? 'Bearish' : 'Sideways') + ' (' + seq + ')';
  return { bias, label, lastHigh, prevHigh, lastLow, prevLow, lastEvent };
}

// ---------------------------------------------------------------------------
// SNR levels
// ---------------------------------------------------------------------------

export type LevelRole = 'S' | 'R' | 'RBS' | 'SBR';

export interface SnrLevel {
  id: string;
  price: number;
  sourceTf: Timeframe | 'SESSION';
  origin: string;
  role: LevelRole;
  touches: number;
  lastTouchTime: number;
  createdTime: number;
}

const CLUSTER_TOL = 1.0; // USD: swings within $1 are treated as the same horizontal level

function clusterSwings(swings: Swing[], tf: Timeframe): SnrLevel[] {
  const levels: SnrLevel[] = [];
  const sorted = [...swings].sort((a, b) => a.price - b.price);
  for (const s of sorted) {
    const price = s.bodyPrice; // CSC: mark SNR on clear price / body edge of the shadow area
    const existing = levels.find((l) => Math.abs(l.price - price) <= CLUSTER_TOL);
    if (existing) {
      existing.touches += 1;
      existing.price = Math.round(((existing.price * (existing.touches - 1) + price) / existing.touches) * 100) / 100;
      existing.lastTouchTime = Math.max(existing.lastTouchTime, s.time);
      existing.createdTime = Math.min(existing.createdTime, s.time);
    } else {
      levels.push({
        id: tf + '-' + s.type + '-' + s.time,
        price: Math.round(price * 100) / 100,
        sourceTf: tf,
        origin: 'Swing ' + (s.type === 'H' ? 'High' : 'Low') + ' ' + tf,
        role: s.type === 'H' ? 'R' : 'S',
        touches: 1,
        lastTouchTime: s.time,
        createdTime: s.time,
      });
    }
  }
  return levels;
}

/** Assign current role: resistance above price, support below; flipped levels become RBS/SBR. */
export function assignRoles(levels: SnrLevel[], candles: Candle[], tf: Timeframe, price: number): SnrLevel[] {
  return levels.map((lvl) => {
    let brokeUp = false;
    let brokeDown = false;
    for (const c of candles) {
      if (c.time <= lvl.createdTime) continue;
      if (c.close > lvl.price + 0.05) brokeUp = true;
      if (c.close < lvl.price - 0.05) brokeDown = true;
    }
    let role: LevelRole;
    if (lvl.price <= price) {
      role = brokeDown && brokeUp ? 'RBS' : brokeDown ? 'S' : 'S';
      if (lvl.role === 'R' && brokeUp === false && brokeDown) role = 'SBR';
      if (lvl.role === 'R' && !brokeDown) role = 'S'; // resistance now below price without break? treat as support
    } else {
      role = 'R';
      if (lvl.role === 'S' && brokeDown) role = 'SBR';
      if (lvl.role === 'R' && brokeUp) role = 'R';
    }
    return { ...lvl, role, id: lvl.id + '-' + tf };
  });
}

export interface SessionLevels {
  asiaHigh: number | null;
  asiaLow: number | null;
  prevDayHigh: number | null;
  prevDayLow: number | null;
  dayHigh: number | null;
  dayLow: number | null;
  dayOpen: number | null;
  h1Open: number | null;
}

export function computeSessionLevels(data: ThCandles, nowMs: number): SessionLevels {
  const p = mytParts(nowMs);
  const dayStart = mytToUtc(p.year, p.month, p.day, 0, 0);
  const asiaStart = mytToUtc(p.year, p.month, p.day, 7, 0);
  const asiaEnd = mytToUtc(p.year, p.month, p.day, 15, 0);
  const m15 = data.M15 ?? [];
  let asiaHigh: number | null = null;
  let asiaLow: number | null = null;
  let dayHigh: number | null = null;
  let dayLow: number | null = null;
  for (const c of m15) {
    if (c.time >= dayStart) {
      dayHigh = dayHigh === null ? c.high : Math.max(dayHigh, c.high);
      dayLow = dayLow === null ? c.low : Math.min(dayLow, c.low);
    }
    if (c.time >= asiaStart && c.time < asiaEnd) {
      asiaHigh = asiaHigh === null ? c.high : Math.max(asiaHigh, c.high);
      asiaLow = asiaLow === null ? c.low : Math.min(asiaLow, c.low);
    }
  }
  const d1 = data.D1 ?? [];
  const prev = d1.length >= 2 ? d1[d1.length - 2] : null;
  const h1 = data.H1 ?? [];
  const curDay = d1.length >= 1 ? d1[d1.length - 1] : null;
  let dayOpen: number | null = curDay ? curDay.open : null;
  if (dayOpen === null) {
    const first = m15.find((c) => c.time >= dayStart);
    dayOpen = first ? first.open : null;
  }
  return {
    dayOpen,
    asiaHigh,
    asiaLow,
    prevDayHigh: prev ? prev.high : null,
    prevDayLow: prev ? prev.low : null,
    dayHigh,
    dayLow,
    h1Open: h1.length ? h1[h1.length - 1].open : null,
  };
}

// ---------------------------------------------------------------------------
// Tier definitions & setups
// ---------------------------------------------------------------------------

export interface TierConfig {
  tier: RiskTier;
  label: string;
  subtitle: string;
  levelTfs: Array<Timeframe | 'SESSION'>;
  confirmTf: Timeframe;
  timingTf: Timeframe;
  requireH4Alignment: boolean;
  lookbackMs: number;
}

export const TIER_CONFIG: Record<RiskTier, TierConfig> = {
  low: {
    tier: 'low',
    label: 'Low Risk',
    subtitle: 'Arah H4 + SNR H4/H1 · confirmation body close M15 pada window TH',
    levelTfs: ['H4', 'H1', 'SESSION'],
    confirmTf: 'M15',
    timingTf: 'M5',
    requireH4Alignment: true,
    lookbackMs: 4 * 60 * 60_000,
  },
  medium: {
    tier: 'medium',
    label: 'Medium Risk',
    subtitle: 'SNR M15 · confirmation body close M5 pada window TH',
    levelTfs: ['M15'],
    confirmTf: 'M5',
    timingTf: 'M5',
    requireH4Alignment: false,
    lookbackMs: 2 * 60 * 60_000,
  },
  high: {
    tier: 'high',
    label: 'High Risk',
    subtitle: 'SNR M5 · sniper M1 (body close M1) · imbasan setiap minit',
    levelTfs: ['M5'],
    confirmTf: 'M1',
    timingTf: 'M1',
    requireH4Alignment: false,
    lookbackMs: 60 * 60_000,
  },
};

export type SetupStatus = 'WAITING' | 'ACTIVE' | 'IN_ZONE' | 'TP1' | 'TP2' | 'TP3' | 'INVALID';

export type CscSetupKind =
  | 'H1_BO_PULLBACK_SNR_JAM_LAMA'
  | 'CONTI_2ND_MOVE'
  | 'REVERSAL_RBS_SBR_2ND_ENTRY'
  | 'STEP_LADDER_SBR_RBS'
  | 'REJECTION_SNR';

export interface ThSetup {
  id: string;
  tier: RiskTier;
  tierLabel: string;
  direction: ThDirection;
  setupType: string;
  level: SnrLevel;
  confirmTf: Timeframe;
  confirmTime: number; // open time of confirmation candle
  confirmCloseTime: number;
  confirmClose: number;
  confirmLabel: string;
  timing: 'TH_WINDOW' | 'FC_SAME_H1';
  thWindowLabel: string;
  zoneTop: number;
  zoneBottom: number;
  entryPrice: number;
  rejectionWick: number;
  slPrice: number;
  tp1Price: number;
  tp2Price: number;
  tp3Price: number;
  slPips: number;
  tp1Pips: number;
  tp2Pips: number;
  tp3Pips: number;
  setupKind: CscSetupKind;
  trendSource: string;
  status: SetupStatus;
  statusLabel: string;
  distancePips: number; // live distance from price to entry area (0 if inside)
  inZone: boolean;
  h4Aligned: boolean;
  riskUscPer001: number;
  createdAt: number;
  /** Server-side lifecycle lock metadata (populated when tracked by SetupLifecycleManager) */
  locked?: boolean;
  lifecycleStatus?: 'LOCKED_WAITING_ENTRY' | 'LOCKED_RUNNING' | 'HIT_TP1' | 'HIT_TP2' | 'HIT_TP3' | 'HIT_SL' | 'MISSED';
  entered?: boolean;
  filledAt?: number | null;
  hitTp1?: boolean;
  hitTp2?: boolean;
  hitTp3?: boolean;
  hitSl?: boolean;
  lockedAt?: number;
}

export interface TierResult {
  tier: RiskTier;
  tierLabel: string;
  subtitle: string;
  setup: ThSetup | null;
  stage: string;
  reason: string;
  steps: Array<{ label: string; done: boolean; time?: number }>;
  nearestLevel: SnrLevel | null;
}

export interface ThScanResult {
  scannedAt: number;
  price: number;
  h4: StructureResult;
  h1: StructureResult;
  m15: StructureResult;
  m5: StructureResult;
  window: ThWindowStatus;
  session: SessionStatus;
  sessionLevels: SessionLevels;
  levels: SnrLevel[];
  tiers: Record<RiskTier, TierResult>;
  latestClosed: Partial<Record<Timeframe, { time: number; close: number } | null>>;
  trend: TrendInfo;
  hourlyPath: HourlyPath;
}

export interface TrendInfo {
  bias: Bias;
  direction: ThDirection | null;
  source: string;
  label: string;
}

export interface HourlyPath {
  hourLabel: string;
  path: 'OHLC' | 'OLHC' | 'UNDETERMINED';
  pathLabel: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  highTime: number | null;
  lowTime: number | null;
  sourceTf: 'M1' | 'M5' | null;
  bullish: boolean | null;
}

export const OVERLAP_USD = 3.0; // tiers must not share a level / overlapping entry zone within $3.00 (30 pips)

/** Active HTF trend: H4 bias; if H4 sideways -> H1 bias; if H1 sideways -> latest H1 BOS direction. */
export function resolveTrend(h4: StructureResult, h1: StructureResult): TrendInfo {
  let bias: Bias = 'SIDEWAYS';
  let source = 'Tiada trend jelas (H4 & H1 sideways)';
  if (h4.bias !== 'SIDEWAYS') {
    bias = h4.bias;
    source = 'Struktur H4 ' + h4.label;
  } else if (h1.bias !== 'SIDEWAYS') {
    bias = h1.bias;
    source = 'Struktur H1 ' + h1.label + ' (H4 sideways)';
  } else if (h1.lastEvent) {
    bias = h1.lastEvent.startsWith('BOS BUY') ? 'BULLISH' : 'BEARISH';
    source = 'BO H1 terkini: ' + h1.lastEvent;
  }
  const direction: ThDirection | null = bias === 'BULLISH' ? 'BUY' : bias === 'BEARISH' ? 'SELL' : null;
  const label = (bias === 'BULLISH' ? 'Trend BUY' : bias === 'BEARISH' ? 'Trend SELL' : 'Sideways') + ' · ' + source;
  return { bias, direction, source, label };
}

/** OHLC vs OLHC path of the current H1 candle, from the timestamps of the hour's high & low on M1 (fallback M5). */
export function computeHourlyPath(data: ThCandles, nowMs: number): HourlyPath {
  const h1 = data.H1 ?? [];
  const cur = h1[h1.length - 1];
  const hourStart = cur ? cur.time : Math.floor(nowMs / TF_MS.H1) * TF_MS.H1;
  let sourceTf: 'M1' | 'M5' | null = null;
  let bars = (data.M1 ?? []).filter((c) => c.time >= hourStart && c.time < hourStart + TF_MS.H1);
  if (bars.length > 0) sourceTf = 'M1';
  else {
    bars = (data.M5 ?? []).filter((c) => c.time >= hourStart && c.time < hourStart + TF_MS.H1);
    if (bars.length > 0) sourceTf = 'M5';
  }
  const open = cur ? cur.open : bars[0]?.open ?? null;
  let high: number | null = cur ? cur.high : null;
  let low: number | null = cur ? cur.low : null;
  let highTime: number | null = null;
  let lowTime: number | null = null;
  for (const b of bars) {
    if (high === null || b.high > high) high = b.high;
    if (low === null || b.low < low) low = b.low;
  }
  if (high !== null) {
    const hb = bars.find((b) => b.high >= (high as number) - 1e-9);
    highTime = hb ? hb.time : null;
  }
  if (low !== null) {
    const lb = bars.find((b) => b.low <= (low as number) + 1e-9);
    lowTime = lb ? lb.time : null;
  }
  let path: HourlyPath['path'] = 'UNDETERMINED';
  if (highTime !== null && lowTime !== null && highTime !== lowTime) path = highTime < lowTime ? 'OHLC' : 'OLHC';
  const close = cur ? cur.close : bars.length ? bars[bars.length - 1].close : null;
  return {
    hourLabel: formatMyt(hourStart),
    path,
    pathLabel:
      path === 'OHLC'
        ? 'OHLC · Open → High → Low → Close (high dahulu)'
        : path === 'OLHC'
        ? 'OLHC · Open → Low → High → Close (low dahulu)'
        : 'Belum jelas (high & low dalam candle sama)',
    open,
    high,
    low,
    close,
    highTime,
    lowTime,
    sourceTf,
    bullish: open !== null && close !== null ? close >= open : null,
  };
}

function overlaps(a: ThSetup, b: ThSetup): boolean {
  if (Math.abs(a.level.price - b.level.price) <= OVERLAP_USD) return true;
  // entry zones overlap or are within $3 of each other
  const gap = Math.max(a.zoneBottom, b.zoneBottom) - Math.min(a.zoneTop, b.zoneTop);
  if (gap < OVERLAP_USD) return true;
  // full SL-TP price envelopes overlap
  const aLo = Math.min(a.zoneBottom, a.slPrice, a.tp3Price);
  const aHi = Math.max(a.zoneTop, a.slPrice, a.tp3Price);
  const bLo = Math.min(b.zoneBottom, b.slPrice, b.tp3Price);
  const bHi = Math.max(b.zoneTop, b.slPrice, b.tp3Price);
  return aLo <= bHi && bLo <= aHi;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const pips = (a: number, b: number) => Math.round(Math.abs(a - b) / PIP);

function buildLevels(data: ThCandles, nowMs: number, price: number, session: SessionLevels): SnrLevel[] {
  const out: SnrLevel[] = [];
  const tfParams: Array<[Timeframe, number]> = [
    ['H4', 90],
    ['H1', 160],
    ['M15', 160],
    ['M5', 200],
  ];
  for (const [tf, n] of tfParams) {
    const closed = closedCandles(data[tf], tf, nowMs).slice(-n);
    if (closed.length < 10) continue;
    const swings = findSwings(closed, tf === 'H4' ? 2 : 2, 2);
    const clustered = clusterSwings(swings, tf);
    out.push(...assignRoles(clustered, closed, tf, price));
  }
  const sess: Array<[string, number | null]> = [
    ['Asia High', session.asiaHigh],
    ['Asia Low', session.asiaLow],
    ['Prev Day High', session.prevDayHigh],
    ['Prev Day Low', session.prevDayLow],
  ];
  for (const [name, v] of sess) {
    if (v === null) continue;
    out.push({
      id: 'SESSION-' + name.replace(/\s/g, ''),
      price: round2(v),
      sourceTf: 'SESSION',
      origin: name,
      role: v <= price ? 'S' : 'R',
      touches: 1,
      lastTouchTime: nowMs,
      createdTime: 0,
    });
  }
  return out;
}

interface Candidate {
  direction: ThDirection;
  level: SnrLevel;
  candle: Candle;
  index: number;
  type: string;
  wick: number;
}

const TOUCH_TOL = 0.3; // USD — candle must reach within $0.30 of the level to count as a test

function detectConfirmations(closed: Candle[], levels: SnrLevel[], fromMs: number): Candidate[] {
  const out: Candidate[] = [];
  for (let i = 1; i < closed.length; i++) {
    const c = closed[i];
    if (c.time < fromMs) continue;
    const prev = closed[i - 1];
    for (const lvl of levels) {
      const L = lvl.price;
      // SELL: rejection of resistance — tested level from below, body closed back below, bearish body
      if (c.high >= L - TOUCH_TOL && c.close < L && c.close < c.open && Math.max(c.open, prev.close) <= L + 1.5) {
        out.push({ direction: 'SELL', level: lvl, candle: c, index: i, type: 'Rejection ' + (lvl.role === 'SBR' ? 'SBR' : 'Resistance'), wick: c.high });
        continue;
      }
      // BUY: rejection of support — tested level from above, body closed back above, bullish body
      if (c.low <= L + TOUCH_TOL && c.close > L && c.close > c.open && Math.min(c.open, prev.close) >= L - 1.5) {
        out.push({ direction: 'BUY', level: lvl, candle: c, index: i, type: 'Rejection ' + (lvl.role === 'RBS' ? 'RBS' : 'Support'), wick: c.low });
      }
    }
  }
  return out;
}

function h1StartOf(ms: number): number {
  return Math.floor(ms / TF_MS.H1) * TF_MS.H1;
}

export function scanTradingHours(data: ThCandles, nowMs: number, livePrice?: number | null): ThScanResult {
  const m1 = data.M1 ?? [];
  const price =
    typeof livePrice === 'number' && Number.isFinite(livePrice) && livePrice > 0
      ? livePrice
      : m1[m1.length - 1]?.close ?? (data.M15 ?? [])[((data.M15 ?? []).length - 1)]?.close ?? 0;

  const h4Closed = closedCandles(data.H4, 'H4', nowMs);
  const h1Closed = closedCandles(data.H1, 'H1', nowMs);
  const h4 = analyseStructure(h4Closed, 'H4');
  const h1 = analyseStructure(h1Closed, 'H1');
  const m15Closed = closedCandles(data.M15, 'M15', nowMs);
  const m5Closed = closedCandles(data.M5, 'M5', nowMs);
  const m15 = analyseStructure(m15Closed, 'M15');
  const m5 = analyseStructure(m5Closed, 'M5');

  const window = getThWindowStatus(nowMs);
  const session = getSessionStatus(nowMs);
  const sessionLevels = computeSessionLevels(data, nowMs);
  const levels = buildLevels(data, nowMs, price, sessionLevels);

  const latestClosed: ThScanResult['latestClosed'] = {};
  for (const tf of ['M1', 'M5', 'M15', 'H1', 'H4'] as Timeframe[]) {
    const cl = closedCandles(data[tf], tf, nowMs);
    const last = cl[cl.length - 1];
    latestClosed[tf] = last ? { time: last.time, close: last.close } : null;
  }

  const trend = resolveTrend(h4, h1);
  const hourlyPath = computeHourlyPath(data, nowMs);
  const h1All = data.H1 ?? [];

  // Collect valid, trend-aligned setups per tier (latest first), then assign top-down so tiers never overlap.
  const tiers = {} as Record<RiskTier, TierResult>;
  const claimed: ThSetup[] = [];
  for (const tier of ['low', 'medium', 'high'] as RiskTier[]) {
    const res = scanTier(TIER_CONFIG[tier], data, levels, h4, nowMs, price, window, trend, h1All, h1Closed);
    const distinct = res.valid.find((s) => !claimed.some((c) => overlaps(c, s)));
    if (distinct) {
      claimed.push(distinct);
      res.result.setup = distinct;
      res.result.stage = distinct.statusLabel;
      res.result.reason = distinct.setupType + ' @ ' + distinct.level.origin + ' ' + distinct.level.price.toFixed(2);
      res.result.steps[2] = { ...res.result.steps[2], done: true, time: distinct.confirmTime };
      res.result.steps[3] = { ...res.result.steps[3], done: true, time: distinct.confirmCloseTime };
    } else if (res.valid.length > 0) {
      const clash = claimed.find((c) => overlaps(c, res.valid[0]));
      res.result.setup = null;
      res.result.reason =
        'Setup ' + res.valid[0].direction + ' @ ' + res.valid[0].level.price.toFixed(2) +
        ' bertindih dengan setup ' + (clash ? clash.tierLabel + ' @ ' + clash.level.price.toFixed(2) : 'tahap lebih tinggi') +
        ' (dalam $3.00) — tunggu setup berasingan.';
    }
    tiers[tier] = res.result;
  }

  return { scannedAt: nowMs, price, h4, h1, m15, m5, window, session, sessionLevels, levels, tiers, latestClosed, trend, hourlyPath };
}

function scanTier(
  cfg: TierConfig,
  data: ThCandles,
  allLevels: SnrLevel[],
  h4: StructureResult,
  nowMs: number,
  price: number,
  window: ThWindowStatus,
  trend: TrendInfo,
  h1All: Candle[],
  h1Closed: Candle[]
): { result: TierResult; valid: ThSetup[] } {
  const confirmTf = cfg.confirmTf;
  const closed = closedCandles(data[confirmTf], confirmTf, nowMs);
  const tierLevels = allLevels.filter((l) => cfg.levelTfs.includes(l.sourceTf));
  const nearestLevel =
    tierLevels.length > 0
      ? tierLevels.reduce((a, b) => (Math.abs(b.price - price) < Math.abs(a.price - price) ? b : a))
      : null;

  const steps: TierResult['steps'] = [
    { label: 'Arah struktur H4: ' + h4.label, done: h4.bias !== 'SIDEWAYS' },
    { label: 'Tanda SNR ' + cfg.levelTfs.join('/'), done: tierLevels.length > 0 },
    { label: 'Harga uji level + body close ' + confirmTf + ' (rejection / 2nd movement)', done: false },
    { label: 'Timing window TH ±5 min atau FC sah', done: window.active },
  ];

  const base = { tier: cfg.tier, tierLabel: cfg.label, subtitle: cfg.subtitle, steps, nearestLevel };

  const valid: ThSetup[] = [];
  if (closed.length < 5 || tierLevels.length === 0) {
    return { result: { ...base, setup: null, stage: 'Menunggu data', reason: 'Data candle / level SNR belum mencukupi.' }, valid };
  }

  const candidates = detectConfirmations(closed, tierLevels, nowMs - cfg.lookbackMs);
  // Evaluate from the latest confirmation backwards; keep the latest one that is still valid
  candidates.sort((a, b) => b.index - a.index || Math.abs(a.level.price - price) - Math.abs(b.level.price - price));

  const m15Closed = closedCandles(data.M15, 'M15', nowMs);
  let lastRejectReason = '';

  for (const cand of candidates) {
    const c = cand.candle;
    const closeTime = c.time + TF_MS[confirmTf];
    const dir = cand.direction;

    // Trend-only: every tier must follow the active HTF trend
    const aligned = trend.direction !== null && dir === trend.direction;
    if (!aligned) {
      lastRejectReason =
        trend.direction === null
          ? 'Tiada trend HTF jelas — setup ' + dir + ' ' + formatMyt(c.time) + ' tidak diambil (setup ikut trend sahaja).'
          : 'Confirmation ' + dir + ' ' + formatMyt(c.time) + ' lawan trend (' + trend.label + ') — ditolak.';
      continue;
    }

    // Timing: confirmation candle CLOSE must land in a TH window, or FC in same H1 (2nd movement + body close)
    const thWin = getThWindowForTime(closeTime) ?? getThWindowForTime(c.time);
    let timing: ThSetup['timing'] | null = thWin ? 'TH_WINDOW' : null;
    let secondMovement = false;
    const h1Start = h1StartOf(c.time);
    const earlierSame = candidates.filter(
      (o) => o !== cand && o.direction === dir && o.index < cand.index && h1StartOf(o.candle.time) === h1Start
    );
    secondMovement = earlierSame.length > 0;
    if (!timing && secondMovement) timing = 'FC_SAME_H1';
    if (!timing) {
      lastRejectReason = 'Confirmation ' + confirmTf + ' ' + formatMyt(closeTime) + ' di luar window TH dan bukan FC sah.';
      continue;
    }

    // Setup type: 2nd movement if an earlier same-direction rejection exists within lookback
    const earlier = candidates.filter((o) => o !== cand && o.direction === dir && o.index < cand.index);
    const setupType = secondMovement || earlier.length > 0 ? '2nd Movement · ' + cand.type : cand.type;

    // Build prices
    let wick = cand.wick;
    // include wick extremes of the test within the same H1 on the confirmation TF
    for (let k = cand.index; k >= 0 && k > cand.index - 3; k--) {
      if (h1StartOf(closed[k].time) !== h1Start) break;
      wick = dir === 'SELL' ? Math.max(wick, closed[k].high) : Math.min(wick, closed[k].low);
    }
    const L = cand.level.price;
    // v2 §3.2: small entry area 3–5 USD around the level; layers spread inside, do not chase outside
    const zoneBottom = dir === 'BUY' ? round2(L - ENTRY_AREA_USD) : round2(L);
    const zoneTop = dir === 'BUY' ? round2(L) : round2(L + ENTRY_AREA_USD);
    const entryPrice = dir === 'BUY' ? zoneTop : zoneBottom; // first-touch edge
    const slPrice = dir === 'BUY' ? round2(Math.min(wick, zoneBottom) - 2.0) : round2(Math.max(wick, zoneTop) + 2.0);
    const tp1Price = dir === 'BUY' ? round2(entryPrice + 5.0) : round2(entryPrice - 5.0);
    const tp2Price = dir === 'BUY' ? round2(entryPrice + 10.0) : round2(entryPrice - 10.0);
    const tp3Price = dir === 'BUY' ? round2(entryPrice + 15.0) : round2(entryPrice - 15.0);

    // Invalidation: M15 BODY close beyond the level (v2 §8.1). M5/M1 breaks do not invalidate.
    let invalid = false;
    for (const m of m15Closed) {
      if (m.time + TF_MS.M15 <= closeTime) continue;
      if (dir === 'SELL' && m.close > L) invalid = true;
      if (dir === 'BUY' && m.close < L) invalid = true;
    }
    // SL hit by live price
    if (dir === 'SELL' && price >= slPrice) invalid = true;
    if (dir === 'BUY' && price <= slPrice) invalid = true;
    if (invalid) {
      lastRejectReason = 'Setup ' + dir + ' ' + formatMyt(c.time) + ' gagal: body close M15 di seberang level / SL.';
      continue;
    }

    // Progress after confirmation using confirmation-TF candles & live price
    let touched = false;
    let tp1 = false;
    let tp2 = false;
    let tp3 = false;
    for (let k = cand.index + 1; k < closed.length; k++) {
      const x = closed[k];
      if (dir === 'SELL') {
        if (x.high >= zoneBottom) touched = true;
        if (touched && x.low <= tp1Price) tp1 = true;
        if (touched && x.low <= tp2Price) tp2 = true;
        if (touched && x.low <= tp3Price) tp3 = true;
      } else {
        if (x.low <= zoneTop) touched = true;
        if (touched && x.high >= tp1Price) tp1 = true;
        if (touched && x.high >= tp2Price) tp2 = true;
        if (touched && x.high >= tp3Price) tp3 = true;
      }
    }
    const inZone = price >= zoneBottom && price <= zoneTop;
    if (dir === 'SELL' && price >= zoneBottom) touched = true;
    if (dir === 'BUY' && price <= zoneTop) touched = true;
    if (touched && ((dir === 'SELL' && price <= tp1Price) || (dir === 'BUY' && price >= tp1Price))) tp1 = true;
    if (touched && ((dir === 'SELL' && price <= tp2Price) || (dir === 'BUY' && price >= tp2Price))) tp2 = true;
    if (touched && ((dir === 'SELL' && price <= tp3Price) || (dir === 'BUY' && price >= tp3Price))) tp3 = true;

    if (tp3) {
      lastRejectReason = 'Setup ' + dir + ' ' + formatMyt(c.time) + ' sudah selesai (TP3).';
      continue;
    }
    // Ran away without pullback: price passed TP1 before ever returning to the zone → missed, don't chase
    if (!touched) {
      let ranAway = false;
      for (let k = cand.index + 1; k < closed.length; k++) {
        const x = closed[k];
        if (dir === 'SELL' && x.low <= tp1Price) ranAway = true;
        if (dir === 'BUY' && x.high >= tp1Price) ranAway = true;
      }
      // Also check confirmation candle close & live price so an already-past-TP1 candle is never emitted
      if (dir === 'SELL' && (price <= tp1Price || c.close <= tp1Price)) ranAway = true;
      if (dir === 'BUY' && (price >= tp1Price || c.close >= tp1Price)) ranAway = true;
      if (ranAway) {
        lastRejectReason = 'Harga terus bergerak ke TP1 tanpa pullback ke kawasan entry — jangan chase.';
        continue;
      }
    }

    let status: SetupStatus = 'ACTIVE';
    let statusLabel = 'AKTIF · tunggu pullback ke kawasan entry';
    if (tp2) {
      status = 'TP2';
      statusLabel = 'TP2 dicapai · baki ke TP3';
    } else if (tp1) {
      status = 'TP1';
      statusLabel = 'TP1 dicapai · baki ke TP2/TP3, alih SL ke BE+10 pips';
    } else if (inZone) {
      status = 'IN_ZONE';
      statusLabel = 'HARGA DALAM KAWASAN ENTRY';
    } else if (touched) {
      status = 'ACTIVE';
      statusLabel = 'AKTIF · entry sudah disentuh';
    }

    const dist =
      inZone ? 0 : dir === 'SELL' ? pips(price, zoneBottom) : pips(price, zoneTop);
    const slPips = pips(dir === 'SELL' ? zoneTop : zoneBottom, slPrice);

    const cls = classifyCscSetup(dir, cand.level, c, closeTime, cand.index, closed, candidates, h1All, h1Closed, allLevels, secondMovement || earlier.length > 0);

    const setup: ThSetup = {
      id: 'TH-' + cfg.tier.toUpperCase() + '-' + dir + '-' + confirmTf + '-' + c.time + '-' + L.toFixed(2),
      tier: cfg.tier,
      tierLabel: cfg.label,
      direction: dir,
      setupType: cls.label,
      setupKind: cls.kind,
      trendSource: trend.source,
      level: cand.level,
      confirmTf,
      confirmTime: c.time,
      confirmCloseTime: closeTime,
      confirmClose: c.close,
      confirmLabel: confirmTf + ' ' + formatMyt(c.time) + ' body close ' + c.close.toFixed(2),
      timing,
      thWindowLabel: thWin ? thWin.centreLabel + ' (' + thWin.label + ')' : 'FC dalam H1 sama',
      zoneTop,
      zoneBottom,
      entryPrice,
      rejectionWick: round2(wick),
      slPrice,
      tp1Price,
      tp2Price,
      tp3Price,
      slPips,
      tp1Pips: pips(entryPrice, tp1Price),
      tp2Pips: pips(entryPrice, tp2Price),
      tp3Pips: pips(entryPrice, tp3Price),
      status,
      statusLabel,
      distancePips: dist,
      inZone,
      h4Aligned: aligned,
      riskUscPer001: Math.round(slPips * 0.1 * 100) / 100,
      createdAt: closeTime,
    };
    void setupType;
    valid.push(setup);
    if (valid.length >= 6) break;
  }
  void steps;

  const stage = window.active ? 'Window TH aktif · menunggu confirmation' : 'Menunggu window TH / confirmation';
  return { valid, result: {
    ...base,
    setup: null,
    stage,
    reason:
      lastRejectReason ||
      (nearestLevel
        ? 'Belum ada body close ' + confirmTf + ' yang reject level. Level terdekat ' + nearestLevel.origin + ' ' + nearestLevel.price.toFixed(2) + '.'
        : 'Belum ada setup TH yang sah.'),
  } };
}

/** Pick levels to draw: nearest N above and below price, preferring HTF. */
export function chartLevels(result: ThScanResult, perSide = 3): SnrLevel[] {
  const rank = (l: SnrLevel) => (l.sourceTf === 'H4' ? 0 : l.sourceTf === 'H1' ? 1 : l.sourceTf === 'SESSION' ? 2 : l.sourceTf === 'M15' ? 3 : 4);
  const above = result.levels.filter((l) => l.price > result.price).sort((a, b) => a.price - b.price);
  const below = result.levels.filter((l) => l.price <= result.price).sort((a, b) => b.price - a.price);
  const pick = (arr: SnrLevel[]) => {
    const chosen: SnrLevel[] = [];
    for (const l of [...arr].sort((a, b) => rank(a) - rank(b) || Math.abs(a.price - result.price) - Math.abs(b.price - result.price))) {
      if (chosen.length >= perSide) break;
      if (chosen.some((c) => Math.abs(c.price - l.price) < 1.0)) continue;
      if (Math.abs(l.price - result.price) > 40) continue;
      chosen.push(l);
    }
    return chosen;
  };
  return [...pick(above), ...pick(below)];
}

/**
 * Classify a confirmed setup into the CSC chart patterns:
 *  - H1 BO + pullback to prior-hour SNR ("snr jam yg lama") with rejection close
 *  - Conti Buy / Conti Sell: failed BO of HTF S/R, minor opposite break, 2nd move continuation
 *  - Reversal structure RBS/SBR 2nd entry after BO pullback
 *  - S→R (SBR) / R→S (RBS) step ladder retests along the trend
 */
function classifyCscSetup(
  dir: ThDirection,
  level: SnrLevel,
  c: Candle,
  closeTime: number,
  index: number,
  closed: Candle[],
  candidates: Candidate[],
  h1All: Candle[],
  h1Closed: Candle[],
  allLevels: SnrLevel[],
  secondMove: boolean
): { kind: CscSetupKind; label: string } {
  const L = level.price;
  const confirmHour = h1StartOf(c.time);
  const lookbackStart = closeTime - 8 * TF_MS.H1;

  // H1 BO in the setup direction within the last 8 hours, before this confirmation closed
  let h1Bo: Candle | null = null;
  for (let i = h1Closed.length - 1; i >= 0; i--) {
    const h = h1Closed[i];
    if (h.time < lookbackStart) break;
    if (h.time + TF_MS.H1 > closeTime) continue;
    if (dir === 'SELL' && h.close < h.open && h.open - h.close >= 3) { h1Bo = h; break; }
    if (dir === 'BUY' && h.close > h.open && h.close - h.open >= 3) { h1Bo = h; break; }
  }

  // Prior-hour SNR: previous H1 candle's high (SELL) / low (BUY), or an HTF level touched in an earlier hour
  const prevHour = h1All.find((h) => h.time === confirmHour - TF_MS.H1) ?? null;
  const priorHourSnr = prevHour ? (dir === 'SELL' ? prevHour.high : prevHour.low) : null;
  const nearPriorHour = priorHourSnr !== null && Math.abs(priorHourSnr - L) <= 1.5;
  const levelFromEarlierHour = level.createdTime > 0 && h1StartOf(level.createdTime) < confirmHour;
  const isOldHourSnr = nearPriorHour || (levelFromEarlierHour && (level.sourceTf === 'H1' || level.sourceTf === 'H4' || level.sourceTf === 'SESSION'));

  const flipped = (dir === 'SELL' && level.role === 'SBR') || (dir === 'BUY' && level.role === 'RBS');
  const earlierSame = candidates.filter((o) => o.direction === dir && o.index < index);
  const isSecondEntry = secondMove || earlierSame.length > 0;

  // Continuation: price failed to break the HTF S/R in trend direction before turning
  let failedHtfBreak = false;
  const htfLevels = allLevels.filter((l) => l.sourceTf === 'H1' || l.sourceTf === 'H4');
  const recent = closed.slice(Math.max(0, index - 24), index + 1);
  if (dir === 'SELL') {
    const lows = htfLevels.filter((l) => l.price < L - 1).map((l) => l.price);
    const support = lows.length ? Math.max(...lows) : null;
    if (support !== null) {
      const minLow = Math.min(...recent.map((x) => x.low));
      failedHtfBreak = minLow <= support + 1.5 && minLow >= support - 0.5 && !recent.some((x) => x.close < support);
    }
  } else {
    const highs = htfLevels.filter((l) => l.price > L + 1).map((l) => l.price);
    const resistance = highs.length ? Math.min(...highs) : null;
    if (resistance !== null) {
      const maxHigh = Math.max(...recent.map((x) => x.high));
      failedHtfBreak = maxHigh >= resistance - 1.5 && maxHigh <= resistance + 0.5 && !recent.some((x) => x.close > resistance);
    }
  }

  const atXx00 = (() => {
    const w = getThWindowForTime(closeTime) ?? getThWindowForTime(c.time);
    return w?.minute === 0;
  })();

  if (h1Bo && isOldHourSnr && !isSecondEntry) {
    return {
      kind: 'H1_BO_PULLBACK_SNR_JAM_LAMA',
      label: 'H1 BO + Pullback SNR Jam Lama' + (atXx00 ? ' (xx:00)' : '') + ' · Rejection ' + dir,
    };
  }
  if (flipped && isSecondEntry) {
    return {
      kind: 'REVERSAL_RBS_SBR_2ND_ENTRY',
      label: 'Reversal Structure ' + (dir === 'BUY' ? 'RBS' : 'SBR') + ' 2nd Entry' + (atXx00 ? ' (xx:00)' : ''),
    };
  }
  if (failedHtfBreak || (isSecondEntry && !flipped)) {
    return {
      kind: 'CONTI_2ND_MOVE',
      label: (dir === 'BUY' ? 'Conti Buy' : 'Conti Sell') + ' · 2nd Move Continuation' + (failedHtfBreak ? ' (gagal BO S/R HTF)' : ''),
    };
  }
  if (flipped) {
    return {
      kind: 'STEP_LADDER_SBR_RBS',
      label: dir === 'SELL' ? 'S→R (SBR) Step Ladder · Retest' : 'R→S (RBS) Step Ladder · Retest',
    };
  }
  if (h1Bo && isOldHourSnr) {
    return { kind: 'H1_BO_PULLBACK_SNR_JAM_LAMA', label: 'H1 BO + Pullback SNR Jam Lama · Rejection ' + dir };
  }
  return { kind: 'REJECTION_SNR', label: 'Rejection ' + (dir === 'SELL' ? 'Resistance' : 'Support') + ' · ' + level.origin };
}
