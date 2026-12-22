import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SetupLifecycleManager } from './setupLifecycle.js';
import type { RiskTier, SnrLevel, StructureResult, ThDirection, ThScanResult, ThSetup } from './tradingHoursEngine.js';

function makeLevel(price: number, dir: ThDirection, sourceTf: SnrLevel['sourceTf'] = 'M15', createdTime = 0): SnrLevel {
  return {
    id: `lvl-${sourceTf}-${price.toFixed(2)}`,
    price,
    sourceTf,
    role: dir === 'SELL' ? 'SBR' : 'RBS',
    origin: `${sourceTf} ${dir === 'SELL' ? 'SBR' : 'RBS'}`,
    touches: 2,
    lastTouchTime: createdTime,
    createdTime,
  };
}

function makeSetup(overrides: Partial<ThSetup> = {}): ThSetup {
  const tier: RiskTier = overrides.tier ?? 'medium';
  const dir: ThDirection = overrides.direction ?? 'SELL';
  const levelPrice = overrides.level?.price ?? 3600.0;
  const confirmTime = overrides.confirmTime ?? 1_797_924_000_000;
  const confirmCloseTime = overrides.confirmCloseTime ?? confirmTime + 300_000;
  const zoneBottom = overrides.zoneBottom ?? (dir === 'SELL' ? levelPrice : levelPrice - 3.0);
  const zoneTop = overrides.zoneTop ?? (dir === 'SELL' ? levelPrice + 3.0 : levelPrice);
  const entryPrice = overrides.entryPrice ?? (dir === 'SELL' ? zoneBottom : zoneTop);
  const slPrice = overrides.slPrice ?? (dir === 'SELL' ? zoneTop + 2.0 : zoneBottom - 2.0);
  const tp1Price = overrides.tp1Price ?? (dir === 'SELL' ? entryPrice - 5.0 : entryPrice + 5.0);
  const tp2Price = overrides.tp2Price ?? (dir === 'SELL' ? entryPrice - 10.0 : entryPrice + 10.0);
  const tp3Price = overrides.tp3Price ?? (dir === 'SELL' ? entryPrice - 15.0 : entryPrice + 15.0);

  return {
    id: overrides.id ?? `TH-${tier.toUpperCase()}-${dir}-M5-${confirmTime}-${levelPrice.toFixed(2)}`,
    tier,
    tierLabel: tier === 'low' ? 'Low Risk' : tier === 'medium' ? 'Medium Risk' : 'High Risk',
    direction: dir,
    setupType: overrides.setupType ?? 'Reversal Structure SBR 2nd Entry',
    setupKind: overrides.setupKind ?? 'REVERSAL_RBS_SBR_2ND_ENTRY',
    trendSource: 'H4+H1',
    level: overrides.level ?? makeLevel(levelPrice, dir, 'M15', confirmTime - 900_000),
    confirmTf: tier === 'low' ? 'M15' : tier === 'medium' ? 'M5' : 'M1',
    confirmTime,
    confirmCloseTime,
    confirmClose: dir === 'SELL' ? levelPrice - 0.5 : levelPrice + 0.5,
    confirmLabel: 'M5 15:00 body close',
    timing: 'TH_WINDOW',
    thWindowLabel: '15:00 (XX:00)',
    zoneTop,
    zoneBottom,
    entryPrice,
    rejectionWick: dir === 'SELL' ? zoneTop : zoneBottom,
    slPrice,
    tp1Price,
    tp2Price,
    tp3Price,
    slPips: 50,
    tp1Pips: 50,
    tp2Pips: 100,
    tp3Pips: 150,
    status: overrides.status ?? 'ACTIVE',
    statusLabel: overrides.statusLabel ?? 'AKTIF · tunggu pullback ke kawasan entry',
    distancePips: 10,
    inZone: overrides.inZone ?? false,
    h4Aligned: true,
    riskUscPer001: 5.0,
    createdAt: confirmCloseTime,
  };
}

