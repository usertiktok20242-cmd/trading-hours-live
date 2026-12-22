/**
 * Stateful Setup Lifecycle Manager for Trading Hours Live (XAUUSD).
 *
 * Prevents repeated alerts / flickering on already-running setups by locking
 * one active setup per risk tier (low / medium / high) until it resolves via
 * final TP (TP3 +150p), SL, or missed-entry (ran to TP1 without touching entry).
 *
 * Emits deduplicated lifecycle events:
 *   - NEW_SETUP
 *   - HIT_TP1 (+50 pips)
 *   - HIT_TP2 (+100 pips)
 *   - HIT_TP3 (+150 pips -> unlocks tier)
 *   - HIT_SL  (-> unlocks tier)
 */
import fs from 'node:fs';
import path from 'node:path';
import { PIP, type RiskTier, type ThDirection, type ThScanResult, type ThSetup } from './tradingHoursEngine.js';

export type LifecycleEventType = 'NEW_SETUP' | 'HIT_TP1' | 'HIT_TP2' | 'HIT_TP3' | 'HIT_SL';

export type LifecycleStatus =
  | 'LOCKED_WAITING_ENTRY'
  | 'LOCKED_RUNNING'
  | 'HIT_TP1'
  | 'HIT_TP2'
  | 'HIT_TP3'
  | 'HIT_SL'
  | 'MISSED';

export interface PriceTick {
  price: number;
  bid?: number | null;
  ask?: number | null;
  high?: number | null;
  low?: number | null;
}

export interface TrackedSetup {
  setup: ThSetup;
  setupKey: string;
  fuzzyKey: string;
  tier: RiskTier;
  direction: ThDirection;
  levelPrice: number;
  zoneTop: number;
  zoneBottom: number;
  entryPrice: number;
  slPrice: number;
  tp1Price: number;
  tp2Price: number;
  tp3Price: number;
  confirmTime: number;
  confirmCloseTime: number;
  lockedAt: number;
  entered: boolean;
  filledAt: number | null;
  hitTp1: boolean;
  hitTp1At: number | null;
  hitTp2: boolean;
  hitTp2At: number | null;
  hitTp3: boolean;
  hitTp3At: number | null;
  hitSl: boolean;
  hitSlAt: number | null;
  lifecycleStatus: LifecycleStatus;
  notifiedEvents: LifecycleEventType[];
}

export interface ResolvedSetupRecord {
  id: string;
  setupKey: string;
  fuzzyKey: string;
  tier: RiskTier;
  direction: ThDirection;
  setupType: string;
  levelPrice: number;
  zoneBottom: number;
  zoneTop: number;
  entryPrice: number;
  slPrice: number;
  tp1Price: number;
  tp2Price: number;
  tp3Price: number;
  confirmTime: number;
  confirmCloseTime: number;
  confirmLabel: string;
  lockedAt: number;
  resolvedAt: number;
  outcome: 'HIT_TP3' | 'HIT_SL' | 'MISSED';
  triggerPrice: number;
  entered: boolean;
  hitTp1: boolean;
  hitTp2: boolean;
  hitTp3: boolean;
  hitSl: boolean;
}

export interface LifecycleEvent {
  type: LifecycleEventType;
  tier: RiskTier;
  setupKey: string;
  dedupKey: string;
  setup: ThSetup;
  tracked: TrackedSetup;
  triggerPrice: number;
  at: number;
  reachedTp1: boolean;
  reachedTp2: boolean;
}

export interface LifecycleSnapshot {
  locked: Record<
    RiskTier,
    {
      locked: boolean;
      setupKey: string;
      id: string;
      direction: ThDirection;
      setupType: string;
      lifecycleStatus: LifecycleStatus;
      entered: boolean;
      filledAt: number | null;
      hitTp1: boolean;
      hitTp2: boolean;
      hitTp3: boolean;
      hitSl: boolean;
      zoneBottom: number;
      zoneTop: number;
      entryPrice: number;
      slPrice: number;
      tp1Price: number;
      tp2Price: number;
      tp3Price: number;
      confirmTime: number;
      confirmLabel: string;
      lockedAt: number;
    } | null
  >;
  recentResolved: ResolvedSetupRecord[];
  lastResolvedAt: Record<RiskTier, number | null>;
}

