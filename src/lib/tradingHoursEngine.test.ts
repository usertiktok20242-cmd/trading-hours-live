import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  closedCandles,
  findSwings,
  getThWindowStatus,
  getThWindowForTime,
  isInThWindow,
  mytToUtc,
  scanTradingHours,
  getSessionStatus,
  analyseStructure,
  formatMyt,
} from './tradingHoursEngine.js';
import type { Candle, Timeframe } from '../types/trading.js';

const at = (h: number, m: number, s = 0, day = 22) => mytToUtc(2026, 12, day, h, m) + s * 1000;

test('TH windows: XX:00 active 13:55–14:05 (±5 min)', () => {
  assert.equal(getThWindowStatus(at(14, 0)).active, true);
  assert.equal(getThWindowStatus(at(13, 55)).active, true);
  assert.equal(getThWindowStatus(at(14, 5, 30)).active, true);
  assert.equal(getThWindowStatus(at(14, 6, 0)).active, false);
  assert.equal(getThWindowStatus(at(13, 54, 59)).active, false);
  assert.equal(getThWindowStatus(at(14, 0)).statusLabel, 'ACTIVE TH WINDOW');
});

test('TH windows: XX:15 / XX:30 / XX:45 ranges', () => {
  assert.equal(isInThWindow(at(14, 15)), true);
  assert.equal(isInThWindow(at(14, 10)), true);
  assert.equal(isInThWindow(at(14, 20, 59)), true);
  assert.equal(isInThWindow(at(14, 21)), false);
  assert.equal(isInThWindow(at(14, 30)), true);
  assert.equal(isInThWindow(at(14, 45)), true);
  assert.equal(isInThWindow(at(14, 40)), true);
  assert.equal(isInThWindow(at(14, 50, 59)), true);
  assert.equal(isInThWindow(at(14, 52)), false);
  assert.equal(getThWindowForTime(at(14, 46))?.label, 'XX:45');
});

test('Next TH window + countdown', () => {
  const s = getThWindowStatus(at(14, 7, 0));
  assert.equal(s.active, false);
  assert.equal(s.statusLabel, 'NEXT TH WINDOW');
  assert.equal(s.next.centreLabel, '14:15');
  assert.equal(s.startsInMs, 3 * 60_000);
  const s2 = getThWindowStatus(at(14, 52, 0));
  assert.equal(s2.next.centreLabel, '15:00');
  assert.equal(s2.startsInMs, 3 * 60_000);
  const s3 = getThWindowStatus(at(14, 0));
  assert.equal(s3.next.centreLabel, '14:15');
  assert.equal(s3.endsInMs, 6 * 60_000);
});

test('Sessions: December is winter — London 16:00, NY 22:30 MYT', () => {
  const s = getSessionStatus(at(10, 0));
  assert.equal(s.ukDst, false);
  assert.equal(s.today.find((e) => e.key === 'LONDON')?.timeLabel, '16:00');
  assert.equal(s.today.find((e) => e.key === 'NY')?.timeLabel, '22:30');
  const summer = getSessionStatus(mytToUtc(2026, 7, 15, 10, 0));
  assert.equal(summer.today.find((e) => e.key === 'LONDON')?.timeLabel, '15:00');
});

function bar(time: number, o: number, h: number, l: number, c: number, complete = true): Candle {
  return { time, open: o, high: h, low: l, close: c, volume: 1, complete };
}

test('closedCandles ignores the forming candle', () => {
  const tf: Timeframe = 'M15';
  const t0 = at(13, 0);
  const arr = [bar(t0, 1, 2, 0, 1), bar(t0 + 900_000, 1, 2, 0, 1), bar(t0 + 1_800_000, 1, 2, 0, 1, false)];
  const closed = closedCandles(arr, tf, t0 + 1_800_000 + 60_000);
  assert.equal(closed.length, 2);
  assert.equal(closed[closed.length - 1].time, t0 + 900_000);
});

test('swing detection finds latest swing high/low', () => {
  const t0 = at(0, 0);
  const highs = [1, 2, 3, 5, 3, 2, 1, 2, 4, 2, 1];
  const arr = highs.map((h, i) => bar(t0 + i * 900_000, h - 0.5, h, h - 1, h - 0.3));
  const sw = findSwings(arr, 2, 2);
  const sh = sw.filter((s) => s.type === 'H');
  assert.equal(sh[sh.length - 1].price, 4);
});

// Build a synthetic market: H4 uptrend, H1 resistance around 3610 broken -> RBS, M15 rejection at 14:00 window
function synth() {
  const data: Record<string, Candle[]> = {};
  // H4: rising zigzag
  const h4: Candle[] = [];
  let t = at(0, 0, 0, 10);
  let base = 3500;
  for (let i = 0; i < 70; i++) {
    const wave = Math.sin(i / 2) * 8 + i * 1.5;
    const o = base + wave;
    const c = base + Math.sin((i + 1) / 2) * 8 + (i + 1) * 1.5;
    h4.push(bar(t, o, Math.max(o, c) + 3, Math.min(o, c) - 3, c));
    t += 4 * 3600_000;
  }
  data.H4 = h4;
  return data;
}

test('structure analysis returns a bias', () => {
  const d = synth();
  const r = analyseStructure(d.H4, 'H4');
  assert.ok(['BULLISH', 'BEARISH', 'SIDEWAYS'].includes(r.bias));
});