function makeScan(setups: Partial<Record<RiskTier, ThSetup | null>>, price = 3598.5): ThScanResult {
  const mkTier = (tier: RiskTier) => ({
    tier,
    tierLabel: tier === 'low' ? 'Low Risk' : tier === 'medium' ? 'Medium Risk' : 'High Risk',
    subtitle: '',
    setup: setups[tier] ?? null,
    stage: setups[tier] ? 'Aktif' : 'Menunggu',
    reason: '',
    steps: [],
    nearestLevel: null,
  });

  return {
    scannedAt: Date.now(),
    price,
    h4: { bias: 'BEARISH', label: 'Bearish', lastHigh: null, prevHigh: null, lastLow: null, prevLow: null, lastEvent: null } satisfies StructureResult,
    h1: { bias: 'BEARISH', label: 'Bearish', lastHigh: null, prevHigh: null, lastLow: null, prevLow: null, lastEvent: null } satisfies StructureResult,
    m15: { bias: 'BEARISH', label: 'Bearish', lastHigh: null, prevHigh: null, lastLow: null, prevLow: null, lastEvent: null } satisfies StructureResult,
    m5: { bias: 'BEARISH', label: 'Bearish', lastHigh: null, prevHigh: null, lastLow: null, prevLow: null, lastEvent: null } satisfies StructureResult,
    window: {
      active: true,
      statusLabel: 'ACTIVE TH WINDOW',
      current: null,
      next: { minute: 0, label: 'XX:00', centreAt: 0, startAt: 0, endAt: 0, centreLabel: '15:00', strength: '' },
      endsInMs: 60_000,
      startsInMs: 0,
      countdownMs: 60_000,
      nowMyt: '15:00:00',
    },
    session: { ukDst: false, usDst: false, seasonLabel: 'Winter', currentSession: 'London', today: [], nextEvent: null },
    sessionLevels: { asiaHigh: null, asiaLow: null, prevDayHigh: null, prevDayLow: null, dayOpen: 3620, dayHigh: 3625, dayLow: 3590, h1Open: 3605 },
    levels: [],
    tiers: { low: mkTier('low'), medium: mkTier('medium'), high: mkTier('high') },
    latestClosed: {},
    trend: { bias: 'BEARISH', direction: 'SELL', source: 'H4+H1', label: 'SELL' },
    hourlyPath: { hourLabel: '15:00', path: 'OLHC', pathLabel: 'OLHC', bullish: false, open: 3605, high: 3608, low: 3595, close: 3598, highTime: 0, lowTime: 0, sourceTf: 'M5' },
  };
}

test('locks active setup and does NOT replace or re-alert on subsequent candles or shifted levels', () => {
  const mgr = new SetupLifecycleManager();
  const t0 = 1_797_924_300_000;
  const s1 = makeSetup({ tier: 'medium', direction: 'SELL', confirmTime: t0 - 300_000, confirmCloseTime: t0 });

  // 1st tick: locks s1 and emits NEW_SETUP once
  const r1 = mgr.reconcile(makeScan({ medium: s1 }, 3598.5), { price: 3598.5 }, t0 + 1000);
  assert.equal(r1.events.length, 1);
  assert.equal(r1.events[0].type, 'NEW_SETUP');
  assert.equal(r1.scan.tiers.medium.setup?.id, s1.id);
  assert.equal(r1.scan.tiers.medium.setup?.locked, true);

  // 2nd tick: new candle forms at the same zone -> different ID & slightly shifted level
  const s2SameZoneNewCandle = makeSetup({
    tier: 'medium',
    direction: 'SELL',
    confirmTime: t0,
    confirmCloseTime: t0 + 300_000,
    level: makeLevel(3600.8, 'SELL', 'M15', t0 - 900_000),
  });
  const r2 = mgr.reconcile(makeScan({ medium: s2SameZoneNewCandle }, 3599.2), { price: 3599.2 }, t0 + 301_000);
  assert.equal(r2.events.length, 0);
  assert.equal(r2.scan.tiers.medium.setup?.id, s1.id); // still locked to original s1!

  // 3rd tick: stateless scan drops setup temporarily (null) -> server STILL keeps s1 locked
  const r3 = mgr.reconcile(makeScan({ medium: null }, 3599.0), { price: 3599.0 }, t0 + 302_000);
  assert.equal(r3.events.length, 0);
  assert.equal(r3.scan.tiers.medium.setup?.id, s1.id);
});