interface PersistedState {
  version: 1;
  active: Record<RiskTier, TrackedSetup | null>;
  resolvedHistory: ResolvedSetupRecord[];
  lastResolvedAt: Record<RiskTier, number | null>;
  emittedEventKeys: string[];
}

export interface LifecycleManagerOptions {
  storageFile?: string;
  maxHistory?: number;
  maxEmittedKeys?: number;
}

const TIERS: readonly RiskTier[] = ['low', 'medium', 'high'];
const FUZZY_LEVEL_USD = 3.0;
const FUZZY_TIME_WINDOW_MS = 5 * 60_000;

export function levelBucket(price: number): number {
  return Math.round(price / FUZZY_LEVEL_USD) * FUZZY_LEVEL_USD;
}

export function makeSetupKey(setup: Pick<ThSetup, 'tier' | 'direction' | 'confirmTime' | 'level'>): string {
  return `${setup.tier}|${setup.direction}|${setup.confirmTime}|${levelBucket(setup.level.price)}`;
}

export function makeFuzzyKey(tier: RiskTier, direction: ThDirection, levelPrice: number): string {
  return `${tier}|${direction}|${levelBucket(levelPrice)}`;
}

function pipsBetween(a: number, b: number): number {
  return Math.round((Math.abs(a - b) / PIP) * 10) / 10;
}

function zonesOverlap(aTop: number, aBottom: number, bTop: number, bBottom: number, pad = 1.5): boolean {
  return aBottom <= bTop + pad && bBottom <= aTop + pad;
}

export class SetupLifecycleManager {
  private readonly storageFile?: string;
  private readonly maxHistory: number;
  private readonly maxEmittedKeys: number;

  private active: Record<RiskTier, TrackedSetup | null> = {
    low: null,
    medium: null,
    high: null,
  };
  private resolvedHistory: ResolvedSetupRecord[] = [];
  private lastResolvedAt: Record<RiskTier, number | null> = {
    low: null,
    medium: null,
    high: null,
  };
  private emittedEventKeys = new Set<string>();

  constructor(options: LifecycleManagerOptions = {}) {
    this.storageFile = options.storageFile;
    this.maxHistory = options.maxHistory ?? 120;
    this.maxEmittedKeys = options.maxEmittedKeys ?? 1000;
    this.load();
  }

  private load(): void {
    if (!this.storageFile) return;
    try {
      if (!fs.existsSync(this.storageFile)) return;
      const parsed = JSON.parse(fs.readFileSync(this.storageFile, 'utf8')) as Partial<PersistedState>;
      if (!parsed || typeof parsed !== 'object') return;
      if (parsed.active && typeof parsed.active === 'object') {
        for (const t of TIERS) {
          const item = parsed.active[t];
          if (item && typeof item === 'object' && item.setup && typeof item.setupKey === 'string') {
            this.active[t] = {
              ...item,
              notifiedEvents: Array.isArray(item.notifiedEvents) ? [...item.notifiedEvents] : [],
            };
          }
        }
      }
      if (Array.isArray(parsed.resolvedHistory)) {
        this.resolvedHistory = parsed.resolvedHistory.slice(-this.maxHistory);
      }
      if (parsed.lastResolvedAt && typeof parsed.lastResolvedAt === 'object') {
        for (const t of TIERS) {
          const v = parsed.lastResolvedAt[t];
          this.lastResolvedAt[t] = typeof v === 'number' && Number.isFinite(v) ? v : null;
        }
      }
      if (Array.isArray(parsed.emittedEventKeys)) {
        for (const k of parsed.emittedEventKeys) {
          if (typeof k === 'string') this.emittedEventKeys.add(k);
        }
      }
    } catch {
      // Start clean if persisted file is corrupted
    }
  }