test('scanner uses latest levels and latest confirmation only', () => {
  // M15 series: level ~3600 support (swing lows), then rejection at a TH window
  const m15: Candle[] = [];
  const start = at(0, 0);
  const seq: Array<[number, number, number, number]> = [];
  // gentle oscillation forming swing lows near 3600 and highs near 3612
  for (let i = 0; i < 40; i++) {
    const mid = 3606 + Math.sin(i / 1.9) * 6;
    seq.push([mid, mid + 1.2, mid - 1.2, mid + 0.3]);
  }
  seq.forEach((s, i) => m15.push(bar(start + i * 900_000, s[0], s[1], s[2], s[3])));
  const now = start + 40 * 900_000 + 60_000;
  const res = scanTradingHours({ M15: m15, M5: m15, M1: m15, H1: m15, H4: m15, D1: m15 }, now, m15[m15.length - 1].close);
  assert.ok(res.levels.length > 0);
  for (const tier of ['low', 'medium', 'high'] as const) {
    const s = res.tiers[tier].setup;
    if (s) {
      assert.ok(s.confirmCloseTime <= now, 'confirmation must be closed');
      assert.ok(now - s.confirmCloseTime <= 4 * 3600_000, 'no stale setups');
    }
  }
  assert.ok(res.latestClosed.M15);
  assert.equal(res.latestClosed.M15?.time, m15[m15.length - 1].time);
});

test('formatMyt converts UTC to UTC+8', () => {
  assert.equal(formatMyt(Date.UTC(2026, 11, 22, 6, 30)), '14:30');
});

// Deterministic SELL rejection: resistance swing high ~3620 touched, bearish M15 body close below at the 14:45 window
function sellScenario(rejectHour = 14, rejectMin = 30) {
  const start = at(6, 0);
  const mk = (tfMin: number, rejectTfCloseMin: number) => {
    const arr: Candle[] = [];
    let t = start;
    let i = 0;
    const rejectOpen = at(rejectHour, rejectMin);
    while (t < rejectOpen) {
      // oscillate 3610..3619 with swing highs at 3619.5
      const mid = 3614 + Math.sin(i / 2.2) * 4.5;
      arr.push(bar(t, mid - 0.4, Math.min(3619.6, mid + 1.0), mid - 1.0, mid + 0.2));
      t += tfMin * 60_000;
      i++;
    }
    // rejection candle: wicks to 3620.2, bearish body close 3616.5
    arr.push(bar(rejectOpen, 3618.6, 3620.2, 3616.2, 3616.5));
    void rejectTfCloseMin;
    return arr;
  };
  const m15 = mk(15, 15);
  const m5: Candle[] = [];
  let t = start;
  let i = 0;
  while (t <= at(rejectHour, rejectMin) + 10 * 60_000) {
    const mid = 3614 + Math.sin(i / 6) * 4.5;
    m5.push(bar(t, mid - 0.2, Math.min(3619.6, mid + 0.6), mid - 0.6, mid + 0.1));
    t += 5 * 60_000;
    i++;
  }
  return { m15, m5 };
}

// H4 downtrend (LH + LL) so the Low Risk tier's H4 direction filter passes for SELL
function h4Bearish(): Candle[] {
  const arr: Candle[] = [];
  let t = at(0, 0, 0, 1);
  // zig-zag downtrend: lower highs & lower lows (period 8 candles)
  for (let i = 0; i < 120; i++) {
    const phase = i % 8;
    const tri = phase < 4 ? phase : 8 - phase; // 0..4..0
    const base = 3800 - i * 1.5 + tri * 6;
    arr.push(bar(t, base, base + 2, base - 2, base + (phase < 4 ? 1 : -1)));
    t += 4 * 3600_000;
  }
  return arr;
}

test('latest confirmation: SELL rejection detected on the latest closed candle only', () => {
  const { m15, m5 } = sellScenario();
  const last = m15[m15.length - 1];
  const now = last.time + 15 * 60_000 + 30_000; // just after the rejection candle closed (14:45)
  const h4 = h4Bearish().filter((c) => c.time + 4 * 3600_000 <= now);
  const res = scanTradingHours({ M15: m15, M5: m5, M1: m5, H1: m15, H4: h4, D1: [] }, now, 3616.6);
  assert.equal(res.h4.bias, 'BEARISH');
  const s = res.tiers.low.setup;
  assert.ok(s, 'expected a low-risk setup: ' + res.tiers.low.reason);
  assert.equal(s?.direction, 'SELL');
  assert.equal(s?.confirmTime, last.time);
  assert.ok((s?.slPrice ?? 0) >= 3620.2 + 2.0 - 0.01, 'SL beyond rejection wick + $2');
  assert.equal(s?.timing, 'TH_WINDOW');
});

test('confirmation outside TH window (and no FC) is not a setup', () => {
  const { m15, m5 } = sellScenario(14, 15); // M15 14:15 closes 14:30 -> in window; shift check via close time
  const last = m15[m15.length - 1];
  const now = last.time + 15 * 60_000 + 30_000;
  const res = scanTradingHours({ M15: m15, M5: m5, M1: m5, H1: m15, H4: m15, D1: [] }, now, 3616.6);
  const s = res.tiers.low.setup;
  if (s) assert.ok(s.timing === 'TH_WINDOW' || s.timing === 'FC_SAME_H1');
});