test('triggers HIT_TP1, HIT_TP2, HIT_TP3 in order (each once) and unlocks ONLY after HIT_TP3', () => {
  const mgr = new SetupLifecycleManager();
  const t0 = 1_797_924_300_000;
  // SELL zone 3600-3603, entry 3600, SL 3605, TP1 3595, TP2 3590, TP3 3585
  const s1 = makeSetup({ tier: 'medium', direction: 'SELL', confirmTime: t0 - 300_000, confirmCloseTime: t0 });

  // Lock while waiting entry
  const r0 = mgr.reconcile(makeScan({ medium: s1 }, 3598.5), { price: 3598.5 }, t0 + 1000);
  assert.equal(r0.events.map((e) => e.type).join(','), 'NEW_SETUP');
  assert.equal(mgr.getActive('medium')?.entered, false);

  // Price enters zone [3600, 3603] -> entered = true, still locked, no extra event
  const rEntry = mgr.reconcile(makeScan({ medium: s1 }, 3600.5), { price: 3600.5 }, t0 + 2000);
  assert.equal(rEntry.events.length, 0);
  assert.equal(mgr.getActive('medium')?.entered, true);

  // Price hits TP1 (3595.0)
  const rTp1 = mgr.reconcile(makeScan({ medium: null }, 3594.9), { price: 3594.9 }, t0 + 3000);
  assert.deepEqual(rTp1.events.map((e) => e.type), ['HIT_TP1']);
  assert.ok(mgr.getActive('medium')); // STILL locked waiting for TP2/TP3/SL!
  assert.equal(rTp1.scan.tiers.medium.setup?.hitTp1, true);

  // Stays below TP1 -> does NOT re-fire HIT_TP1
  const rTp1Again = mgr.reconcile(makeScan({ medium: null }, 3593.0), { price: 3593.0 }, t0 + 4000);
  assert.equal(rTp1Again.events.length, 0);

  // Price hits TP2 (3590.0)
  const rTp2 = mgr.reconcile(makeScan({ medium: null }, 3589.8), { price: 3589.8 }, t0 + 5000);
  assert.deepEqual(rTp2.events.map((e) => e.type), ['HIT_TP2']);
  assert.ok(mgr.getActive('medium')); // STILL locked waiting for TP3/SL!
  assert.equal(rTp2.scan.tiers.medium.setup?.hitTp2, true);

  // Price hits TP3 (3585.0) -> fires HIT_TP3 and UNLOCKS tier
  const rTp3 = mgr.reconcile(makeScan({ medium: null }, 3584.7), { price: 3584.7 }, t0 + 6000);
  assert.deepEqual(rTp3.events.map((e) => e.type), ['HIT_TP3']);
  assert.equal(mgr.getActive('medium'), null);
  assert.equal(rTp3.scan.tiers.medium.setup, null);

  // Re-scanning the old pre-resolution setup is REJECTED
  const rOld = mgr.reconcile(makeScan({ medium: s1 }, 3584.5), { price: 3584.5 }, t0 + 7000);
  assert.equal(rOld.events.length, 0);
  assert.equal(mgr.getActive('medium'), null);

  // Brand-new setup confirmed AFTER resolvedAt (t0 + 6000) IS accepted and locked!
  const sNew = makeSetup({
    tier: 'medium',
    direction: 'SELL',
    confirmTime: t0 + 60_000,
    confirmCloseTime: t0 + 360_000,
    level: makeLevel(3588.0, 'SELL', 'M15', t0),
  });
  const rNew = mgr.reconcile(makeScan({ medium: sNew }, 3586.5), { price: 3586.5 }, t0 + 361_000);
  assert.deepEqual(rNew.events.map((e) => e.type), ['NEW_SETUP']);
  assert.equal(mgr.getActive('medium')?.setup.id, sNew.id);
});