  private save(): void {
    if (!this.storageFile) return;
    try {
      fs.mkdirSync(path.dirname(this.storageFile), { recursive: true, mode: 0o700 });
      const payload: PersistedState = {
        version: 1,
        active: this.active,
        resolvedHistory: this.resolvedHistory.slice(-this.maxHistory),
        lastResolvedAt: this.lastResolvedAt,
        emittedEventKeys: Array.from(this.emittedEventKeys).slice(-this.maxEmittedKeys),
      };
      fs.writeFileSync(this.storageFile, JSON.stringify(payload, null, 2), { mode: 0o600 });
    } catch {
      // Keep running in memory if disk write fails
    }
  }

  private recordEmitted(tracked: TrackedSetup, type: LifecycleEventType): string | null {
    const dedupKey = `${tracked.setupKey}::${type}`;
    if (this.emittedEventKeys.has(dedupKey) || tracked.notifiedEvents.includes(type)) {
      return null;
    }
    this.emittedEventKeys.add(dedupKey);
    while (this.emittedEventKeys.size > this.maxEmittedKeys) {
      const first = this.emittedEventKeys.values().next().value;
      if (!first) break;
      this.emittedEventKeys.delete(first);
    }
    tracked.notifiedEvents.push(type);
    return dedupKey;
  }

  private pushResolved(
    tracked: TrackedSetup,
    outcome: ResolvedSetupRecord['outcome'],
    triggerPrice: number,
    nowMs: number
  ): void {
    const rec: ResolvedSetupRecord = {
      id: tracked.setup.id,
      setupKey: tracked.setupKey,
      fuzzyKey: tracked.fuzzyKey,
      tier: tracked.tier,
      direction: tracked.direction,
      setupType: tracked.setup.setupType,
      levelPrice: tracked.levelPrice,
      zoneBottom: tracked.zoneBottom,
      zoneTop: tracked.zoneTop,
      entryPrice: tracked.entryPrice,
      slPrice: tracked.slPrice,
      tp1Price: tracked.tp1Price,
      tp2Price: tracked.tp2Price,
      tp3Price: tracked.tp3Price,
      confirmTime: tracked.confirmTime,
      confirmCloseTime: tracked.confirmCloseTime,
      confirmLabel: tracked.setup.confirmLabel,
      lockedAt: tracked.lockedAt,
      resolvedAt: nowMs,
      outcome,
      triggerPrice,
      entered: tracked.entered,
      hitTp1: tracked.hitTp1,
      hitTp2: tracked.hitTp2,
      hitTp3: tracked.hitTp3,
      hitSl: tracked.hitSl,
    };
    this.resolvedHistory.push(rec);
    if (this.resolvedHistory.length > this.maxHistory) {
      this.resolvedHistory = this.resolvedHistory.slice(-this.maxHistory);
    }
    this.lastResolvedAt[tracked.tier] = nowMs;
  }

  private syncVisualSetup(tracked: TrackedSetup, livePrice: number): ThSetup {
    const inZone = livePrice >= tracked.zoneBottom && livePrice <= tracked.zoneTop;
    const distancePips = inZone
      ? 0
      : tracked.direction === 'SELL'
        ? pipsBetween(livePrice, tracked.zoneBottom)
        : pipsBetween(livePrice, tracked.zoneTop);

    let status: ThSetup['status'] = 'ACTIVE';
    let statusLabel = 'LOCKED · tunggu pullback ke kawasan entry';

    if (tracked.hitTp2) {
      status = 'TP2';
      statusLabel = 'LOCKED · HIT TP2 ✓ (+100p) · tunggu TP3 / SL';
      tracked.lifecycleStatus = 'HIT_TP2';
    } else if (tracked.hitTp1) {
      status = 'TP1';
      statusLabel = 'LOCKED · HIT TP1 ✓ (+50p) · tunggu TP2/TP3 / SL';
      tracked.lifecycleStatus = 'HIT_TP1';
    } else if (inZone) {
      status = 'IN_ZONE';
      statusLabel = 'LOCKED · HARGA DALAM KAWASAN ENTRY';
      tracked.lifecycleStatus = 'LOCKED_RUNNING';
    } else if (tracked.entered) {
      status = 'ACTIVE';
      statusLabel = 'LOCKED · RUNNING (entry disentuh · tunggu TP/SL)';
      tracked.lifecycleStatus = 'LOCKED_RUNNING';
    } else {
      status = 'ACTIVE';
      statusLabel = 'LOCKED · tunggu pullback ke kawasan entry';
      tracked.lifecycleStatus = 'LOCKED_WAITING_ENTRY';
    }

    tracked.setup = {
      ...tracked.setup,
      status,
      statusLabel,
      inZone,
      distancePips,
      locked: true,
      lifecycleStatus: tracked.lifecycleStatus,
      entered: tracked.entered,
      filledAt: tracked.filledAt,
      hitTp1: tracked.hitTp1,
      hitTp2: tracked.hitTp2,
      hitTp3: tracked.hitTp3,
      hitSl: tracked.hitSl,
      lockedAt: tracked.lockedAt,
    };
    return { ...tracked.setup };
  }