test('triggers HIT_SL (once) including after TP1, unlocks tier, and allows new setup only after SL', () => {
  const mgr = new SetupLifecycleManager();
  const t0 = 1_797_924_300_000;
  // BUY zone 3597-3600, entry 3600, SL 3595, TP1 3605, TP2 3610, TP3 3615
  const sBuy = makeSetup({
    tier: 'low',
    direction: 'BUY',
    level: makeLevel(3600.0, 'BUY', 'H1', t0 - 3_600_000),
    confirmTime: t0 - 900_000,
    confirmCloseTime: t0,
    inZone: true,
  });

  const r1 = mgr.reconcile(makeScan({ low: sBuy }, 3599.0), { price: 3599.0 }, t0 + 1000);
  assert.deepEqual(r1.events.map((e) => e.type), ['NEW_SETUP']);
  assert.equal(mgr.getActive('low')?.entered, true);

  // Hits TP1 (3605)
  const rTp1 = mgr.reconcile(makeScan({ low: null }, 3605.2), { price: 3605.2 }, t0 + 2000);
  assert.deepEqual(rTp1.events.map((e) => e.type), ['HIT_TP1']);

  // Reverses and hits SL (3595) -> emits HIT_SL with reachedTp1=true and unlocks
  const rSl = mgr.reconcile(makeScan({ low: null }, 3594.8), { price: 3594.8 }, t0 + 3000);
  assert.deepEqual(rSl.events.map((e) => e.type), ['HIT_SL']);
  assert.equal(rSl.events[0].reachedTp1, true);
  assert.equal(rSl.events[0].reachedTp2, false);
  assert.equal(mgr.getActive('low'), null);

  // Does not re-fire HIT_SL on next tick
  const rAfter = mgr.reconcile(makeScan({ low: null }, 3593.0), { price: 3593.0 }, t0 + 4000);
  assert.equal(rAfter.events.length, 0);
});

test('price running to TP1 without ever touching entry zone unlocks as MISSED with no false HIT_TP1', () => {
  const mgr = new SetupLifecycleManager();
  const t0 = 1_797_924_300_000;
  // SELL zone 3600-3603, TP1 3595
  const s1 = makeSetup({ tier: 'high', direction: 'SELL', confirmTime: t0 - 60_000, confirmCloseTime: t0 });

  mgr.reconcile(makeScan({ high: s1 }, 3598.5), { price: 3598.5 }, t0 + 1000);
  assert.equal(mgr.getActive('high')?.entered, false);

  // Drops straight to 3594.5 without touching 3600
  const rMissed = mgr.reconcile(makeScan({ high: null }, 3594.5), { price: 3594.5 }, t0 + 2000);
  assert.equal(rMissed.events.length, 0); // NO false HIT_TP1!
  assert.equal(mgr.getActive('high'), null); // unlocked cleanly
  assert.equal(mgr.getSnapshot().recentResolved[0].outcome, 'MISSED');
});