  private checkCandidateRejection(candidate: ThSetup, tier: RiskTier): string | null {
    // Only lock fresh ACTIVE or IN_ZONE setups (not already at TP1/TP2/TP3/INVALID)
    if (candidate.status !== 'ACTIVE' && candidate.status !== 'IN_ZONE') {
      return 'Setup sudah berjalan (' + candidate.status + ') — menunggu confirmation baru.';
    }

    const setupKey = makeSetupKey(candidate);
    const lastRes = this.lastResolvedAt[tier];

    // Strict post-resolution gate: new setup must have confirmed AFTER previous setup resolved
    if (lastRes !== null && candidate.confirmCloseTime <= lastRes) {
      return 'Setup terdahulu sudah selesai (TP/SL) — menunggu candle confirmation baru.';
    }

    // Exact & fuzzy duplicate check against resolved history
    for (const r of this.resolvedHistory) {
      if (r.id === candidate.id || r.setupKey === setupKey) {
        return 'Setup ini sudah pernah selesai (' + r.outcome + ') — diabaikan.';
      }
      if (
        r.tier === tier &&
        r.direction === candidate.direction &&
        Math.abs(r.levelPrice - candidate.level.price) <= FUZZY_LEVEL_USD &&
        (candidate.confirmTime <= r.resolvedAt ||
          Math.abs(candidate.confirmTime - r.confirmTime) <= FUZZY_TIME_WINDOW_MS)
      ) {
        return 'Zon SNR ini sudah selesai (' + r.outcome + ') — menunggu setup baru.';
      }
    }

    // Cross-tier non-overlap guard against currently locked setups
    for (const otherTier of TIERS) {
      if (otherTier === tier) continue;
      const lockedOther = this.active[otherTier];
      if (!lockedOther) continue;
      if (
        lockedOther.direction === candidate.direction &&
        (Math.abs(lockedOther.levelPrice - candidate.level.price) <= FUZZY_LEVEL_USD ||
          zonesOverlap(lockedOther.zoneTop, lockedOther.zoneBottom, candidate.zoneTop, candidate.zoneBottom))
      ) {
        return `Setup bertindih dengan ${lockedOther.setup.tierLabel} yang sedang dikunci.`;
      }
    }

    return null;
  }

  /**
   * Reconcile a fresh stateless scan with the stateful per-tier lock.
   * Returns a scan overlaid with the locked setups plus any deduplicated lifecycle events to notify.
   */
  reconcile(
    scan: ThScanResult,
    tick: PriceTick,
    nowMs: number,
    options: { seedOnly?: boolean } = {}
  ): { scan: ThScanResult; events: LifecycleEvent[]; changed: boolean } {
    const events: LifecycleEvent[] = [];
    let changed = false;

    const livePrice = tick.price;
    const highRef = Math.max(livePrice, tick.ask ?? livePrice, tick.high ?? livePrice);
    const lowRef = Math.min(livePrice, tick.bid ?? livePrice, tick.low ?? livePrice);

    const outScan: ThScanResult = {
      ...scan,
      tiers: {
        low: { ...scan.tiers.low },
        medium: { ...scan.tiers.medium },
        high: { ...scan.tiers.high },
      },
    };

    for (const tier of TIERS) {
      const locked = this.active[tier];

      if (locked) {
        const dir = locked.direction;

        // 1. Entry touch detection
        if (!locked.entered) {
          const touched = dir === 'SELL' ? highRef >= locked.zoneBottom : lowRef <= locked.zoneTop;
          if (touched) {
            locked.entered = true;
            locked.filledAt = nowMs;
            locked.lifecycleStatus = 'LOCKED_RUNNING';
            changed = true;
          }
        }

        // 2. SL check (highest priority safety rule; resolves & unlocks tier)
        const slHit = dir === 'SELL' ? highRef >= locked.slPrice : lowRef <= locked.slPrice;
        if (slHit) {
          const reachedTp1 = locked.hitTp1;
          const reachedTp2 = locked.hitTp2;
          locked.hitSl = true;
          locked.hitSlAt = nowMs;
          locked.lifecycleStatus = 'HIT_SL';
          locked.setup = {
            ...locked.setup,
            status: 'INVALID',
            statusLabel: 'HIT SL 🛑 · Setup selesai',
            locked: false,
            lifecycleStatus: 'HIT_SL',
            hitSl: true,
          };

          const dedupKey = this.recordEmitted(locked, 'HIT_SL');
          if (dedupKey) {
            events.push({
              type: 'HIT_SL',
              tier,
              setupKey: locked.setupKey,
              dedupKey,
              setup: { ...locked.setup },
              tracked: { ...locked },
              triggerPrice: livePrice,
              at: nowMs,
              reachedTp1,
              reachedTp2,
            });
          }

          this.pushResolved(locked, 'HIT_SL', livePrice, nowMs);
          this.active[tier] = null;
          changed = true;

          outScan.tiers[tier] = {
            ...outScan.tiers[tier],
            setup: null,
            stage: 'HIT SL 🛑 · mencari setup baru',
            reason: 'Setup terdahulu kena SL — menunggu confirmation baru.',
          };
          continue;
        }

        // 3. Missed check: ran straight to TP1 without ever touching entry zone -> unlock cleanly, no false TP win
        const tp1Hit = dir === 'SELL' ? lowRef <= locked.tp1Price : highRef >= locked.tp1Price;
        if (!locked.entered && tp1Hit) {
          locked.lifecycleStatus = 'MISSED';
          this.pushResolved(locked, 'MISSED', livePrice, nowMs);
          this.active[tier] = null;
          changed = true;

          outScan.tiers[tier] = {
            ...outScan.tiers[tier],
            setup: null,
            stage: 'Setup terlepas · mencari setup baru',
            reason: 'Harga terus ke TP1 tanpa masuk zon entry — dibuka semula untuk setup baru.',
          };
          continue;
        }

        // 4. TP1 / TP2 / TP3 checks (only once entered)
        if (locked.entered) {
          if (!locked.hitTp1 && tp1Hit) {
            locked.hitTp1 = true;
            locked.hitTp1At = nowMs;
            locked.lifecycleStatus = 'HIT_TP1';
            changed = true;
            const synced = this.syncVisualSetup(locked, livePrice);
            const dedupKey = this.recordEmitted(locked, 'HIT_TP1');
            if (dedupKey) {
              events.push({
                type: 'HIT_TP1',
                tier,
                setupKey: locked.setupKey,
                dedupKey,
                setup: synced,
                tracked: { ...locked },
                triggerPrice: livePrice,
                at: nowMs,
                reachedTp1: true,
                reachedTp2: locked.hitTp2,
              });
            }
          }

          const tp2Hit = dir === 'SELL' ? lowRef <= locked.tp2Price : highRef >= locked.tp2Price;
          if (!locked.hitTp2 && tp2Hit) {
            locked.hitTp2 = true;
            locked.hitTp2At = nowMs;
            locked.lifecycleStatus = 'HIT_TP2';
            changed = true;
            const synced = this.syncVisualSetup(locked, livePrice);
            const dedupKey = this.recordEmitted(locked, 'HIT_TP2');
            if (dedupKey) {
              events.push({
                type: 'HIT_TP2',
                tier,
                setupKey: locked.setupKey,
                dedupKey,
                setup: synced,
                tracked: { ...locked },
                triggerPrice: livePrice,
                at: nowMs,
                reachedTp1: locked.hitTp1,
                reachedTp2: true,
              });
            }
          }

          const tp3Hit = dir === 'SELL' ? lowRef <= locked.tp3Price : highRef >= locked.tp3Price;
          if (!locked.hitTp3 && tp3Hit) {
            locked.hitTp3 = true;
            locked.hitTp3At = nowMs;
            locked.lifecycleStatus = 'HIT_TP3';
            locked.setup = {
              ...locked.setup,
              status: 'TP3',
              statusLabel: 'HIT TP3 🏆 (+150p) · Setup selesai',
              locked: false,
              lifecycleStatus: 'HIT_TP3',
              hitTp1: locked.hitTp1,
              hitTp2: locked.hitTp2,
              hitTp3: true,
            };

            const dedupKey = this.recordEmitted(locked, 'HIT_TP3');
            if (dedupKey) {
              events.push({
                type: 'HIT_TP3',
                tier,
                setupKey: locked.setupKey,
                dedupKey,
                setup: { ...locked.setup },
                tracked: { ...locked },
                triggerPrice: livePrice,
                at: nowMs,
                reachedTp1: locked.hitTp1,
                reachedTp2: locked.hitTp2,
              });
            }

            this.pushResolved(locked, 'HIT_TP3', livePrice, nowMs);
            this.active[tier] = null;
            changed = true;

            outScan.tiers[tier] = {
              ...outScan.tiers[tier],
              setup: null,
              stage: 'HIT TP3 🏆 · mencari setup baru',
              reason: 'Setup terdahulu selesai TP3 (+150 pips) — menunggu confirmation baru.',
            };
            continue;
          }
        }

        // Still locked: overlay the frozen tracked setup onto the scan result
        const visualSetup = this.syncVisualSetup(locked, livePrice);
        outScan.tiers[tier] = {
          ...outScan.tiers[tier],
          setup: visualSetup,
          stage: locked.hitTp2
            ? 'LOCKED · HIT TP2 ✓ (tunggu TP3 / SL)'
            : locked.hitTp1
              ? 'LOCKED · HIT TP1 ✓ (tunggu TP2/TP3 / SL)'
              : locked.entered
                ? 'LOCKED · RUNNING (tunggu TP / SL)'
                : 'LOCKED · tunggu pullback entry',
          reason: '',
        };
        continue;
      }

      // Tier is UNLOCKED: check whether the stateless scan found a genuinely new candidate
      const candidate = scan.tiers[tier].setup;
      if (!candidate) continue;

      const rejectReason = this.checkCandidateRejection(candidate, tier);
      if (rejectReason) {
        outScan.tiers[tier] = {
          ...outScan.tiers[tier],
          setup: null,
          stage: 'Menunggu confirmation baru',
          reason: rejectReason,
        };
        continue;
      }

      // Lock this new setup
      const setupKey = makeSetupKey(candidate);
      const fuzzyKey = makeFuzzyKey(tier, candidate.direction, candidate.level.price);
      const alreadyTouched =
        candidate.inZone ||
        candidate.statusLabel.includes('entry sudah disentuh') ||
        (candidate.direction === 'SELL' ? highRef >= candidate.zoneBottom : lowRef <= candidate.zoneTop);

      const tracked: TrackedSetup = {
        setup: { ...candidate },
        setupKey,
        fuzzyKey,
        tier,
        direction: candidate.direction,
        levelPrice: candidate.level.price,
        zoneTop: candidate.zoneTop,
        zoneBottom: candidate.zoneBottom,
        entryPrice: candidate.entryPrice,
        slPrice: candidate.slPrice,
        tp1Price: candidate.tp1Price,
        tp2Price: candidate.tp2Price,
        tp3Price: candidate.tp3Price,
        confirmTime: candidate.confirmTime,
        confirmCloseTime: candidate.confirmCloseTime,
        lockedAt: nowMs,
        entered: alreadyTouched,
        filledAt: alreadyTouched ? nowMs : null,
        hitTp1: false,
        hitTp1At: null,
        hitTp2: false,
        hitTp2At: null,
        hitTp3: false,
        hitTp3At: null,
        hitSl: false,
        hitSlAt: null,
        lifecycleStatus: alreadyTouched ? 'LOCKED_RUNNING' : 'LOCKED_WAITING_ENTRY',
        notifiedEvents: [],
      };

      this.active[tier] = tracked;
      changed = true;

      const visualSetup = this.syncVisualSetup(tracked, livePrice);

      if (options.seedOnly) {
        // Seed on first live boot without spamming a stale NEW_SETUP alert,
        // while still keeping the setup locked for future HIT_TP / HIT_SL alerts.
        this.recordEmitted(tracked, 'NEW_SETUP');
      } else {
        const dedupKey = this.recordEmitted(tracked, 'NEW_SETUP');
        if (dedupKey) {
          events.push({
            type: 'NEW_SETUP',
            tier,
            setupKey: tracked.setupKey,
            dedupKey,
            setup: visualSetup,
            tracked: { ...tracked },
            triggerPrice: livePrice,
            at: nowMs,
            reachedTp1: false,
            reachedTp2: false,
          });
        }
      }

      outScan.tiers[tier] = {
        ...outScan.tiers[tier],
        setup: visualSetup,
        stage: tracked.entered ? 'LOCKED · RUNNING (tunggu TP / SL)' : 'LOCKED · tunggu pullback entry',
        reason: '',
      };
    }

    if (changed) {
      this.save();
    }

    return { scan: outScan, events, changed };
  }