test('persists locked & resolved state across restarts and suppresses fuzzy duplicates', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-lifecycle-'));
  const file = path.join(tmpDir, 'tracked-setups.json');
  try {
    const t0 = 1_797_924_300_000;
    const s1 = makeSetup({ tier: 'medium', direction: 'SELL', confirmTime: t0 - 300_000, confirmCloseTime: t0 });

    const mgr1 = new SetupLifecycleManager({ storageFile: file });
    const r1 = mgr1.reconcile(makeScan({ medium: s1 }, 3600.2), { price: 3600.2 }, t0 + 1000);
    assert.deepEqual(r1.events.map((e) => e.type), ['NEW_SETUP']);

    // Simulate server restart by loading fresh manager from disk
    const mgr2 = new SetupLifecycleManager({ storageFile: file });
    assert.equal(mgr2.getActive('medium')?.setup.id, s1.id);

    // Next tick with same/shifted setup does NOT re-alert NEW_SETUP
    const s1Shifted = makeSetup({
      tier: 'medium',
      direction: 'SELL',
      confirmTime: t0 - 240_000,
      confirmCloseTime: t0 + 60_000,
      level: makeLevel(3601.5, 'SELL', 'M15', t0 - 900_000),
    });
    const r2 = mgr2.reconcile(makeScan({ medium: s1Shifted }, 3599.5), { price: 3599.5 }, t0 + 2000);
    assert.equal(r2.events.length, 0);
    assert.equal(r2.scan.tiers.medium.setup?.id, s1.id);

    // Hits SL -> persists resolved state
    const rSl = mgr2.reconcile(makeScan({ medium: null }, 3605.5), { price: 3605.5 }, t0 + 3000);
    assert.deepEqual(rSl.events.map((e) => e.type), ['HIT_SL']);

    // Another restart -> fuzzy duplicate of resolved setup is still rejected
    const mgr3 = new SetupLifecycleManager({ storageFile: file });
    const rDup = mgr3.reconcile(makeScan({ medium: s1Shifted }, 3599.5), { price: 3599.5 }, t0 + 4000);
    assert.equal(rDup.events.length, 0);
    assert.equal(mgr3.getActive('medium'), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('seedOnly locks active setup on boot without firing NEW_SETUP, then still fires HIT_TP1', () => {
  const mgr = new SetupLifecycleManager();
  const t0 = 1_797_924_300_000;
  const s1 = makeSetup({ tier: 'medium', direction: 'SELL', confirmTime: t0 - 300_000, confirmCloseTime: t0, inZone: true });

  const rBoot = mgr.reconcile(makeScan({ medium: s1 }, 3600.5), { price: 3600.5 }, t0 + 1000, { seedOnly: true });
  assert.equal(rBoot.events.length, 0); // no spam on boot
  assert.equal(mgr.getActive('medium')?.setup.id, s1.id);

  const rTp1 = mgr.reconcile(makeScan({ medium: null }, 3594.8), { price: 3594.8 }, t0 + 2000);
  assert.deepEqual(rTp1.events.map((e) => e.type), ['HIT_TP1']);
});

test('cross-tier non-overlap guard blocks overlapping same-direction setup in another tier', () => {
  const mgr = new SetupLifecycleManager();
  const t0 = 1_797_924_300_000;
  const sMed = makeSetup({ tier: 'medium', direction: 'SELL', confirmTime: t0 - 300_000, confirmCloseTime: t0 });
  const sHighOverlap = makeSetup({
    tier: 'high',
    direction: 'SELL',
    confirmTime: t0 - 60_000,
    confirmCloseTime: t0,
    level: makeLevel(3601.0, 'SELL', 'M5', t0 - 600_000),
  });

  const r = mgr.reconcile(makeScan({ medium: sMed, high: sHighOverlap }, 3598.5), { price: 3598.5 }, t0 + 1000);
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].tier, 'medium');
  assert.equal(mgr.getActive('high'), null);
});

test('rejects candidate whose live price or confirmClose is already past TP1 without entry (17:03 ghost-setup bug)', () => {
  const mgr = new SetupLifecycleManager();
  const t0 = 1_797_930_180_000;
  // Exact production scenario: SELL zone 3604.58-3607.58, TP1 3599.58, confirmClose 3599.19, livePrice 3599.25
  const sPastTp1 = makeSetup({
    tier: 'high',
    direction: 'SELL',
    level: makeLevel(3604.58, 'SELL', 'M5', t0 - 600_000),
    confirmTime: t0 - 60_000,
    confirmCloseTime: t0,
    confirmClose: 3599.19,
    zoneBottom: 3604.58,
    zoneTop: 3607.58,
    entryPrice: 3604.58,
    slPrice: 3609.58,
    tp1Price: 3599.58,
    tp2Price: 3594.58,
    tp3Price: 3589.58,
  });

  const r = mgr.reconcile(makeScan({ high: sPastTp1 }, 3599.25), { price: 3599.25 }, t0 + 1000);
  assert.equal(r.events.length, 0); // MUST NOT fire ghost NEW_SETUP alert!
  assert.equal(mgr.getActive('high'), null);
  assert.equal(r.scan.tiers.high.setup, null);
});

test('global single-active-setup lock blocks ALL other tiers even when levels are >$3 apart', () => {
  const mgr = new SetupLifecycleManager();
  const t0 = 1_797_930_000_000;
  const sLow = makeSetup({
    tier: 'low',
    direction: 'SELL',
    level: makeLevel(3612.0, 'SELL', 'H1', t0 - 3_600_000),
    confirmTime: t0 - 900_000,
    confirmCloseTime: t0,
    confirmClose: 3610.5,
  });
  const sMedFar = makeSetup({
    tier: 'medium',
    direction: 'SELL',
    level: makeLevel(3600.0, 'SELL', 'M15', t0 - 900_000),
    confirmTime: t0 - 300_000,
    confirmCloseTime: t0,
    confirmClose: 3599.0,
  });
  const sHighFar = makeSetup({
    tier: 'high',
    direction: 'SELL',
    level: makeLevel(3592.0, 'SELL', 'M5', t0 - 300_000),
    confirmTime: t0 - 60_000,
    confirmCloseTime: t0,
    confirmClose: 3591.0,
  });

  // All 3 tiers present on same tick -> ONLY low locks; medium & high are held (zero overlap)
  const r1 = mgr.reconcile(makeScan({ low: sLow, medium: sMedFar, high: sHighFar }, 3610.0), { price: 3610.0 }, t0 + 1000);
  assert.equal(r1.events.length, 1);
  assert.equal(r1.events[0].tier, 'low');
  assert.ok(r1.scan.tiers.low.setup);
  assert.equal(r1.scan.tiers.medium.setup, null);
  assert.equal(r1.scan.tiers.high.setup, null);
  assert.equal(mgr.getActive('medium'), null);
  assert.equal(mgr.getActive('high'), null);

  // overlayScan also guarantees zero overlap across all 3 tiers
  const overlaid = mgr.overlayScan(makeScan({ low: sLow, medium: sMedFar, high: sHighFar }, 3610.0), 3610.0);
  const activeCount = (['low', 'medium', 'high'] as RiskTier[]).filter((t) => overlaid.tiers[t].setup !== null).length;
  assert.equal(activeCount, 1);
});

test('when HIGH is already locked, a later LOW candidate is held until HIGH hits TP3 or SL', () => {
  const mgr = new SetupLifecycleManager();
  const t0 = 1_797_930_000_000;
  const sHigh = makeSetup({
    tier: 'high',
    direction: 'SELL',
    level: makeLevel(3600.0, 'SELL', 'M5', t0 - 300_000),
    confirmTime: t0 - 60_000,
    confirmCloseTime: t0,
    confirmClose: 3599.2,
    inZone: true,
  });
  const sLowLater = makeSetup({
    tier: 'low',
    direction: 'SELL',
    level: makeLevel(3612.0, 'SELL', 'H1', t0 - 3_600_000),
    confirmTime: t0,
    confirmCloseTime: t0 + 900_000,
    confirmClose: 3610.5,
  });

  const r1 = mgr.reconcile(makeScan({ high: sHigh }, 3600.5), { price: 3600.5 }, t0 + 1000);
  assert.equal(r1.events.length, 1);
  assert.equal(r1.events[0].tier, 'high');

  // While high is still running, low emits a candidate -> MUST be held!
  const r2 = mgr.reconcile(makeScan({ low: sLowLater, high: null }, 3599.0), { price: 3599.0 }, t0 + 901_000);
  assert.equal(r2.events.length, 0);
  assert.equal(r2.scan.tiers.low.setup, null);
  assert.equal(r2.scan.tiers.high.setup?.id, sHigh.id);
});

test('cross-tier post-resolution gate blocks pre-resolution candidates in OTHER tiers after SL', () => {
  const mgr = new SetupLifecycleManager();
  const t0 = 1_797_930_000_000;
  const sMed = makeSetup({
    tier: 'medium',
    direction: 'SELL',
    level: makeLevel(3599.53, 'SELL', 'M15', t0 - 900_000),
    confirmTime: t0 - 300_000,
    confirmCloseTime: t0,
    confirmClose: 3598.5,
    inZone: true,
  });

  mgr.reconcile(makeScan({ medium: sMed }, 3600.0), { price: 3600.0 }, t0 + 1000);
  // Medium hits SL at t0 + 2000
  const rSl = mgr.reconcile(makeScan({ medium: null }, 3605.0), { price: 3605.0 }, t0 + 2000);
  assert.deepEqual(rSl.events.map((e) => e.type), ['HIT_SL']);

  // High candidate whose candle closed BEFORE SL (confirmCloseTime <= t0 + 2000) is rejected
  const sHighOld = makeSetup({
    tier: 'high',
    direction: 'SELL',
    level: makeLevel(3608.0, 'SELL', 'M5', t0 - 300_000),
    confirmTime: t0 - 60_000,
    confirmCloseTime: t0 + 1000,
    confirmClose: 3607.2,
  });
  const rOld = mgr.reconcile(makeScan({ high: sHighOld }, 3606.5), { price: 3606.5 }, t0 + 3000);
  assert.equal(rOld.events.length, 0);
  assert.equal(mgr.getActive('high'), null);
});

test('load() sanitizes legacy persisted files that had >1 active tier to keep only highest priority', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-legacy-'));
  const file = path.join(tmpDir, 'tracked-setups.json');
  try {
    const t0 = 1_797_930_000_000;
    const sLow = makeSetup({ tier: 'low', direction: 'SELL', confirmTime: t0 - 900_000, confirmCloseTime: t0 });
    const sHigh = makeSetup({ tier: 'high', direction: 'SELL', confirmTime: t0 - 60_000, confirmCloseTime: t0 });
    const mkTracked = (s: ThSetup) => ({
      setup: s,
      setupKey: `${s.tier}|SELL|${s.confirmTime}|3600`,
      fuzzyKey: `${s.tier}|SELL|3600`,
      tier: s.tier,
      direction: s.direction,
      levelPrice: s.level.price,
      zoneTop: s.zoneTop,
      zoneBottom: s.zoneBottom,
      entryPrice: s.entryPrice,
      slPrice: s.slPrice,
      tp1Price: s.tp1Price,
      tp2Price: s.tp2Price,
      tp3Price: s.tp3Price,
      confirmTime: s.confirmTime,
      confirmCloseTime: s.confirmCloseTime,
      lockedAt: t0,
      entered: true,
      filledAt: t0,
      hitTp1: false,
      hitTp1At: null,
      hitTp2: false,
      hitTp2At: null,
      hitTp3: false,
      hitTp3At: null,
      hitSl: false,
      hitSlAt: null,
      lifecycleStatus: 'LOCKED_RUNNING',
      notifiedEvents: ['NEW_SETUP'],
    });
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        active: { low: mkTracked(sLow), medium: null, high: mkTracked(sHigh) },
        resolvedHistory: [],
        lastResolvedAt: { low: null, medium: null, high: null },
        emittedEventKeys: [],
      })
    );

    const mgr = new SetupLifecycleManager({ storageFile: file });
    assert.ok(mgr.getActive('low'));
    assert.equal(mgr.getActive('medium'), null);
    assert.equal(mgr.getActive('high'), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