  /** Overlay current locked setups onto an arbitrary scan without mutating state (for read-only endpoints). */
  overlayScan(scan: ThScanResult, livePrice: number): ThScanResult {
    const outScan: ThScanResult = {
      ...scan,
      tiers: {
        low: { ...scan.tiers.low },
        medium: { ...scan.tiers.medium },
        high: { ...scan.tiers.high },
      },
    };
    for (const tier of TIERS) {
      const locked = this.active[tier];
      if (locked) {
        const visualSetup = this.syncVisualSetup(locked, livePrice);
        outScan.tiers[tier] = {
          ...outScan.tiers[tier],
          setup: visualSetup,
          stage: locked.hitTp2
            ? 'LOCKED · HIT TP2 ✓ (tunggu TP3 / SL)'
            : locked.hitTp1
              ? 'LOCKED · HIT TP1 ✓ (tunggu TP2/TP3 / SL)'
              : locked.entered
                ? 'LOCKED · RUNNING (tunggu TP / SL)'
                : 'LOCKED · tunggu pullback entry',
          reason: '',
        };
      } else {
        const cand = scan.tiers[tier].setup;
        if (cand) {
          const reject = this.checkCandidateRejection(cand, tier);
          if (reject) {
            outScan.tiers[tier] = {
              ...outScan.tiers[tier],
              setup: null,
              stage: 'Menunggu confirmation baru',
              reason: reject,
            };
          }
        }
      }
    }
    return outScan;
  }

  getActive(tier: RiskTier): TrackedSetup | null {
    return this.active[tier];
  }

  getSnapshot(recentLimit = 10): LifecycleSnapshot {
    const locked = {} as LifecycleSnapshot['locked'];
    for (const t of TIERS) {
      const item = this.active[t];
      locked[t] = item
        ? {
            locked: true,
            setupKey: item.setupKey,
            id: item.setup.id,
            direction: item.direction,
            setupType: item.setup.setupType,
            lifecycleStatus: item.lifecycleStatus,
            entered: item.entered,
            filledAt: item.filledAt,
            hitTp1: item.hitTp1,
            hitTp2: item.hitTp2,
            hitTp3: item.hitTp3,
            hitSl: item.hitSl,
            zoneBottom: item.zoneBottom,
            zoneTop: item.zoneTop,
            entryPrice: item.entryPrice,
            slPrice: item.slPrice,
            tp1Price: item.tp1Price,
            tp2Price: item.tp2Price,
            tp3Price: item.tp3Price,
            confirmTime: item.confirmTime,
            confirmLabel: item.setup.confirmLabel,
            lockedAt: item.lockedAt,
          }
        : null;
    }
    return {
      locked,
      recentResolved: this.resolvedHistory.slice(-recentLimit).reverse(),
      lastResolvedAt: { ...this.lastResolvedAt },
    };
  }
}
