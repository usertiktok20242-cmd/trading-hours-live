// server.ts
import "dotenv/config";
import express from "express";
import fs2 from "node:fs";
import path2 from "node:path";
import { fileURLToPath } from "node:url";
import * as webpush from "web-push";

// src/lib/tradingHoursEngine.ts
var PIP = 0.1;
var MYT_OFFSET_MS = 8 * 60 * 60 * 1e3;
var TF_MS = {
  M1: 6e4,
  M5: 5 * 6e4,
  M15: 15 * 6e4,
  M30: 30 * 6e4,
  H1: 60 * 6e4,
  H4: 4 * 60 * 6e4,
  D1: 24 * 60 * 6e4
};
function mytParts(ms) {
  const d = new Date(ms + MYT_OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    weekday: d.getUTCDay()
  };
}
var pad = (n) => String(n).padStart(2, "0");
function formatMyt(ms, withSeconds = false) {
  const p = mytParts(ms);
  return pad(p.hour) + ":" + pad(p.minute) + (withSeconds ? ":" + pad(p.second) : "");
}
function mytToUtc(year, month, day, hour = 0, minute = 0) {
  return Date.UTC(year, month - 1, day, hour, minute) - MYT_OFFSET_MS;
}
var TH_WINDOWS = [
  { minute: 0, label: "XX:00", strength: "Paling kuat (full hour)", practicalRange: "XX:55\u2013XX:05" },
  { minute: 15, label: "XX:15", strength: "Baik (quarter hour)", practicalRange: "XX:10\u2013XX:20" },
  { minute: 30, label: "XX:30", strength: "Baik (half hour)", practicalRange: "XX:25\u2013XX:35" },
  { minute: 45, label: "XX:45", strength: "Baik (three-quarter)", practicalRange: "XX:40\u2013XX:50" }
];
var TH_TOLERANCE_MIN = 5;
var ENTRY_AREA_USD = 3;
function windowInfo(centreAt) {
  const p = mytParts(centreAt);
  const minute = Math.round(p.minute / 15) * 15 % 60;
  const def = TH_WINDOWS.find((w) => w.minute === minute) ?? TH_WINDOWS[0];
  return {
    minute,
    label: def.label,
    centreAt,
    startAt: centreAt - TH_TOLERANCE_MIN * 6e4,
    endAt: centreAt + TH_TOLERANCE_MIN * 6e4 + 59999,
    centreLabel: formatMyt(centreAt),
    strength: def.strength
  };
}
function nearestQuarter(ms) {
  const q = 15 * 6e4;
  return Math.round(ms / q) * q;
}
function getThWindowForTime(ms) {
  const centre = nearestQuarter(ms);
  const info = windowInfo(centre);
  return ms >= info.startAt && ms <= info.endAt ? info : null;
}
function getThWindowStatus(nowMs) {
  const q = 15 * 6e4;
  const centre = nearestQuarter(nowMs);
  const info = windowInfo(centre);
  const active = nowMs >= info.startAt && nowMs <= info.endAt;
  if (active) {
    const next2 = windowInfo(centre + q);
    return {
      active: true,
      statusLabel: "ACTIVE TH WINDOW",
      current: info,
      next: next2,
      endsInMs: info.endAt - nowMs + 1,
      startsInMs: 0,
      countdownMs: info.endAt - nowMs + 1,
      nowMyt: formatMyt(nowMs, true)
    };
  }
  let nextCentre = centre;
  if (windowInfo(nextCentre).startAt <= nowMs) nextCentre += q;
  while (windowInfo(nextCentre).startAt <= nowMs) nextCentre += q;
  const next = windowInfo(nextCentre);
  return {
    active: false,
    statusLabel: "NEXT TH WINDOW",
    current: null,
    next,
    endsInMs: null,
    startsInMs: next.startAt - nowMs,
    countdownMs: next.startAt - nowMs,
    nowMyt: formatMyt(nowMs, true)
  };
}
function tzOffsetMinutes(timeZone, ms) {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
  const parts = dtf.formatToParts(new Date(ms));
  const get = (t) => Number(parts.find((p) => p.type === t)?.value ?? "0");
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return Math.round((asUtc - ms) / 6e4);
}
function isUkDst(ms) {
  return tzOffsetMinutes("Europe/London", ms) === 60;
}
function isUsDst(ms) {
  return tzOffsetMinutes("America/New_York", ms) === -240;
}
function getSessionStatus(nowMs) {
  const p = mytParts(nowMs);
  const ukDst = isUkDst(nowMs);
  const usDst = isUsDst(nowMs);
  const mk = (key, label, hour, minute, focus) => {
    const at = mytToUtc(p.year, p.month, p.day, hour, minute);
    return { key, label, at, timeLabel: pad(hour) + ":" + pad(minute), focus };
  };
  const today = [
    mk("ASIA", "Asia (sesi pagi)", 7, 0, "Sesi pagi 7\u20139 pagi \u2014 cari setup & laksana plan harian (plan 7:45 pagi)"),
    mk("LONDON", "London buka", ukDst ? 15 : 16, 0, "Volatiliti meningkat \u2014 window TH utama"),
    mk("US_DATA", "Data US", usDst ? 20 : 21, 30, "NFP, CPI, FOMC \u2014 tiada entry baru \xB130 min berita high-impact"),
    mk("NY", "New York buka", usDst ? 21 : 22, 30, "Volatiliti tinggi \u2014 setup high probability")
  ];
  const mins = p.hour * 60 + p.minute;
  const londonOpen = (ukDst ? 15 : 16) * 60;
  const nyOpen = (usDst ? 21 : 22) * 60 + 30;
  let currentSession;
  if (mins >= 7 * 60 && mins < londonOpen) currentSession = "Asia";
  else if (mins >= londonOpen && mins < nyOpen) currentSession = "London";
  else if (mins >= nyOpen || mins < 5 * 60) currentSession = "US / New York";
  else currentSession = "Pra-Asia (pasaran baru buka)";
  let nextEvent = today.find((e) => e.at > nowMs) ?? null;
  if (!nextEvent) {
    const tomorrow = mytToUtc(p.year, p.month, p.day, 7, 0) + 24 * 60 * 6e4;
    nextEvent = { ...today[0], at: tomorrow };
  }
  return {
    ukDst,
    usDst,
    seasonLabel: ukDst || usDst ? "Musim panas / DST (London/US)" : "Musim sejuk (London/US)",
    currentSession,
    today,
    nextEvent
  };
}
function closedCandles(candles, tf, nowMs) {
  if (!candles || candles.length === 0) return [];
  const dur = TF_MS[tf];
  return candles.filter((c, i) => c.time + dur <= nowMs && (c.complete || i < candles.length - 1));
}
function findSwings(candles, left = 2, right = 2) {
  const out = [];
  for (let i = left; i < candles.length - right; i++) {
    const c = candles[i];
    let isHigh = true;
    let isLow = true;
    for (let k = i - left; k <= i + right; k++) {
      if (k === i) continue;
      if (candles[k].high >= c.high) isHigh = false;
      if (candles[k].low <= c.low) isLow = false;
    }
    if (isHigh) out.push({ index: i, time: c.time, price: c.high, bodyPrice: Math.max(c.open, c.close), type: "H" });
    if (isLow) out.push({ index: i, time: c.time, price: c.low, bodyPrice: Math.min(c.open, c.close), type: "L" });
  }
  return out.sort((a, b) => a.index - b.index);
}
function analyseStructure(candles, tf, left = 2, right = 2) {
  const swings = findSwings(candles, left, right);
  const highs = swings.filter((s) => s.type === "H");
  const lows = swings.filter((s) => s.type === "L");
  const lastHigh = highs[highs.length - 1] ?? null;
  const prevHigh = highs[highs.length - 2] ?? null;
  const lastLow = lows[lows.length - 1] ?? null;
  const prevLow = lows[lows.length - 2] ?? null;
  let bias = "SIDEWAYS";
  if (lastHigh && prevHigh && lastLow && prevLow) {
    const hh = lastHigh.price > prevHigh.price;
    const hl = lastLow.price > prevLow.price;
    const lh = lastHigh.price < prevHigh.price;
    const ll = lastLow.price < prevLow.price;
    if (hh && hl) bias = "BULLISH";
    else if (lh && ll) bias = "BEARISH";
  }
  let lastEvent = null;
  let bosDir = null;
  for (let i = candles.length - 1; i >= 0; i--) {
    const priorHighs = highs.filter((s) => s.index < i - right);
    const priorLows = lows.filter((s) => s.index < i - right);
    const ph = priorHighs[priorHighs.length - 1];
    const pl = priorLows[priorLows.length - 1];
    if (ph && candles[i].close > ph.price) {
      bosDir = "BULLISH";
      lastEvent = "BOS BUY " + tf + " " + formatMyt(candles[i].time) + " close > " + ph.price.toFixed(2);
      break;
    }
    if (pl && candles[i].close < pl.price) {
      bosDir = "BEARISH";
      lastEvent = "BOS SELL " + tf + " " + formatMyt(candles[i].time) + " close < " + pl.price.toFixed(2);
      break;
    }
  }
  if (bias === "SIDEWAYS" && bosDir) bias = bosDir;
  const seq = lastHigh && prevHigh && lastLow && prevLow ? (lastHigh.price > prevHigh.price ? "HH" : "LH") + "/" + (lastLow.price > prevLow.price ? "HL" : "LL") : "swing kurang";
  const label = (bias === "BULLISH" ? "Bullish" : bias === "BEARISH" ? "Bearish" : "Sideways") + " (" + seq + ")";
  return { bias, label, lastHigh, prevHigh, lastLow, prevLow, lastEvent };
}
var CLUSTER_TOL = 1;
function clusterSwings(swings, tf) {
  const levels = [];
  const sorted = [...swings].sort((a, b) => a.price - b.price);
  for (const s of sorted) {
    const price = s.bodyPrice;
    const existing = levels.find((l) => Math.abs(l.price - price) <= CLUSTER_TOL);
    if (existing) {
      existing.touches += 1;
      existing.price = Math.round((existing.price * (existing.touches - 1) + price) / existing.touches * 100) / 100;
      existing.lastTouchTime = Math.max(existing.lastTouchTime, s.time);
      existing.createdTime = Math.min(existing.createdTime, s.time);
    } else {
      levels.push({
        id: tf + "-" + s.type + "-" + s.time,
        price: Math.round(price * 100) / 100,
        sourceTf: tf,
        origin: "Swing " + (s.type === "H" ? "High" : "Low") + " " + tf,
        role: s.type === "H" ? "R" : "S",
        touches: 1,
        lastTouchTime: s.time,
        createdTime: s.time
      });
    }
  }
  return levels;
}
function assignRoles(levels, candles, tf, price) {
  return levels.map((lvl) => {
    let brokeUp = false;
    let brokeDown = false;
    for (const c of candles) {
      if (c.time <= lvl.createdTime) continue;
      if (c.close > lvl.price + 0.05) brokeUp = true;
      if (c.close < lvl.price - 0.05) brokeDown = true;
    }
    let role;
    if (lvl.price <= price) {
      role = brokeDown && brokeUp ? "RBS" : brokeDown ? "S" : "S";
      if (lvl.role === "R" && brokeUp === false && brokeDown) role = "SBR";
      if (lvl.role === "R" && !brokeDown) role = "S";
    } else {
      role = "R";
      if (lvl.role === "S" && brokeDown) role = "SBR";
      if (lvl.role === "R" && brokeUp) role = "R";
    }
    return { ...lvl, role, id: lvl.id + "-" + tf };
  });
}
function computeSessionLevels(data, nowMs) {
  const p = mytParts(nowMs);
  const dayStart = mytToUtc(p.year, p.month, p.day, 0, 0);
  const asiaStart = mytToUtc(p.year, p.month, p.day, 7, 0);
  const asiaEnd = mytToUtc(p.year, p.month, p.day, 15, 0);
  const m15 = data.M15 ?? [];
  let asiaHigh = null;
  let asiaLow = null;
  let dayHigh = null;
  let dayLow = null;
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
  let dayOpen = curDay ? curDay.open : null;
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
    h1Open: h1.length ? h1[h1.length - 1].open : null
  };
}
var TIER_CONFIG = {
  low: {
    tier: "low",
    label: "Low Risk",
    subtitle: "Arah H4 + SNR H4/H1 \xB7 confirmation body close M15 pada window TH",
    levelTfs: ["H4", "H1", "SESSION"],
    confirmTf: "M15",
    timingTf: "M5",
    requireH4Alignment: true,
    lookbackMs: 4 * 60 * 6e4
  },
  medium: {
    tier: "medium",
    label: "Medium Risk",
    subtitle: "SNR M15 \xB7 confirmation body close M5 pada window TH",
    levelTfs: ["M15"],
    confirmTf: "M5",
    timingTf: "M5",
    requireH4Alignment: false,
    lookbackMs: 2 * 60 * 6e4
  },
  high: {
    tier: "high",
    label: "High Risk",
    subtitle: "SNR M5 \xB7 sniper M1 (body close M1) \xB7 imbasan setiap minit",
    levelTfs: ["M5"],
    confirmTf: "M1",
    timingTf: "M1",
    requireH4Alignment: false,
    lookbackMs: 60 * 6e4
  }
};
var OVERLAP_USD = 3;
function resolveTrend(h4, h1) {
  let bias = "SIDEWAYS";
  let source = "Tiada trend jelas (H4 & H1 sideways)";
  if (h4.bias !== "SIDEWAYS") {
    bias = h4.bias;
    source = "Struktur H4 " + h4.label;
  } else if (h1.bias !== "SIDEWAYS") {
    bias = h1.bias;
    source = "Struktur H1 " + h1.label + " (H4 sideways)";
  } else if (h1.lastEvent) {
    bias = h1.lastEvent.startsWith("BOS BUY") ? "BULLISH" : "BEARISH";
    source = "BO H1 terkini: " + h1.lastEvent;
  }
  const direction = bias === "BULLISH" ? "BUY" : bias === "BEARISH" ? "SELL" : null;
  const label = (bias === "BULLISH" ? "Trend BUY" : bias === "BEARISH" ? "Trend SELL" : "Sideways") + " \xB7 " + source;
  return { bias, direction, source, label };
}
function computeHourlyPath(data, nowMs) {
  const h1 = data.H1 ?? [];
  const cur = h1[h1.length - 1];
  const hourStart = cur ? cur.time : Math.floor(nowMs / TF_MS.H1) * TF_MS.H1;
  let sourceTf = null;
  let bars = (data.M1 ?? []).filter((c) => c.time >= hourStart && c.time < hourStart + TF_MS.H1);
  if (bars.length > 0) sourceTf = "M1";
  else {
    bars = (data.M5 ?? []).filter((c) => c.time >= hourStart && c.time < hourStart + TF_MS.H1);
    if (bars.length > 0) sourceTf = "M5";
  }
  const open = cur ? cur.open : bars[0]?.open ?? null;
  let high = cur ? cur.high : null;
  let low = cur ? cur.low : null;
  let highTime = null;
  let lowTime = null;
  for (const b of bars) {
    if (high === null || b.high > high) high = b.high;
    if (low === null || b.low < low) low = b.low;
  }
  if (high !== null) {
    const hb = bars.find((b) => b.high >= high - 1e-9);
    highTime = hb ? hb.time : null;
  }
  if (low !== null) {
    const lb = bars.find((b) => b.low <= low + 1e-9);
    lowTime = lb ? lb.time : null;
  }
  let path3 = "UNDETERMINED";
  if (highTime !== null && lowTime !== null && highTime !== lowTime) path3 = highTime < lowTime ? "OHLC" : "OLHC";
  const close = cur ? cur.close : bars.length ? bars[bars.length - 1].close : null;
  return {
    hourLabel: formatMyt(hourStart),
    path: path3,
    pathLabel: path3 === "OHLC" ? "OHLC \xB7 Open \u2192 High \u2192 Low \u2192 Close (high dahulu)" : path3 === "OLHC" ? "OLHC \xB7 Open \u2192 Low \u2192 High \u2192 Close (low dahulu)" : "Belum jelas (high & low dalam candle sama)",
    open,
    high,
    low,
    close,
    highTime,
    lowTime,
    sourceTf,
    bullish: open !== null && close !== null ? close >= open : null
  };
}
function overlaps(a, b) {
  if (Math.abs(a.level.price - b.level.price) <= OVERLAP_USD) return true;
  const gap = Math.max(a.zoneBottom, b.zoneBottom) - Math.min(a.zoneTop, b.zoneTop);
  if (gap < OVERLAP_USD) return true;
  const aLo = Math.min(a.zoneBottom, a.slPrice, a.tp3Price);
  const aHi = Math.max(a.zoneTop, a.slPrice, a.tp3Price);
  const bLo = Math.min(b.zoneBottom, b.slPrice, b.tp3Price);
  const bHi = Math.max(b.zoneTop, b.slPrice, b.tp3Price);
  return aLo <= bHi && bLo <= aHi;
}
var round2 = (n) => Math.round(n * 100) / 100;
var pips = (a, b) => Math.round(Math.abs(a - b) / PIP);
function buildLevels(data, nowMs, price, session) {
  const out = [];
  const tfParams = [
    ["H4", 90],
    ["H1", 160],
    ["M15", 160],
    ["M5", 200]
  ];
  for (const [tf, n] of tfParams) {
    const closed = closedCandles(data[tf], tf, nowMs).slice(-n);
    if (closed.length < 10) continue;
    const swings = findSwings(closed, tf === "H4" ? 2 : 2, 2);
    const clustered = clusterSwings(swings, tf);
    out.push(...assignRoles(clustered, closed, tf, price));
  }
  const sess = [
    ["Asia High", session.asiaHigh],
    ["Asia Low", session.asiaLow],
    ["Prev Day High", session.prevDayHigh],
    ["Prev Day Low", session.prevDayLow]
  ];
  for (const [name, v] of sess) {
    if (v === null) continue;
    out.push({
      id: "SESSION-" + name.replace(/\s/g, ""),
      price: round2(v),
      sourceTf: "SESSION",
      origin: name,
      role: v <= price ? "S" : "R",
      touches: 1,
      lastTouchTime: nowMs,
      createdTime: 0
    });
  }
  return out;
}
var TOUCH_TOL = 0.3;
function detectConfirmations(closed, levels, fromMs) {
  const out = [];
  for (let i = 1; i < closed.length; i++) {
    const c = closed[i];
    if (c.time < fromMs) continue;
    const prev = closed[i - 1];
    for (const lvl of levels) {
      const L = lvl.price;
      if (c.high >= L - TOUCH_TOL && c.close < L && c.close < c.open && Math.max(c.open, prev.close) <= L + 1.5) {
        out.push({ direction: "SELL", level: lvl, candle: c, index: i, type: "Rejection " + (lvl.role === "SBR" ? "SBR" : "Resistance"), wick: c.high });
        continue;
      }
      if (c.low <= L + TOUCH_TOL && c.close > L && c.close > c.open && Math.min(c.open, prev.close) >= L - 1.5) {
        out.push({ direction: "BUY", level: lvl, candle: c, index: i, type: "Rejection " + (lvl.role === "RBS" ? "RBS" : "Support"), wick: c.low });
      }
    }
  }
  return out;
}
function h1StartOf(ms) {
  return Math.floor(ms / TF_MS.H1) * TF_MS.H1;
}
function scanTradingHours(data, nowMs, livePrice) {
  const m1 = data.M1 ?? [];
  const price = typeof livePrice === "number" && Number.isFinite(livePrice) && livePrice > 0 ? livePrice : m1[m1.length - 1]?.close ?? (data.M15 ?? [])[(data.M15 ?? []).length - 1]?.close ?? 0;
  const h4Closed = closedCandles(data.H4, "H4", nowMs);
  const h1Closed = closedCandles(data.H1, "H1", nowMs);
  const h4 = analyseStructure(h4Closed, "H4");
  const h1 = analyseStructure(h1Closed, "H1");
  const m15Closed = closedCandles(data.M15, "M15", nowMs);
  const m5Closed = closedCandles(data.M5, "M5", nowMs);
  const m15 = analyseStructure(m15Closed, "M15");
  const m5 = analyseStructure(m5Closed, "M5");
  const window = getThWindowStatus(nowMs);
  const session = getSessionStatus(nowMs);
  const sessionLevels = computeSessionLevels(data, nowMs);
  const levels = buildLevels(data, nowMs, price, sessionLevels);
  const latestClosed = {};
  for (const tf of ["M1", "M5", "M15", "H1", "H4"]) {
    const cl = closedCandles(data[tf], tf, nowMs);
    const last = cl[cl.length - 1];
    latestClosed[tf] = last ? { time: last.time, close: last.close } : null;
  }
  const trend = resolveTrend(h4, h1);
  const hourlyPath = computeHourlyPath(data, nowMs);
  const h1All = data.H1 ?? [];
  const tiers = {};
  const claimed = [];
  for (const tier of ["low", "medium", "high"]) {
    const res = scanTier(TIER_CONFIG[tier], data, levels, h4, nowMs, price, window, trend, h1All, h1Closed);
    const distinct = res.valid.find((s) => !claimed.some((c) => overlaps(c, s)));
    if (distinct) {
      claimed.push(distinct);
      res.result.setup = distinct;
      res.result.stage = distinct.statusLabel;
      res.result.reason = distinct.setupType + " @ " + distinct.level.origin + " " + distinct.level.price.toFixed(2);
      res.result.steps[2] = { ...res.result.steps[2], done: true, time: distinct.confirmTime };
      res.result.steps[3] = { ...res.result.steps[3], done: true, time: distinct.confirmCloseTime };
    } else if (res.valid.length > 0) {
      const clash = claimed.find((c) => overlaps(c, res.valid[0]));
      res.result.setup = null;
      res.result.reason = "Setup " + res.valid[0].direction + " @ " + res.valid[0].level.price.toFixed(2) + " bertindih dengan setup " + (clash ? clash.tierLabel + " @ " + clash.level.price.toFixed(2) : "tahap lebih tinggi") + " (dalam $3.00) \u2014 tunggu setup berasingan.";
    }
    tiers[tier] = res.result;
  }
  return { scannedAt: nowMs, price, h4, h1, m15, m5, window, session, sessionLevels, levels, tiers, latestClosed, trend, hourlyPath };
}
function scanTier(cfg, data, allLevels, h4, nowMs, price, window, trend, h1All, h1Closed) {
  const confirmTf = cfg.confirmTf;
  const closed = closedCandles(data[confirmTf], confirmTf, nowMs);
  const tierLevels = allLevels.filter((l) => cfg.levelTfs.includes(l.sourceTf));
  const nearestLevel = tierLevels.length > 0 ? tierLevels.reduce((a, b) => Math.abs(b.price - price) < Math.abs(a.price - price) ? b : a) : null;
  const steps = [
    { label: "Arah struktur H4: " + h4.label, done: h4.bias !== "SIDEWAYS" },
    { label: "Tanda SNR " + cfg.levelTfs.join("/"), done: tierLevels.length > 0 },
    { label: "Harga uji level + body close " + confirmTf + " (rejection / 2nd movement)", done: false },
    { label: "Timing window TH \xB15 min atau FC sah", done: window.active }
  ];
  const base = { tier: cfg.tier, tierLabel: cfg.label, subtitle: cfg.subtitle, steps, nearestLevel };
  const valid = [];
  if (closed.length < 5 || tierLevels.length === 0) {
    return { result: { ...base, setup: null, stage: "Menunggu data", reason: "Data candle / level SNR belum mencukupi." }, valid };
  }
  const candidates = detectConfirmations(closed, tierLevels, nowMs - cfg.lookbackMs);
  candidates.sort((a, b) => b.index - a.index || Math.abs(a.level.price - price) - Math.abs(b.level.price - price));
  const m15Closed = closedCandles(data.M15, "M15", nowMs);
  let lastRejectReason = "";
  for (const cand of candidates) {
    const c = cand.candle;
    const closeTime = c.time + TF_MS[confirmTf];
    const dir = cand.direction;
    const aligned = trend.direction !== null && dir === trend.direction;
    if (!aligned) {
      lastRejectReason = trend.direction === null ? "Tiada trend HTF jelas \u2014 setup " + dir + " " + formatMyt(c.time) + " tidak diambil (setup ikut trend sahaja)." : "Confirmation " + dir + " " + formatMyt(c.time) + " lawan trend (" + trend.label + ") \u2014 ditolak.";
      continue;
    }
    const thWin = getThWindowForTime(closeTime) ?? getThWindowForTime(c.time);
    let timing = thWin ? "TH_WINDOW" : null;
    let secondMovement = false;
    const h1Start = h1StartOf(c.time);
    const earlierSame = candidates.filter(
      (o) => o !== cand && o.direction === dir && o.index < cand.index && h1StartOf(o.candle.time) === h1Start
    );
    secondMovement = earlierSame.length > 0;
    if (!timing && secondMovement) timing = "FC_SAME_H1";
    if (!timing) {
      lastRejectReason = "Confirmation " + confirmTf + " " + formatMyt(closeTime) + " di luar window TH dan bukan FC sah.";
      continue;
    }
    const earlier = candidates.filter((o) => o !== cand && o.direction === dir && o.index < cand.index);
    const setupType = secondMovement || earlier.length > 0 ? "2nd Movement \xB7 " + cand.type : cand.type;
    let wick = cand.wick;
    for (let k = cand.index; k >= 0 && k > cand.index - 3; k--) {
      if (h1StartOf(closed[k].time) !== h1Start) break;
      wick = dir === "SELL" ? Math.max(wick, closed[k].high) : Math.min(wick, closed[k].low);
    }
    const L = cand.level.price;
    const zoneBottom = dir === "BUY" ? round2(L - ENTRY_AREA_USD) : round2(L);
    const zoneTop = dir === "BUY" ? round2(L) : round2(L + ENTRY_AREA_USD);
    const entryPrice = dir === "BUY" ? zoneTop : zoneBottom;
    const slPrice = dir === "BUY" ? round2(Math.min(wick, zoneBottom) - 2) : round2(Math.max(wick, zoneTop) + 2);
    const tp1Price = dir === "BUY" ? round2(entryPrice + 5) : round2(entryPrice - 5);
    const tp2Price = dir === "BUY" ? round2(entryPrice + 10) : round2(entryPrice - 10);
    const tp3Price = dir === "BUY" ? round2(entryPrice + 15) : round2(entryPrice - 15);
    let invalid = false;
    for (const m of m15Closed) {
      if (m.time + TF_MS.M15 <= closeTime) continue;
      if (dir === "SELL" && m.close > L) invalid = true;
      if (dir === "BUY" && m.close < L) invalid = true;
    }
    if (dir === "SELL" && price >= slPrice) invalid = true;
    if (dir === "BUY" && price <= slPrice) invalid = true;
    if (invalid) {
      lastRejectReason = "Setup " + dir + " " + formatMyt(c.time) + " gagal: body close M15 di seberang level / SL.";
      continue;
    }
    let touched = false;
    let tp1 = false;
    let tp2 = false;
    let tp3 = false;
    for (let k = cand.index + 1; k < closed.length; k++) {
      const x = closed[k];
      if (dir === "SELL") {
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
    if (dir === "SELL" && price >= zoneBottom) touched = true;
    if (dir === "BUY" && price <= zoneTop) touched = true;
    if (touched && (dir === "SELL" && price <= tp1Price || dir === "BUY" && price >= tp1Price)) tp1 = true;
    if (touched && (dir === "SELL" && price <= tp2Price || dir === "BUY" && price >= tp2Price)) tp2 = true;
    if (touched && (dir === "SELL" && price <= tp3Price || dir === "BUY" && price >= tp3Price)) tp3 = true;
    if (tp3) {
      lastRejectReason = "Setup " + dir + " " + formatMyt(c.time) + " sudah selesai (TP3).";
      continue;
    }
    if (!touched) {
      let ranAway = false;
      for (let k = cand.index + 1; k < closed.length; k++) {
        const x = closed[k];
        if (dir === "SELL" && x.low <= tp1Price) ranAway = true;
        if (dir === "BUY" && x.high >= tp1Price) ranAway = true;
      }
      if (dir === "SELL" && (price <= tp1Price || c.close <= tp1Price)) ranAway = true;
      if (dir === "BUY" && (price >= tp1Price || c.close >= tp1Price)) ranAway = true;
      if (ranAway) {
        lastRejectReason = "Harga terus bergerak ke TP1 tanpa pullback ke kawasan entry \u2014 jangan chase.";
        continue;
      }
    }
    let status = "ACTIVE";
    let statusLabel = "AKTIF \xB7 tunggu pullback ke kawasan entry";
    if (tp2) {
      status = "TP2";
      statusLabel = "TP2 dicapai \xB7 baki ke TP3";
    } else if (tp1) {
      status = "TP1";
      statusLabel = "TP1 dicapai \xB7 baki ke TP2/TP3, alih SL ke BE+10 pips";
    } else if (inZone) {
      status = "IN_ZONE";
      statusLabel = "HARGA DALAM KAWASAN ENTRY";
    } else if (touched) {
      status = "ACTIVE";
      statusLabel = "AKTIF \xB7 entry sudah disentuh";
    }
    const dist = inZone ? 0 : dir === "SELL" ? pips(price, zoneBottom) : pips(price, zoneTop);
    const slPips = pips(dir === "SELL" ? zoneTop : zoneBottom, slPrice);
    const cls = classifyCscSetup(dir, cand.level, c, closeTime, cand.index, closed, candidates, h1All, h1Closed, allLevels, secondMovement || earlier.length > 0);
    const setup = {
      id: "TH-" + cfg.tier.toUpperCase() + "-" + dir + "-" + confirmTf + "-" + c.time + "-" + L.toFixed(2),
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
      confirmLabel: confirmTf + " " + formatMyt(c.time) + " body close " + c.close.toFixed(2),
      timing,
      thWindowLabel: thWin ? thWin.centreLabel + " (" + thWin.label + ")" : "FC dalam H1 sama",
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
      createdAt: closeTime
    };
    void setupType;
    valid.push(setup);
    if (valid.length >= 6) break;
  }
  void steps;
  const stage = window.active ? "Window TH aktif \xB7 menunggu confirmation" : "Menunggu window TH / confirmation";
  return { valid, result: {
    ...base,
    setup: null,
    stage,
    reason: lastRejectReason || (nearestLevel ? "Belum ada body close " + confirmTf + " yang reject level. Level terdekat " + nearestLevel.origin + " " + nearestLevel.price.toFixed(2) + "." : "Belum ada setup TH yang sah.")
  } };
}
function chartLevels(result, perSide = 3) {
  const rank = (l) => l.sourceTf === "H4" ? 0 : l.sourceTf === "H1" ? 1 : l.sourceTf === "SESSION" ? 2 : l.sourceTf === "M15" ? 3 : 4;
  const above = result.levels.filter((l) => l.price > result.price).sort((a, b) => a.price - b.price);
  const below = result.levels.filter((l) => l.price <= result.price).sort((a, b) => b.price - a.price);
  const pick = (arr) => {
    const chosen = [];
    for (const l of [...arr].sort((a, b) => rank(a) - rank(b) || Math.abs(a.price - result.price) - Math.abs(b.price - result.price))) {
      if (chosen.length >= perSide) break;
      if (chosen.some((c) => Math.abs(c.price - l.price) < 1)) continue;
      if (Math.abs(l.price - result.price) > 40) continue;
      chosen.push(l);
    }
    return chosen;
  };
  return [...pick(above), ...pick(below)];
}
function classifyCscSetup(dir, level, c, closeTime, index, closed, candidates, h1All, h1Closed, allLevels, secondMove) {
  const L = level.price;
  const confirmHour = h1StartOf(c.time);
  const lookbackStart = closeTime - 8 * TF_MS.H1;
  let h1Bo = null;
  for (let i = h1Closed.length - 1; i >= 0; i--) {
    const h = h1Closed[i];
    if (h.time < lookbackStart) break;
    if (h.time + TF_MS.H1 > closeTime) continue;
    if (dir === "SELL" && h.close < h.open && h.open - h.close >= 3) {
      h1Bo = h;
      break;
    }
    if (dir === "BUY" && h.close > h.open && h.close - h.open >= 3) {
      h1Bo = h;
      break;
    }
  }
  const prevHour = h1All.find((h) => h.time === confirmHour - TF_MS.H1) ?? null;
  const priorHourSnr = prevHour ? dir === "SELL" ? prevHour.high : prevHour.low : null;
  const nearPriorHour = priorHourSnr !== null && Math.abs(priorHourSnr - L) <= 1.5;
  const levelFromEarlierHour = level.createdTime > 0 && h1StartOf(level.createdTime) < confirmHour;
  const isOldHourSnr = nearPriorHour || levelFromEarlierHour && (level.sourceTf === "H1" || level.sourceTf === "H4" || level.sourceTf === "SESSION");
  const flipped = dir === "SELL" && level.role === "SBR" || dir === "BUY" && level.role === "RBS";
  const earlierSame = candidates.filter((o) => o.direction === dir && o.index < index);
  const isSecondEntry = secondMove || earlierSame.length > 0;
  let failedHtfBreak = false;
  const htfLevels = allLevels.filter((l) => l.sourceTf === "H1" || l.sourceTf === "H4");
  const recent = closed.slice(Math.max(0, index - 24), index + 1);
  if (dir === "SELL") {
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
      kind: "H1_BO_PULLBACK_SNR_JAM_LAMA",
      label: "H1 BO + Pullback SNR Jam Lama" + (atXx00 ? " (xx:00)" : "") + " \xB7 Rejection " + dir
    };
  }
  if (flipped && isSecondEntry) {
    return {
      kind: "REVERSAL_RBS_SBR_2ND_ENTRY",
      label: "Reversal Structure " + (dir === "BUY" ? "RBS" : "SBR") + " 2nd Entry" + (atXx00 ? " (xx:00)" : "")
    };
  }
  if (failedHtfBreak || isSecondEntry && !flipped) {
    return {
      kind: "CONTI_2ND_MOVE",
      label: (dir === "BUY" ? "Conti Buy" : "Conti Sell") + " \xB7 2nd Move Continuation" + (failedHtfBreak ? " (gagal BO S/R HTF)" : "")
    };
  }
  if (flipped) {
    return {
      kind: "STEP_LADDER_SBR_RBS",
      label: dir === "SELL" ? "S\u2192R (SBR) Step Ladder \xB7 Retest" : "R\u2192S (RBS) Step Ladder \xB7 Retest"
    };
  }
  if (h1Bo && isOldHourSnr) {
    return { kind: "H1_BO_PULLBACK_SNR_JAM_LAMA", label: "H1 BO + Pullback SNR Jam Lama \xB7 Rejection " + dir };
  }
  return { kind: "REJECTION_SNR", label: "Rejection " + (dir === "SELL" ? "Resistance" : "Support") + " \xB7 " + level.origin };
}

// src/lib/setupLifecycle.ts
import fs from "node:fs";
import path from "node:path";
var TIERS = ["low", "medium", "high"];
var FUZZY_LEVEL_USD = 3;
var FUZZY_TIME_WINDOW_MS = 5 * 6e4;
function levelBucket(price) {
  return Math.round(price / FUZZY_LEVEL_USD) * FUZZY_LEVEL_USD;
}
function makeSetupKey(setup) {
  return `${setup.tier}|${setup.direction}|${setup.confirmTime}|${levelBucket(setup.level.price)}`;
}
function makeFuzzyKey(tier, direction, levelPrice) {
  return `${tier}|${direction}|${levelBucket(levelPrice)}`;
}
function pipsBetween(a, b) {
  return Math.round(Math.abs(a - b) / PIP * 10) / 10;
}
function zonesOverlap(aTop, aBottom, bTop, bBottom, pad2 = 1.5) {
  return aBottom <= bTop + pad2 && bBottom <= aTop + pad2;
}
var SetupLifecycleManager = class {
  constructor(options = {}) {
    this.active = {
      low: null,
      medium: null,
      high: null
    };
    this.resolvedHistory = [];
    this.lastResolvedAt = {
      low: null,
      medium: null,
      high: null
    };
    this.emittedEventKeys = /* @__PURE__ */ new Set();
    this.storageFile = options.storageFile;
    this.maxHistory = options.maxHistory ?? 120;
    this.maxEmittedKeys = options.maxEmittedKeys ?? 1e3;
    this.load();
  }
  load() {
    if (!this.storageFile) return;
    try {
      if (!fs.existsSync(this.storageFile)) return;
      const parsed = JSON.parse(fs.readFileSync(this.storageFile, "utf8"));
      if (!parsed || typeof parsed !== "object") return;
      if (parsed.active && typeof parsed.active === "object") {
        let keptOne = false;
        for (const t of TIERS) {
          const item = parsed.active[t];
          if (!keptOne && item && typeof item === "object" && item.setup && typeof item.setupKey === "string") {
            this.active[t] = {
              ...item,
              notifiedEvents: Array.isArray(item.notifiedEvents) ? [...item.notifiedEvents] : []
            };
            keptOne = true;
          } else {
            this.active[t] = null;
          }
        }
      }
      if (Array.isArray(parsed.resolvedHistory)) {
        this.resolvedHistory = parsed.resolvedHistory.slice(-this.maxHistory);
      }
      if (parsed.lastResolvedAt && typeof parsed.lastResolvedAt === "object") {
        for (const t of TIERS) {
          const v = parsed.lastResolvedAt[t];
          this.lastResolvedAt[t] = typeof v === "number" && Number.isFinite(v) ? v : null;
        }
      }
      if (Array.isArray(parsed.emittedEventKeys)) {
        for (const k of parsed.emittedEventKeys) {
          if (typeof k === "string") this.emittedEventKeys.add(k);
        }
      }
    } catch {
    }
  }
  save() {
    if (!this.storageFile) return;
    try {
      fs.mkdirSync(path.dirname(this.storageFile), { recursive: true, mode: 448 });
      const payload = {
        version: 1,
        active: this.active,
        resolvedHistory: this.resolvedHistory.slice(-this.maxHistory),
        lastResolvedAt: this.lastResolvedAt,
        emittedEventKeys: Array.from(this.emittedEventKeys).slice(-this.maxEmittedKeys)
      };
      fs.writeFileSync(this.storageFile, JSON.stringify(payload, null, 2), { mode: 384 });
    } catch {
    }
  }
  getGlobalLastResolvedAt() {
    let maxTs = null;
    for (const t of TIERS) {
      const v = this.lastResolvedAt[t];
      if (v !== null && (maxTs === null || v > maxTs)) maxTs = v;
    }
    return maxTs;
  }
  recordEmitted(tracked, type) {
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
  pushResolved(tracked, outcome, triggerPrice, nowMs) {
    const rec = {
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
      hitSl: tracked.hitSl
    };
    this.resolvedHistory.push(rec);
    if (this.resolvedHistory.length > this.maxHistory) {
      this.resolvedHistory = this.resolvedHistory.slice(-this.maxHistory);
    }
    this.lastResolvedAt[tracked.tier] = nowMs;
  }
  syncVisualSetup(tracked, livePrice) {
    const inZone = livePrice >= tracked.zoneBottom && livePrice <= tracked.zoneTop;
    const distancePips = inZone ? 0 : tracked.direction === "SELL" ? pipsBetween(livePrice, tracked.zoneBottom) : pipsBetween(livePrice, tracked.zoneTop);
    let status = "ACTIVE";
    let statusLabel = "LOCKED \xB7 tunggu pullback ke kawasan entry";
    if (tracked.hitTp2) {
      status = "TP2";
      statusLabel = "LOCKED \xB7 HIT TP2 \u2713 (+100p) \xB7 tunggu TP3 / SL";
      tracked.lifecycleStatus = "HIT_TP2";
    } else if (tracked.hitTp1) {
      status = "TP1";
      statusLabel = "LOCKED \xB7 HIT TP1 \u2713 (+50p) \xB7 tunggu TP2/TP3 / SL";
      tracked.lifecycleStatus = "HIT_TP1";
    } else if (inZone) {
      status = "IN_ZONE";
      statusLabel = "LOCKED \xB7 HARGA DALAM KAWASAN ENTRY";
      tracked.lifecycleStatus = "LOCKED_RUNNING";
    } else if (tracked.entered) {
      status = "ACTIVE";
      statusLabel = "LOCKED \xB7 RUNNING (entry disentuh \xB7 tunggu TP/SL)";
      tracked.lifecycleStatus = "LOCKED_RUNNING";
    } else {
      status = "ACTIVE";
      statusLabel = "LOCKED \xB7 tunggu pullback ke kawasan entry";
      tracked.lifecycleStatus = "LOCKED_WAITING_ENTRY";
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
      lockedAt: tracked.lockedAt
    };
    return { ...tracked.setup };
  }
  checkCandidateRejection(candidate, tier, highRef, lowRef) {
    const activeOther = this.getAnyActive();
    if (activeOther && activeOther.tier !== tier) {
      return `Ditahan \u2014 setup ${activeOther.setup.tierLabel} (${activeOther.direction} ${activeOther.zoneBottom.toFixed(2)}\u2013${activeOther.zoneTop.toFixed(2)}) sedang dikunci sehingga TP3 / SL.`;
    }
    if (candidate.status !== "ACTIVE" && candidate.status !== "IN_ZONE") {
      return "Setup sudah berjalan (" + candidate.status + ") \u2014 menunggu confirmation baru.";
    }
    const dir = candidate.direction;
    const alreadyPastSl = dir === "SELL" ? highRef >= candidate.slPrice : lowRef <= candidate.slPrice;
    if (alreadyPastSl) {
      return "Harga live sudah melepasi SL \u2014 setup diabaikan.";
    }
    const alreadyTouched = candidate.inZone || candidate.statusLabel.includes("entry sudah disentuh") || (dir === "SELL" ? highRef >= candidate.zoneBottom : lowRef <= candidate.zoneTop);
    const alreadyPastTp1 = dir === "SELL" ? lowRef <= candidate.tp1Price || candidate.confirmClose <= candidate.tp1Price : highRef >= candidate.tp1Price || candidate.confirmClose >= candidate.tp1Price;
    if (!alreadyTouched && alreadyPastTp1) {
      return "Harga sudah melepasi TP1 tanpa pullback ke zon entry \u2014 setup terlepas (jangan chase).";
    }
    const setupKey = makeSetupKey(candidate);
    const globalLastRes = this.getGlobalLastResolvedAt();
    if (globalLastRes !== null && candidate.confirmCloseTime <= globalLastRes) {
      return "Setup terdahulu sudah selesai (TP/SL) \u2014 menunggu candle confirmation baru.";
    }
    for (const r of this.resolvedHistory) {
      if (r.id === candidate.id || r.setupKey === setupKey) {
        return "Setup ini sudah pernah selesai (" + r.outcome + ") \u2014 diabaikan.";
      }
      if (r.direction === candidate.direction && (Math.abs(r.levelPrice - candidate.level.price) <= FUZZY_LEVEL_USD || zonesOverlap(r.zoneTop, r.zoneBottom, candidate.zoneTop, candidate.zoneBottom)) && (candidate.confirmTime <= r.resolvedAt || Math.abs(candidate.confirmTime - r.confirmTime) <= FUZZY_TIME_WINDOW_MS)) {
        return "Zon SNR ini sudah selesai (" + r.outcome + ") \u2014 menunggu setup baru.";
      }
    }
    return null;
  }
  /**
   * Reconcile a fresh stateless scan with the global single-active-setup lock.
   * Pass 1: Update/resolve any currently locked setup first.
   * Pass 2: Only if NO setup is locked across all tiers, lock at most ONE new candidate (low -> medium -> high).
   */
  reconcile(scan, tick, nowMs, options = {}) {
    const events = [];
    let changed = false;
    const livePrice = tick.price;
    const highRef = Math.max(livePrice, tick.ask ?? livePrice, tick.high ?? livePrice);
    const lowRef = Math.min(livePrice, tick.bid ?? livePrice, tick.low ?? livePrice);
    const outScan = {
      ...scan,
      tiers: {
        low: { ...scan.tiers.low },
        medium: { ...scan.tiers.medium },
        high: { ...scan.tiers.high }
      }
    };
    const resolvedThisTick = /* @__PURE__ */ new Set();
    for (const tier of TIERS) {
      const locked = this.active[tier];
      if (!locked) continue;
      const dir = locked.direction;
      if (!locked.entered) {
        const touched = dir === "SELL" ? highRef >= locked.zoneBottom : lowRef <= locked.zoneTop;
        if (touched) {
          locked.entered = true;
          locked.filledAt = nowMs;
          locked.lifecycleStatus = "LOCKED_RUNNING";
          changed = true;
        }
      }
      const slHit = dir === "SELL" ? highRef >= locked.slPrice : lowRef <= locked.slPrice;
      if (slHit) {
        const reachedTp1 = locked.hitTp1;
        const reachedTp2 = locked.hitTp2;
        locked.hitSl = true;
        locked.hitSlAt = nowMs;
        locked.lifecycleStatus = "HIT_SL";
        locked.setup = {
          ...locked.setup,
          status: "INVALID",
          statusLabel: "HIT SL \u{1F6D1} \xB7 Setup selesai",
          locked: false,
          lifecycleStatus: "HIT_SL",
          hitSl: true
        };
        const dedupKey = this.recordEmitted(locked, "HIT_SL");
        if (dedupKey) {
          events.push({
            type: "HIT_SL",
            tier,
            setupKey: locked.setupKey,
            dedupKey,
            setup: { ...locked.setup },
            tracked: { ...locked },
            triggerPrice: livePrice,
            at: nowMs,
            reachedTp1,
            reachedTp2
          });
        }
        this.pushResolved(locked, "HIT_SL", livePrice, nowMs);
        this.active[tier] = null;
        resolvedThisTick.add(tier);
        changed = true;
        outScan.tiers[tier] = {
          ...outScan.tiers[tier],
          setup: null,
          stage: "HIT SL \u{1F6D1} \xB7 mencari setup baru",
          reason: "Setup terdahulu kena SL \u2014 menunggu confirmation baru."
        };
        continue;
      }
      const tp1Hit = dir === "SELL" ? lowRef <= locked.tp1Price : highRef >= locked.tp1Price;
      if (!locked.entered && tp1Hit) {
        locked.lifecycleStatus = "MISSED";
        this.pushResolved(locked, "MISSED", livePrice, nowMs);
        this.active[tier] = null;
        resolvedThisTick.add(tier);
        changed = true;
        outScan.tiers[tier] = {
          ...outScan.tiers[tier],
          setup: null,
          stage: "Setup terlepas \xB7 mencari setup baru",
          reason: "Harga terus ke TP1 tanpa masuk zon entry \u2014 dibuka semula untuk setup baru."
        };
        continue;
      }
      if (locked.entered) {
        if (!locked.hitTp1 && tp1Hit) {
          locked.hitTp1 = true;
          locked.hitTp1At = nowMs;
          locked.lifecycleStatus = "HIT_TP1";
          changed = true;
          const synced = this.syncVisualSetup(locked, livePrice);
          const dedupKey = this.recordEmitted(locked, "HIT_TP1");
          if (dedupKey) {
            events.push({
              type: "HIT_TP1",
              tier,
              setupKey: locked.setupKey,
              dedupKey,
              setup: synced,
              tracked: { ...locked },
              triggerPrice: livePrice,
              at: nowMs,
              reachedTp1: true,
              reachedTp2: locked.hitTp2
            });
          }
        }
        const tp2Hit = dir === "SELL" ? lowRef <= locked.tp2Price : highRef >= locked.tp2Price;
        if (!locked.hitTp2 && tp2Hit) {
          locked.hitTp2 = true;
          locked.hitTp2At = nowMs;
          locked.lifecycleStatus = "HIT_TP2";
          changed = true;
          const synced = this.syncVisualSetup(locked, livePrice);
          const dedupKey = this.recordEmitted(locked, "HIT_TP2");
          if (dedupKey) {
            events.push({
              type: "HIT_TP2",
              tier,
              setupKey: locked.setupKey,
              dedupKey,
              setup: synced,
              tracked: { ...locked },
              triggerPrice: livePrice,
              at: nowMs,
              reachedTp1: locked.hitTp1,
              reachedTp2: true
            });
          }
        }
        const tp3Hit = dir === "SELL" ? lowRef <= locked.tp3Price : highRef >= locked.tp3Price;
        if (!locked.hitTp3 && tp3Hit) {
          locked.hitTp3 = true;
          locked.hitTp3At = nowMs;
          locked.lifecycleStatus = "HIT_TP3";
          locked.setup = {
            ...locked.setup,
            status: "TP3",
            statusLabel: "HIT TP3 \u{1F3C6} (+150p) \xB7 Setup selesai",
            locked: false,
            lifecycleStatus: "HIT_TP3",
            hitTp1: locked.hitTp1,
            hitTp2: locked.hitTp2,
            hitTp3: true
          };
          const dedupKey = this.recordEmitted(locked, "HIT_TP3");
          if (dedupKey) {
            events.push({
              type: "HIT_TP3",
              tier,
              setupKey: locked.setupKey,
              dedupKey,
              setup: { ...locked.setup },
              tracked: { ...locked },
              triggerPrice: livePrice,
              at: nowMs,
              reachedTp1: locked.hitTp1,
              reachedTp2: locked.hitTp2
            });
          }
          this.pushResolved(locked, "HIT_TP3", livePrice, nowMs);
          this.active[tier] = null;
          resolvedThisTick.add(tier);
          changed = true;
          outScan.tiers[tier] = {
            ...outScan.tiers[tier],
            setup: null,
            stage: "HIT TP3 \u{1F3C6} \xB7 mencari setup baru",
            reason: "Setup terdahulu selesai TP3 (+150 pips) \u2014 menunggu confirmation baru."
          };
          continue;
        }
      }
      const visualSetup = this.syncVisualSetup(locked, livePrice);
      outScan.tiers[tier] = {
        ...outScan.tiers[tier],
        setup: visualSetup,
        stage: locked.hitTp2 ? "LOCKED \xB7 HIT TP2 \u2713 (tunggu TP3 / SL)" : locked.hitTp1 ? "LOCKED \xB7 HIT TP1 \u2713 (tunggu TP2/TP3 / SL)" : locked.entered ? "LOCKED \xB7 RUNNING (tunggu TP / SL)" : "LOCKED \xB7 tunggu pullback entry",
        reason: ""
      };
    }
    for (const tier of TIERS) {
      if (this.active[tier]) continue;
      if (resolvedThisTick.has(tier)) continue;
      const activeGlobal = this.getAnyActive();
      const candidate = scan.tiers[tier].setup;
      if (activeGlobal) {
        outScan.tiers[tier] = {
          ...outScan.tiers[tier],
          setup: null,
          stage: `Ditahan \xB7 ${activeGlobal.setup.tierLabel} sedang dikunci`,
          reason: `Setup ${activeGlobal.setup.tierLabel} (${activeGlobal.direction} ${activeGlobal.zoneBottom.toFixed(2)}\u2013${activeGlobal.zoneTop.toFixed(2)}) sedang aktif \u2014 tunggu kena TP3 / SL sebelum setup baru.`
        };
        continue;
      }
      if (!candidate) continue;
      const rejectReason = this.checkCandidateRejection(candidate, tier, highRef, lowRef);
      if (rejectReason) {
        outScan.tiers[tier] = {
          ...outScan.tiers[tier],
          setup: null,
          stage: "Menunggu confirmation baru",
          reason: rejectReason
        };
        continue;
      }
      const setupKey = makeSetupKey(candidate);
      const fuzzyKey = makeFuzzyKey(tier, candidate.direction, candidate.level.price);
      const alreadyTouched = candidate.inZone || candidate.statusLabel.includes("entry sudah disentuh") || (candidate.direction === "SELL" ? highRef >= candidate.zoneBottom : lowRef <= candidate.zoneTop);
      const tracked = {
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
        lifecycleStatus: alreadyTouched ? "LOCKED_RUNNING" : "LOCKED_WAITING_ENTRY",
        notifiedEvents: []
      };
      this.active[tier] = tracked;
      changed = true;
      const visualSetup = this.syncVisualSetup(tracked, livePrice);
      if (options.seedOnly) {
        this.recordEmitted(tracked, "NEW_SETUP");
      } else {
        const dedupKey = this.recordEmitted(tracked, "NEW_SETUP");
        if (dedupKey) {
          events.push({
            type: "NEW_SETUP",
            tier,
            setupKey: tracked.setupKey,
            dedupKey,
            setup: visualSetup,
            tracked: { ...tracked },
            triggerPrice: livePrice,
            at: nowMs,
            reachedTp1: false,
            reachedTp2: false
          });
        }
      }
      outScan.tiers[tier] = {
        ...outScan.tiers[tier],
        setup: visualSetup,
        stage: tracked.entered ? "LOCKED \xB7 RUNNING (tunggu TP / SL)" : "LOCKED \xB7 tunggu pullback entry",
        reason: ""
      };
    }
    if (changed) {
      this.save();
    }
    return { scan: outScan, events, changed };
  }
  /** Overlay current locked setup onto an arbitrary scan without mutating state (for read-only endpoints). */
  overlayScan(scan, livePrice) {
    const outScan = {
      ...scan,
      tiers: {
        low: { ...scan.tiers.low },
        medium: { ...scan.tiers.medium },
        high: { ...scan.tiers.high }
      }
    };
    const activeGlobal = this.getAnyActive();
    for (const tier of TIERS) {
      const locked = this.active[tier];
      if (locked) {
        const visualSetup = this.syncVisualSetup(locked, livePrice);
        outScan.tiers[tier] = {
          ...outScan.tiers[tier],
          setup: visualSetup,
          stage: locked.hitTp2 ? "LOCKED \xB7 HIT TP2 \u2713 (tunggu TP3 / SL)" : locked.hitTp1 ? "LOCKED \xB7 HIT TP1 \u2713 (tunggu TP2/TP3 / SL)" : locked.entered ? "LOCKED \xB7 RUNNING (tunggu TP / SL)" : "LOCKED \xB7 tunggu pullback entry",
          reason: ""
        };
      } else if (activeGlobal) {
        outScan.tiers[tier] = {
          ...outScan.tiers[tier],
          setup: null,
          stage: `Ditahan \xB7 ${activeGlobal.setup.tierLabel} sedang dikunci`,
          reason: `Setup ${activeGlobal.setup.tierLabel} (${activeGlobal.direction} ${activeGlobal.zoneBottom.toFixed(2)}\u2013${activeGlobal.zoneTop.toFixed(2)}) sedang aktif \u2014 tunggu kena TP3 / SL sebelum setup baru.`
        };
      } else {
        const cand = scan.tiers[tier].setup;
        if (cand) {
          const reject = this.checkCandidateRejection(cand, tier, livePrice, livePrice);
          if (reject) {
            outScan.tiers[tier] = {
              ...outScan.tiers[tier],
              setup: null,
              stage: "Menunggu confirmation baru",
              reason: reject
            };
          }
        }
      }
    }
    return outScan;
  }
  getActive(tier) {
    return this.active[tier];
  }
  getAnyActive() {
    for (const t of TIERS) {
      if (this.active[t]) return this.active[t];
    }
    return null;
  }
  getSnapshot(recentLimit = 10) {
    const locked = {};
    for (const t of TIERS) {
      const item = this.active[t];
      locked[t] = item ? {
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
        lockedAt: item.lockedAt
      } : null;
    }
    return {
      locked,
      recentResolved: this.resolvedHistory.slice(-recentLimit).reverse(),
      lastResolvedAt: { ...this.lastResolvedAt }
    };
  }
};

// server.ts
var __filename = fileURLToPath(import.meta.url);
var __dirname = path2.dirname(__filename);
var ALLOWED_INSTRUMENTS = /* @__PURE__ */ new Set(["XAU_USD", "WTICO_USD"]);
var ALLOWED_TIMEFRAMES = ["M1", "M5", "M15", "M30", "H1", "H4", "D1"];
var TF_TO_MS = {
  M1: 6e4,
  M5: 5 * 6e4,
  M15: 15 * 6e4,
  M30: 30 * 6e4,
  H1: 60 * 6e4,
  H4: 4 * 60 * 6e4,
  D1: 24 * 60 * 6e4
};
var TF_TO_TV_RES = {
  M1: "1",
  M5: "5",
  M15: "15",
  M30: "30",
  H1: "60",
  H4: "240",
  D1: "D"
};
var TV_RES_TO_TF = {
  "1": "M1",
  "5": "M5",
  "15": "M15",
  "30": "M30",
  "60": "H1",
  "240": "H4",
  D: "D1"
};
var INSTRUMENT_TO_TV_SYMBOL = {
  XAU_USD: "OANDA:XAUUSD",
  WTICO_USD: "OANDA:WTICOUSD"
};
var OANDA_API_KEY = (process.env.OANDA_API_KEY ?? "").trim();
var OANDA_ENV = (process.env.OANDA_ENVIRONMENT ?? "practice").trim().toLowerCase() === "live" ? "live" : "practice";
var OANDA_BASE_URL = OANDA_ENV === "live" ? "https://api-fxtrade.oanda.com" : "https://api-fxpractice.oanda.com";
var HAS_OANDA_KEY = OANDA_API_KEY.length > 10;
var tvFeeds = {
  XAU_USD: createTvFeedState("XAU_USD"),
  WTICO_USD: createTvFeedState("WTICO_USD")
};
function createTvFeedState(instrument) {
  return {
    instrument,
    tvSymbol: INSTRUMENT_TO_TV_SYMBOL[instrument],
    candlesByTf: {},
    bid: null,
    ask: null,
    lastPrice: null,
    changePct: null,
    updatedAt: 0,
    connected: false,
    lastError: null,
    ws: null,
    reconnectTimer: null,
    reconnectAttempts: 0,
    sidToTf: /* @__PURE__ */ new Map()
  };
}
function parseTvFrames(raw) {
  const frames = [];
  let i = 0;
  while (i < raw.length) {
    if (raw.slice(i, i + 3) !== "~m~") break;
    const lenEnd = raw.indexOf("~m~", i + 3);
    if (lenEnd === -1) break;
    const length = Number.parseInt(raw.slice(i + 3, lenEnd), 10);
    if (!Number.isFinite(length) || length < 0) break;
    const start = lenEnd + 3;
    frames.push(raw.slice(start, start + length));
    i = start + length;
  }
  return frames;
}
function sendTvPacket(ws, payload) {
  if (ws.readyState !== WebSocket.OPEN) return;
  const serialized = JSON.stringify(payload);
  ws.send(`~m~${serialized.length}~m~${serialized}`);
}
function mergeTvBars(existing, incoming) {
  const byTime = /* @__PURE__ */ new Map();
  for (const c of existing) {
    byTime.set(c.time, c);
  }
  for (const item of incoming) {
    const v = item.v;
    if (!Array.isArray(v) || v.length < 5) continue;
    const tsMs = Number(v[0]) * 1e3;
    const open = roundTo(Number(v[1]), 2);
    const high = roundTo(Number(v[2]), 2);
    const low = roundTo(Number(v[3]), 2);
    const close = roundTo(Number(v[4]), 2);
    const volume = Number(v[5] ?? 0);
    if (!Number.isFinite(tsMs) || !Number.isFinite(close)) continue;
    byTime.set(tsMs, {
      time: tsMs,
      open,
      high,
      low,
      close,
      volume,
      complete: true
    });
  }
  const sorted = Array.from(byTime.values()).sort((a, b) => a.time - b.time);
  const trimmed = sorted.length > 350 ? sorted.slice(-350) : sorted;
  for (let i = 0; i < trimmed.length; i++) {
    trimmed[i].complete = i < trimmed.length - 1;
  }
  return trimmed;
}
function applyLiveQuoteToCandles(state, price) {
  const rounded = roundTo(price, 2);
  for (const tf of ALLOWED_TIMEFRAMES) {
    const arr = state.candlesByTf[tf];
    if (!arr || arr.length === 0) continue;
    const latest = arr[arr.length - 1];
    latest.close = rounded;
    if (rounded > latest.high) latest.high = rounded;
    if (rounded < latest.low) latest.low = rounded;
  }
}
function connectTvFeed(instrument) {
  if (HAS_OANDA_KEY) return;
  const state = tvFeeds[instrument];
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  try {
    const wsOptions = { headers: { Origin: "https://www.tradingview.com" } };
    const ws = new WebSocket(
      "wss://data.tradingview.com/socket.io/websocket?from=chart%2F",
      wsOptions
    );
    state.ws = ws;
    state.sidToTf.clear();
    ws.onopen = () => {
      state.connected = true;
      state.lastError = null;
      state.reconnectAttempts = 0;
      sendTvPacket(ws, { m: "set_auth_token", p: ["unauthorized_user_token"] });
      const qSession = `qs_${instrument}_${Math.random().toString(36).slice(2, 8)}`;
      sendTvPacket(ws, { m: "quote_create_session", p: [qSession] });
      sendTvPacket(ws, {
        m: "quote_set_fields",
        p: [qSession, "lp", "bid", "ask", "chp", "open_price", "high_price", "low_price"]
      });
      sendTvPacket(ws, { m: "quote_add_symbols", p: [qSession, state.tvSymbol] });
      ALLOWED_TIMEFRAMES.forEach((tf, idx) => {
        const res = TF_TO_TV_RES[tf];
        const sid = `cs_${idx}_${Math.random().toString(36).slice(2, 7)}`;
        state.sidToTf.set(sid, tf);
        sendTvPacket(ws, { m: "chart_create_session", p: [sid, ""] });
        sendTvPacket(ws, {
          m: "resolve_symbol",
          p: [
            sid,
            "sds_sym_1",
            `=${JSON.stringify({ symbol: state.tvSymbol, adjustment: "splits", session: "regular" })}`
          ]
        });
        sendTvPacket(ws, { m: "create_series", p: [sid, `sds_${res}`, `s_${res}`, "sds_sym_1", res, 320, ""] });
      });
      console.log(`[TradingView Live] Bersambung ke ${state.tvSymbol}`);
    };
    ws.onmessage = (ev) => {
      const raw = String(ev.data ?? "");
      const frames = parseTvFrames(raw);
      for (const frame of frames) {
        if (frame.startsWith("~h~")) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(`~m~${frame.length}~m~${frame}`);
          }
          continue;
        }
        try {
          const msg = JSON.parse(frame);
          if ((msg.m === "timescale_update" || msg.m === "du") && Array.isArray(msg.p) && msg.p[1]) {
            const payload = msg.p[1];
            for (const [key, seriesObj] of Object.entries(payload)) {
              if (!key.startsWith("sds_") || !Array.isArray(seriesObj?.s) || seriesObj.s.length === 0) {
                continue;
              }
              const res = key.replace("sds_", "");
              const tf = TV_RES_TO_TF[res];
              if (!tf) continue;
              const prev = state.candlesByTf[tf] ?? [];
              const merged = mergeTvBars(prev, seriesObj.s);
              state.candlesByTf[tf] = merged;
              state.updatedAt = Date.now();
              if (tf === "M1" || tf === "M15") {
                const latestClose = merged[merged.length - 1]?.close;
                if (typeof latestClose === "number" && Number.isFinite(latestClose)) {
                  state.lastPrice = latestClose;
                }
              }
            }
          } else if (msg.m === "qsd" && Array.isArray(msg.p) && msg.p[1]) {
            const q = msg.p[1];
            if (q.s === "ok" && q.v) {
              if (typeof q.v.lp === "number" && Number.isFinite(q.v.lp)) {
                state.lastPrice = roundTo(q.v.lp, 2);
                applyLiveQuoteToCandles(state, q.v.lp);
              }
              if (typeof q.v.bid === "number" && Number.isFinite(q.v.bid)) {
                state.bid = roundTo(q.v.bid, 2);
              }
              if (typeof q.v.ask === "number" && Number.isFinite(q.v.ask)) {
                state.ask = roundTo(q.v.ask, 2);
              }
              if (typeof q.v.chp === "number" && Number.isFinite(q.v.chp)) {
                state.changePct = roundTo(q.v.chp, 2);
              }
              state.updatedAt = Date.now();
            }
          }
        } catch {
        }
      }
    };
    const scheduleReconnect = (reason) => {
      state.connected = false;
      state.lastError = reason;
      state.ws = null;
      if (state.reconnectTimer) return;
      const delay = Math.min(15e3, 1500 * Math.pow(1.6, state.reconnectAttempts));
      state.reconnectAttempts++;
      state.reconnectTimer = setTimeout(() => {
        state.reconnectTimer = null;
        connectTvFeed(instrument);
      }, delay);
    };
    ws.onclose = () => {
      scheduleReconnect("Sambungan TradingView terputus");
    };
    ws.onerror = () => {
      scheduleReconnect("Ralat sambungan TradingView");
      try {
        ws.close();
      } catch {
      }
    };
  } catch (err) {
    state.connected = false;
    state.lastError = err.message;
  }
}
function getTvFeedPayload(instrument) {
  const state = tvFeeds[instrument];
  const readyCount = ALLOWED_TIMEFRAMES.filter(
    (tf) => (state.candlesByTf[tf]?.length ?? 0) >= 20
  ).length;
  if (readyCount < ALLOWED_TIMEFRAMES.length) {
    return null;
  }
  const candlesByTf = {};
  for (const tf of ALLOWED_TIMEFRAMES) {
    candlesByTf[tf] = state.candlesByTf[tf] ?? [];
  }
  const spread = instrument === "XAU_USD" ? 0.2 : 0.03;
  const m1 = candlesByTf.M1;
  const m15 = candlesByTf.M15;
  const d1 = candlesByTf.D1;
  const last = state.lastPrice ?? m1[m1.length - 1]?.close ?? m15[m15.length - 1]?.close ?? 0;
  const dayOpen = d1[d1.length - 1]?.open ?? last;
  const changePct = state.changePct ?? (dayOpen > 0 ? Math.round((last - dayOpen) / dayOpen * 1e4) / 100 : 0);
  return {
    instrument,
    mode: "tradingview_oanda",
    environment: "tradingview",
    bid: state.bid ?? roundTo(last - spread / 2, 2),
    ask: state.ask ?? roundTo(last + spread / 2, 2),
    changePct,
    updatedAt: state.updatedAt || Date.now(),
    candlesByTf
  };
}
async function waitForTvFeedReady(instrument, timeoutMs = 2500) {
  const immediate = getTvFeedPayload(instrument);
  if (immediate) return immediate;
  connectTvFeed(instrument);
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await new Promise((r) => setTimeout(r, 80));
    const ready = getTvFeedPayload(instrument);
    if (ready) return ready;
  }
  return null;
}
function createRng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = a + 1831565813 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function roundTo(val, decimals) {
  const f = Math.pow(10, decimals);
  return Math.round(val * f) / f;
}
var simStores = {
  XAU_USD: buildInitialSimStore("XAU_USD", 3620, 2.2, 20261221),
  WTICO_USD: buildInitialSimStore("WTICO_USD", 81.5, 0.14, 90261221)
};
function generateWaveCandles(instrument, tf, count, targetLastClose, volatility, seedOffset) {
  const rng = createRng(seedOffset);
  const tfMs = TF_TO_MS[tf];
  const now = Date.now();
  const latestOpenTime = Math.floor(now / tfMs) * tfMs;
  const rawCloses = [];
  for (let i = 0; i < count; i++) {
    const t = i / (count - 1);
    const wave1 = Math.sin(t * Math.PI * 6) * volatility * 4.2;
    const wave2 = Math.cos(t * Math.PI * 13.5) * volatility * 1.65;
    const noise = (rng() - 0.5) * volatility * 0.9;
    let tailShape = 0;
    if (t > 0.72) {
      const u = (t - 0.72) / 0.28;
      if (instrument === "XAU_USD") {
        if (u < 0.28) tailShape = Math.sin(u / 0.28 * Math.PI * 0.5) * volatility * 3.8;
        else if (u < 0.55) tailShape = volatility * 3.8 - (u - 0.28) / 0.27 * volatility * 5.8;
        else if (u < 0.8) tailShape = -volatility * 2 + (u - 0.55) / 0.25 * volatility * 2.3;
        else tailShape = volatility * 0.3 - (u - 0.8) / 0.2 * volatility * 1.3;
      } else {
        if (u < 0.28) tailShape = -Math.sin(u / 0.28 * Math.PI * 0.5) * volatility * 3.6;
        else if (u < 0.55) tailShape = -volatility * 3.6 + (u - 0.28) / 0.27 * volatility * 5.6;
        else if (u < 0.8) tailShape = volatility * 2 - (u - 0.55) / 0.25 * volatility * 2.2;
        else tailShape = -volatility * 0.2 + (u - 0.8) / 0.2 * volatility * 1.1;
      }
      rawCloses.push(tailShape + noise * 0.45);
    } else {
      rawCloses.push(wave1 + wave2 + noise * 0.55);
    }
  }
  const finalRaw = rawCloses[rawCloses.length - 1];
  const shift = targetLastClose - finalRaw;
  const candles = [];
  for (let i = 0; i < count; i++) {
    const time = latestOpenTime - (count - 1 - i) * tfMs;
    const close = roundTo(rawCloses[i] + shift, 2);
    const open = i === 0 ? roundTo(close + (rng() - 0.5) * volatility * 0.6, 2) : candles[i - 1].close;
    const bodyTop = Math.max(open, close);
    const bodyBot = Math.min(open, close);
    const wickUp = Math.abs(rng() * volatility * 0.65);
    const wickDn = Math.abs(rng() * volatility * 0.65);
    candles.push({
      time,
      open,
      high: roundTo(bodyTop + wickUp, 2),
      low: roundTo(bodyBot - wickDn, 2),
      close,
      volume: Math.floor(80 + rng() * 240),
      complete: i < count - 1
    });
  }
  return candles;
}
function buildInitialSimStore(instrument, basePrice, baseVol, seedBase) {
  const candlesByTf = {};
  const volMult = {
    M1: 0.25,
    M5: 0.45,
    M15: 0.75,
    M30: 1,
    H1: 1.45,
    H4: 2.3,
    D1: 3.8
  };
  ALLOWED_TIMEFRAMES.forEach((tf, idx) => {
    candlesByTf[tf] = generateWaveCandles(
      instrument,
      tf,
      320,
      basePrice,
      baseVol * volMult[tf],
      seedBase + idx * 97
    );
  });
  return {
    candlesByTf,
    baseOpen: candlesByTf.D1[candlesByTf.D1.length - 1].open,
    lastTickAt: Date.now()
  };
}
function advanceSimTick(instrument) {
  const store = simStores[instrument];
  const now = Date.now();
  if (now - store.lastTickAt < 1200) return;
  store.lastTickAt = now;
  const stepVol = instrument === "XAU_USD" ? 0.55 : 0.03;
  const lastPrice = store.candlesByTf.M15[store.candlesByTf.M15.length - 1].close;
  const anchor = instrument === "XAU_USD" ? 3620 : 81.5;
  const delta = (Math.random() - 0.5) * stepVol * 2 + (anchor - lastPrice) * 0.015;
  const nextClose = roundTo(lastPrice + delta, 2);
  for (const tf of ALLOWED_TIMEFRAMES) {
    const arr = store.candlesByTf[tf];
    const tfMs = TF_TO_MS[tf];
    const bucket = Math.floor(now / tfMs) * tfMs;
    const latest = arr[arr.length - 1];
    if (bucket > latest.time) {
      latest.complete = true;
      arr.push({
        time: bucket,
        open: latest.close,
        high: roundTo(Math.max(latest.close, nextClose), 2),
        low: roundTo(Math.min(latest.close, nextClose), 2),
        close: nextClose,
        volume: Math.floor(30 + Math.random() * 50),
        complete: false
      });
      if (arr.length > 350) arr.shift();
    } else {
      latest.close = nextClose;
      latest.high = roundTo(Math.max(latest.high, nextClose), 2);
      latest.low = roundTo(Math.min(latest.low, nextClose), 2);
      latest.volume += Math.floor(1 + Math.random() * 4);
    }
  }
}
async function fetchOandaCandles(instrument, timeframe, count) {
  const url = new URL(`/v3/instruments/${encodeURIComponent(instrument)}/candles`, OANDA_BASE_URL);
  url.searchParams.set("granularity", timeframe === "D1" ? "D" : timeframe);
  url.searchParams.set("count", String(count));
  url.searchParams.set("price", "M");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7e3);
  try {
    const response = await fetch(url.toString(), {
      method: "GET",
      headers: {
        Authorization: `Bearer ${OANDA_API_KEY}`,
        "Content-Type": "application/json"
      },
      signal: controller.signal
    });
    if (!response.ok) {
      throw new Error(`OANDA HTTP ${response.status}`);
    }
    const data = await response.json();
    const items = data.candles ?? [];
    return items.filter((item) => item.mid).map((item) => ({
      time: new Date(item.time).getTime(),
      open: Number(item.mid.o),
      high: Number(item.mid.h),
      low: Number(item.mid.l),
      close: Number(item.mid.c),
      volume: Number(item.volume ?? 0),
      complete: Boolean(item.complete)
    }));
  } finally {
    clearTimeout(timer);
  }
}
function parseInstrument(raw) {
  if (typeof raw !== "string") return null;
  const upper = raw.toUpperCase();
  return ALLOWED_INSTRUMENTS.has(upper) ? upper : null;
}
function parseTimeframe(raw) {
  if (typeof raw !== "string") return null;
  const upper = raw.toUpperCase();
  return ALLOWED_TIMEFRAMES.includes(upper) ? upper : null;
}
var DATA_DIR = path2.resolve(__dirname, ".data");
var VAPID_FILE = path2.resolve(DATA_DIR, "vapid-keys.json");
var SUBS_FILE = path2.resolve(DATA_DIR, "push-subscriptions.json");
var MAX_SUBSCRIPTIONS = 250;
var SENT_IDS_MAX = 500;
function ensureDataDir() {
  try {
    if (!fs2.existsSync(DATA_DIR)) {
      fs2.mkdirSync(DATA_DIR, { recursive: true });
    }
  } catch {
  }
}
function loadOrCreateVapidKeys() {
  const envPublic = (process.env.VAPID_PUBLIC_KEY ?? "").trim();
  const envPrivate = (process.env.VAPID_PRIVATE_KEY ?? "").trim();
  const subject = (process.env.VAPID_SUBJECT ?? "mailto:alerts@trading-hours-live.local").trim();
  if (envPublic && envPrivate) {
    return { publicKey: envPublic, privateKey: envPrivate, subject };
  }
  try {
    if (fs2.existsSync(VAPID_FILE)) {
      const saved = JSON.parse(fs2.readFileSync(VAPID_FILE, "utf8"));
      if (saved.publicKey && saved.privateKey) {
        return { publicKey: saved.publicKey, privateKey: saved.privateKey, subject };
      }
    }
  } catch {
  }
  const generated = webpush.generateVAPIDKeys();
  try {
    ensureDataDir();
    fs2.writeFileSync(
      VAPID_FILE,
      JSON.stringify({ publicKey: generated.publicKey, privateKey: generated.privateKey }, null, 2),
      { mode: 384 }
    );
  } catch {
  }
  return { publicKey: generated.publicKey, privateKey: generated.privateKey, subject };
}
var vapidConfig = loadOrCreateVapidKeys();
webpush.setVapidDetails(vapidConfig.subject, vapidConfig.publicKey, vapidConfig.privateKey);
function loadSubscriptions() {
  const map = /* @__PURE__ */ new Map();
  try {
    if (!fs2.existsSync(SUBS_FILE)) return map;
    const raw = JSON.parse(fs2.readFileSync(SUBS_FILE, "utf8"));
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (isValidStoredSubscription(item)) {
          map.set(item.subscription.endpoint, item);
        }
      }
    }
  } catch {
  }
  return map;
}
function saveSubscriptions() {
  try {
    ensureDataDir();
    fs2.writeFileSync(
      SUBS_FILE,
      JSON.stringify(Array.from(pushSubscriptions.values()), null, 2),
      { mode: 384 }
    );
  } catch {
  }
}
function isValidPushEndpoint(endpoint) {
  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}
function isValidPushSubscription(raw) {
  if (!raw || typeof raw !== "object") return false;
  const sub = raw;
  if (typeof sub.endpoint !== "string" || sub.endpoint.length > 2048) return false;
  if (!isValidPushEndpoint(sub.endpoint)) return false;
  if (!sub.keys || typeof sub.keys !== "object") return false;
  if (typeof sub.keys.p256dh !== "string" || sub.keys.p256dh.length < 16 || sub.keys.p256dh.length > 256) {
    return false;
  }
  if (typeof sub.keys.auth !== "string" || sub.keys.auth.length < 8 || sub.keys.auth.length > 128) {
    return false;
  }
  return true;
}
function isValidStoredSubscription(raw) {
  if (!raw || typeof raw !== "object") return false;
  const item = raw;
  if (!isValidPushSubscription(item.subscription)) return false;
  if (!item.tiers || typeof item.tiers !== "object") return false;
  return true;
}
function normalizeTiers(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    low: typeof src.low === "boolean" ? src.low : true,
    medium: typeof src.medium === "boolean" ? src.medium : true,
    high: typeof src.high === "boolean" ? src.high : true
  };
}
var pushSubscriptions = loadSubscriptions();
var sentSetupIds = /* @__PURE__ */ new Set();
var scannerInitialized = false;
function rememberSentId(id) {
  sentSetupIds.add(id);
  if (sentSetupIds.size > SENT_IDS_MAX) {
    const first = sentSetupIds.values().next().value;
    if (first) sentSetupIds.delete(first);
  }
}
async function broadcastWebPush(payload, options) {
  const targets = Array.from(pushSubscriptions.values()).filter((item) => {
    if (options?.targetEndpoint && item.subscription.endpoint !== options.targetEndpoint) {
      return false;
    }
    if (options?.filterTier && !item.tiers[options.filterTier]) {
      return false;
    }
    return true;
  });
  if (targets.length === 0) {
    return { sent: 0, total: pushSubscriptions.size };
  }
  let sent = 0;
  let removedAny = false;
  const bodyJson = JSON.stringify({
    title: payload.title,
    body: payload.body,
    tag: payload.tag,
    url: payload.url ?? "/",
    instrument: payload.instrument,
    riskTier: payload.riskTier
  });
  await Promise.all(
    targets.map(async (item) => {
      try {
        await webpush.sendNotification(item.subscription, bodyJson, { TTL: 3600 });
        sent++;
      } catch (err) {
        const statusCode = err.statusCode;
        if (statusCode === 404 || statusCode === 410) {
          pushSubscriptions.delete(item.subscription.endpoint);
          removedAny = true;
        }
      }
    })
  );
  if (removedAny) {
    saveSubscriptions();
  }
  return { sent, total: pushSubscriptions.size };
}
var TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
var TELEGRAM_CHAT_ID = (process.env.TELEGRAM_CHAT_ID ?? "").trim();
var TELEGRAM_CONFIGURED = Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID);
var TELEGRAM_PREFS_FILE = path2.resolve(DATA_DIR, "telegram-preferences.json");
var TELEGRAM_SENT_FILE = path2.resolve(DATA_DIR, "telegram-sent-ids.json");
var TELEGRAM_SENT_IDS_MAX = 500;
var TELEGRAM_TEST_TEXT = "\u23F0 TRADING HOURS LIVE \xB7 \u2705 Ujian notifikasi Telegram berjaya! Pelayan mengimbas setup CSC Trading Hours XAUUSD setiap saat.";
function parseTelegramTiersEnv() {
  const raw = (process.env.TELEGRAM_TIERS ?? "").trim();
  if (!raw) return { low: true, medium: true, high: true };
  const parts = new Set(
    raw.split(",").map((p) => p.trim().toLowerCase().replace(/\s*risk$/, "")).filter(Boolean)
  );
  return { low: parts.has("low"), medium: parts.has("medium"), high: parts.has("high") };
}
function loadTelegramTiers() {
  const defaults = parseTelegramTiersEnv();
  try {
    if (fs2.existsSync(TELEGRAM_PREFS_FILE)) {
      const saved = JSON.parse(fs2.readFileSync(TELEGRAM_PREFS_FILE, "utf8"));
      return {
        low: typeof saved.low === "boolean" ? saved.low : defaults.low,
        medium: typeof saved.medium === "boolean" ? saved.medium : defaults.medium,
        high: typeof saved.high === "boolean" ? saved.high : defaults.high
      };
    }
  } catch {
  }
  return defaults;
}
var telegramTiers = loadTelegramTiers();
function saveTelegramTiers() {
  try {
    ensureDataDir();
    fs2.writeFileSync(TELEGRAM_PREFS_FILE, JSON.stringify(telegramTiers, null, 2), { mode: 384 });
  } catch {
  }
}
var telegramSentIds = /* @__PURE__ */ new Set();
try {
  if (fs2.existsSync(TELEGRAM_SENT_FILE)) {
    const saved = JSON.parse(fs2.readFileSync(TELEGRAM_SENT_FILE, "utf8"));
    if (Array.isArray(saved)) {
      for (const id of saved) if (typeof id === "string") telegramSentIds.add(id);
    }
  }
} catch {
}
function rememberTelegramSentId(id) {
  telegramSentIds.add(id);
  while (telegramSentIds.size > TELEGRAM_SENT_IDS_MAX) {
    const first = telegramSentIds.values().next().value;
    if (!first) break;
    telegramSentIds.delete(first);
  }
  try {
    ensureDataDir();
    fs2.writeFileSync(TELEGRAM_SENT_FILE, JSON.stringify(Array.from(telegramSentIds)), { mode: 384 });
  } catch {
  }
}
function escapeTelegramHtml(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
async function sendTelegramMessage(text) {
  if (!TELEGRAM_CONFIGURED) {
    return {
      ok: false,
      message: "Telegram belum disambung. Tetapkan TELEGRAM_BOT_TOKEN dan TELEGRAM_CHAT_ID di pelayan."
    };
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: TELEGRAM_CHAT_ID,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true
      }),
      signal: AbortSignal.timeout(15e3)
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) {
      return { ok: true, message: "Mesej Telegram berjaya dihantar." };
    }
    const reason = typeof data.description === "string" ? data.description.slice(0, 200) : `HTTP ${res.status}`;
    console.warn(`[Telegram] Gagal menghantar mesej: ${reason}`);
    return { ok: false, message: `Telegram menolak mesej: ${reason}` };
  } catch {
    console.warn("[Telegram] Ralat rangkaian semasa menghantar mesej.");
    return { ok: false, message: "Ralat rangkaian semasa menghubungi Telegram." };
  }
}
var TRACKED_SETUPS_FILE = path2.resolve(DATA_DIR, "tracked-setups.json");
var lifecycleManager = new SetupLifecycleManager({ storageFile: TRACKED_SETUPS_FILE });
function buildTelegramLifecycleMessage(event) {
  const { setup, type, triggerPrice, at, reachedTp1, reachedTp2 } = event;
  const dirEmoji = setup.direction === "BUY" ? "\u{1F7E2}" : "\u{1F534}";
  const e = escapeTelegramHtml;
  const f = (n) => n.toFixed(2);
  const mytTime = formatMyt(at, true) + " MYT";
  if (type === "NEW_SETUP") {
    return [
      `\u23F0 <b>TRADING HOURS LIVE \xB7 Setup TH Baru (LOCKED)</b>`,
      ``,
      `<b>Instrumen:</b> XAU/USD`,
      `<b>Arah:</b> ${dirEmoji} ${e(setup.direction)}`,
      `<b>Tahap Risiko:</b> ${e(setup.tierLabel)}`,
      `<b>Jenis:</b> ${e(setup.setupType)}`,
      `<b>Level SNR:</b> ${e(setup.level.origin)} ${f(setup.level.price)}`,
      `<b>Confirmation:</b> ${e(setup.confirmLabel)} MYT`,
      `<b>Timing:</b> ${e(setup.thWindowLabel)}`,
      `<b>Status:</b> ${e(setup.statusLabel)}`,
      ``,
      `<b>Kawasan Entry:</b> ${f(setup.zoneBottom)} \u2013 ${f(setup.zoneTop)}`,
      `<b>SL:</b> ${f(setup.slPrice)} (${setup.slPips} pip \xB7 wick + 20p)`,
      `<b>TP1:</b> ${f(setup.tp1Price)} (+50p) \xB7 <b>TP2:</b> ${f(setup.tp2Price)} (+100p) \xB7 <b>TP3:</b> ${f(setup.tp3Price)} (+150p)`,
      `<b>Risiko:</b> ${setup.riskUscPer001.toFixed(2)} USC @ 0.01 lot`,
      `<i>Setup dikunci sehingga kena TP3 atau SL sebelum setup baru dikeluarkan.</i>`
    ].join("\n");
  }
  if (type === "HIT_TP1") {
    return [
      `\u{1F3AF} <b>TRADING HOURS LIVE \xB7 HIT TP1 (+50 pips)</b>`,
      ``,
      `<b>Instrumen:</b> XAU/USD \xB7 ${dirEmoji} ${e(setup.direction)} (${e(setup.tierLabel)})`,
      `<b>Jenis:</b> ${e(setup.setupType)}`,
      `<b>Kawasan Entry:</b> ${f(setup.zoneBottom)} \u2013 ${f(setup.zoneTop)}`,
      `<b>TP1 Dicapai:</b> ${f(setup.tp1Price)} (Harga live: ${f(triggerPrice)})`,
      `<b>Baki Sasaran:</b> TP2 ${f(setup.tp2Price)} (+100p) \xB7 TP3 ${f(setup.tp3Price)} (+150p) \xB7 SL ${f(setup.slPrice)}`,
      `<b>Masa:</b> ${mytTime}`,
      `<i>Setup kekal dikunci untuk TP2/TP3 atau SL.</i>`
    ].join("\n");
  }
  if (type === "HIT_TP2") {
    return [
      `\u{1F3AF} <b>TRADING HOURS LIVE \xB7 HIT TP2 (+100 pips)</b>`,
      ``,
      `<b>Instrumen:</b> XAU/USD \xB7 ${dirEmoji} ${e(setup.direction)} (${e(setup.tierLabel)})`,
      `<b>Jenis:</b> ${e(setup.setupType)}`,
      `<b>Kawasan Entry:</b> ${f(setup.zoneBottom)} \u2013 ${f(setup.zoneTop)}`,
      `<b>TP2 Dicapai:</b> ${f(setup.tp2Price)} (Harga live: ${f(triggerPrice)})`,
      `<b>Baki Sasaran:</b> TP3 ${f(setup.tp3Price)} (+150p) \xB7 SL ${f(setup.slPrice)}`,
      `<b>Masa:</b> ${mytTime}`,
      `<i>Setup kekal dikunci untuk TP3 atau SL.</i>`
    ].join("\n");
  }
  if (type === "HIT_TP3") {
    return [
      `\u{1F3C6} <b>TRADING HOURS LIVE \xB7 HIT TP3 (+150 pips) \u2014 Setup Selesai</b>`,
      ``,
      `<b>Instrumen:</b> XAU/USD \xB7 ${dirEmoji} ${e(setup.direction)} (${e(setup.tierLabel)})`,
      `<b>Jenis:</b> ${e(setup.setupType)}`,
      `<b>Kawasan Entry:</b> ${f(setup.zoneBottom)} \u2013 ${f(setup.zoneTop)}`,
      `<b>TP3 Dicapai:</b> ${f(setup.tp3Price)} (Harga live: ${f(triggerPrice)})`,
      `<b>TP1 / TP2 / SL:</b> ${f(setup.tp1Price)} / ${f(setup.tp2Price)} / ${f(setup.slPrice)}`,
      `<b>Masa:</b> ${mytTime}`,
      `<i>Kunci dibuka \u2014 sistem kini mencari setup baharu.</i>`
    ].join("\n");
  }
  const priorNote = reachedTp2 ? "Nota: Sebelum ini telah capai TP1 (+50p) & TP2 (+100p)." : reachedTp1 ? "Nota: Sebelum ini telah capai TP1 (+50p)." : "Nota: Belum sempat capai TP1.";
  return [
    `\u{1F6D1} <b>TRADING HOURS LIVE \xB7 HIT SL</b>`,
    ``,
    `<b>Instrumen:</b> XAU/USD \xB7 ${dirEmoji} ${e(setup.direction)} (${e(setup.tierLabel)})`,
    `<b>Jenis:</b> ${e(setup.setupType)}`,
    `<b>Kawasan Entry:</b> ${f(setup.zoneBottom)} \u2013 ${f(setup.zoneTop)}`,
    `<b>SL Terkena:</b> ${f(setup.slPrice)} (Harga live: ${f(triggerPrice)})`,
    `<b>TP1 / TP2 / TP3:</b> ${f(setup.tp1Price)} / ${f(setup.tp2Price)} / ${f(setup.tp3Price)}`,
    `<b>Masa:</b> ${mytTime}`,
    `<i>${priorNote} Kunci dibuka \u2014 sistem kini mencari setup baharu.</i>`
  ].join("\n");
}
function buildWebPushPayload(event) {
  const { setup, type, triggerPrice, reachedTp1, reachedTp2 } = event;
  const f = (n) => n.toFixed(2);
  if (type === "NEW_SETUP") {
    return {
      title: `\u23F0 Trading Hours Live \xB7 ${setup.direction} (${setup.tierLabel})`,
      body: `XAUUSD ${setup.setupType} \xB7 Entry ${f(setup.zoneBottom)}\u2013${f(setup.zoneTop)} \xB7 SL ${f(setup.slPrice)} \xB7 TP1 ${f(setup.tp1Price)} \xB7 TP2 ${f(setup.tp2Price)} \xB7 TP3 ${f(setup.tp3Price)}`,
      tag: event.dedupKey
    };
  }
  if (type === "HIT_TP1") {
    return {
      title: `\u{1F3AF} HIT TP1 (+50p) \xB7 ${setup.direction} (${setup.tierLabel})`,
      body: `XAUUSD kena TP1 ${f(setup.tp1Price)} (live ${f(triggerPrice)}) \xB7 Baki ke TP2 ${f(setup.tp2Price)} / TP3 ${f(setup.tp3Price)}`,
      tag: event.dedupKey
    };
  }
  if (type === "HIT_TP2") {
    return {
      title: `\u{1F3AF} HIT TP2 (+100p) \xB7 ${setup.direction} (${setup.tierLabel})`,
      body: `XAUUSD kena TP2 ${f(setup.tp2Price)} (live ${f(triggerPrice)}) \xB7 Baki ke TP3 ${f(setup.tp3Price)}`,
      tag: event.dedupKey
    };
  }
  if (type === "HIT_TP3") {
    return {
      title: `\u{1F3C6} HIT TP3 (+150p) \xB7 ${setup.direction} (${setup.tierLabel})`,
      body: `XAUUSD selesai TP3 ${f(setup.tp3Price)} (live ${f(triggerPrice)}) \xB7 Mencari setup baharu.`,
      tag: event.dedupKey
    };
  }
  const extra = reachedTp2 ? " (selepas TP2)" : reachedTp1 ? " (selepas TP1)" : "";
  return {
    title: `\u{1F6D1} HIT SL${extra} \xB7 ${setup.direction} (${setup.tierLabel})`,
    body: `XAUUSD kena SL ${f(setup.slPrice)} (live ${f(triggerPrice)}) \xB7 Kunci dibuka untuk setup baharu.`,
    tag: event.dedupKey
  };
}
async function notifyLifecycleEvent(event) {
  if (TELEGRAM_CONFIGURED && telegramTiers[event.tier] && !telegramSentIds.has(event.dedupKey)) {
    rememberTelegramSentId(event.dedupKey);
    await sendTelegramMessage(buildTelegramLifecycleMessage(event));
  }
  if (!sentSetupIds.has(event.dedupKey)) {
    rememberSentId(event.dedupKey);
    const push = buildWebPushPayload(event);
    await broadcastWebPush(
      {
        title: push.title,
        body: push.body,
        tag: push.tag,
        url: "/",
        instrument: "XAU_USD",
        riskTier: event.tier
      },
      { filterTier: event.tier }
    );
  }
}
var latestScan = null;
var latestScanMode = "tradingview_oanda";
var scanCount = 0;
var lastM1CloseSeen = 0;
var m1ScanCount = 0;
function getGoldPayload() {
  const tv = getTvFeedPayload("XAU_USD");
  if (tv) return { payload: tv, live: true };
  advanceSimTick("XAU_USD");
  const store = simStores.XAU_USD;
  const m1 = store.candlesByTf.M1;
  const last = m1[m1.length - 1].close;
  return {
    live: false,
    payload: {
      instrument: "XAU_USD",
      mode: "simulation",
      environment: "simulation",
      bid: roundTo(last - 0.1, 2),
      ask: roundTo(last + 0.1, 2),
      changePct: 0,
      updatedAt: Date.now(),
      candlesByTf: store.candlesByTf
    }
  };
}
function computeRawScan() {
  const { payload, live } = getGoldPayload();
  if (!payload) return null;
  const nowMs = Date.now();
  const price = live && tvFeeds.XAU_USD.lastPrice ? tvFeeds.XAU_USD.lastPrice : (payload.bid + payload.ask) / 2;
  const scan = scanTradingHours(payload.candlesByTf, nowMs, price);
  latestScanMode = live ? payload.mode : "simulation";
  scanCount++;
  const m1Last = scan.latestClosed.M1?.time ?? 0;
  if (m1Last !== lastM1CloseSeen) {
    lastM1CloseSeen = m1Last;
    m1ScanCount++;
  }
  return { scan, payload, live, price, nowMs };
}
var scanBusy = false;
async function runBackgroundSetupScan() {
  if (scanBusy) return;
  scanBusy = true;
  try {
    const result = computeRawScan();
    if (!result) return;
    const { scan, payload, live, price, nowMs } = result;
    if (!live) {
      latestScan = lifecycleManager.overlayScan(scan, price);
      return;
    }
    const reconciled = lifecycleManager.reconcile(
      scan,
      { price, bid: payload.bid, ask: payload.ask },
      nowMs,
      { seedOnly: !scannerInitialized }
    );
    latestScan = reconciled.scan;
    scannerInitialized = true;
    for (const event of reconciled.events) {
      await notifyLifecycleEvent(event);
    }
  } finally {
    scanBusy = false;
  }
}
if (!HAS_OANDA_KEY) {
  connectTvFeed("XAU_USD");
  connectTvFeed("WTICO_USD");
}
var app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "100kb" }));
app.get("/api/push/vapid-public-key", (_req, res) => {
  res.json({ publicKey: vapidConfig.publicKey });
});
app.post("/api/push/subscribe", (req, res) => {
  const { subscription, tiers } = req.body ?? {};
  if (!isValidPushSubscription(subscription)) {
    res.status(400).json({ error: "Objek langganan push tidak sah." });
    return;
  }
  if (pushSubscriptions.size >= MAX_SUBSCRIPTIONS && !pushSubscriptions.has(subscription.endpoint)) {
    const oldestKey = pushSubscriptions.keys().next().value;
    if (oldestKey) pushSubscriptions.delete(oldestKey);
  }
  pushSubscriptions.set(subscription.endpoint, {
    subscription,
    tiers: normalizeTiers(tiers),
    updatedAt: Date.now()
  });
  saveSubscriptions();
  res.json({ ok: true, count: pushSubscriptions.size });
});
app.post("/api/push/unsubscribe", (req, res) => {
  const { endpoint } = req.body ?? {};
  if (typeof endpoint !== "string" || !endpoint) {
    res.status(400).json({ error: "Endpoint diperlukan." });
    return;
  }
  pushSubscriptions.delete(endpoint);
  saveSubscriptions();
  res.json({ ok: true, count: pushSubscriptions.size });
});
app.post("/api/push/test", async (req, res) => {
  const { endpoint, title, body } = req.body ?? {};
  const safeTitle = typeof title === "string" && title.trim() ? title.trim().slice(0, 100) : "\u23F0 Trading Hours Live \xB7 Ujian Notifikasi";
  const safeBody = typeof body === "string" && body.trim() ? body.trim().slice(0, 240) : "Push Notification aktif! Anda akan menerima makluman setup Low, Medium & High Risk.";
  const targetEndpoint = typeof endpoint === "string" && isValidPushEndpoint(endpoint) ? endpoint : void 0;
  const result = await broadcastWebPush(
    {
      title: safeTitle,
      body: safeBody,
      tag: `bonker-test-${Date.now()}`,
      url: "/"
    },
    targetEndpoint ? { targetEndpoint } : void 0
  );
  res.json({
    ok: result.sent > 0,
    sent: result.sent,
    total: result.total,
    mode: result.sent > 0 ? "web-push" : "no-subscriber"
  });
});
app.get("/api/telegram/status", (_req, res) => {
  res.json({
    configured: TELEGRAM_CONFIGURED,
    hasToken: Boolean(TELEGRAM_BOT_TOKEN),
    hasChatId: Boolean(TELEGRAM_CHAT_ID),
    tiers: { ...telegramTiers }
  });
});
app.post("/api/telegram/test", async (_req, res) => {
  if (!TELEGRAM_CONFIGURED) {
    res.json({
      ok: false,
      message: "Telegram belum disambung. Tetapkan TELEGRAM_BOT_TOKEN dan TELEGRAM_CHAT_ID di pelayan."
    });
    return;
  }
  const result = await sendTelegramMessage(escapeTelegramHtml(TELEGRAM_TEST_TEXT));
  res.json({
    ok: result.ok,
    message: result.ok ? TELEGRAM_TEST_TEXT : result.message
  });
});
app.post("/api/telegram/preferences", (req, res) => {
  const body = req.body ?? {};
  const src = body.tiers && typeof body.tiers === "object" ? body.tiers : body;
  const next = { ...telegramTiers };
  for (const tier of ["low", "medium", "high"]) {
    if (typeof src[tier] === "boolean") next[tier] = src[tier];
  }
  telegramTiers = next;
  saveTelegramTiers();
  res.json({ ok: true, tiers: { ...telegramTiers } });
});
function thStatusExtra() {
  const nowMs = Date.now();
  const state = tvFeeds.XAU_USD;
  const scan = latestScan;
  const price = state.lastPrice ?? scan?.price ?? null;
  const win = getThWindowStatus(nowMs);
  return {
    app: "trading-hours-live",
    symbol: "OANDA:XAUUSD",
    price,
    bid: state.bid,
    ask: state.ask,
    changePct: state.changePct,
    feedUpdatedAt: state.updatedAt || null,
    feedAgeMs: state.updatedAt ? nowMs - state.updatedAt : null,
    serverTime: nowMs,
    nowMyt: formatMyt(nowMs, true),
    timezone: "MYT (UTC+8)",
    scanIntervalMs: 1e3,
    scanCount,
    m1ScanCount,
    tradingHours: {
      window: win,
      session: scan?.session ?? null,
      trend: scan?.trend ?? null,
      hourlyPath: scan?.hourlyPath ?? null,
      dailyOpen: scan?.sessionLevels.dayOpen ?? null,
      dailyHigh: scan?.sessionLevels.dayHigh ?? null,
      dailyLow: scan?.sessionLevels.dayLow ?? null,
      h4Bias: scan?.h4.label ?? null,
      h1Bias: scan?.h1.label ?? null,
      tiers: scan ? Object.fromEntries(
        ["low", "medium", "high"].map((t) => {
          const s = scan.tiers[t].setup;
          const tracked = lifecycleManager.getActive(t);
          return [
            t,
            s ? {
              id: s.id,
              direction: s.direction,
              status: s.status,
              statusLabel: s.statusLabel,
              locked: Boolean(tracked),
              lifecycleStatus: tracked?.lifecycleStatus ?? s.lifecycleStatus ?? null,
              entered: tracked?.entered ?? Boolean(s.entered),
              hitTp1: tracked?.hitTp1 ?? Boolean(s.hitTp1),
              hitTp2: tracked?.hitTp2 ?? Boolean(s.hitTp2),
              hitTp3: tracked?.hitTp3 ?? Boolean(s.hitTp3),
              hitSl: tracked?.hitSl ?? Boolean(s.hitSl),
              type: s.setupType,
              confirm: s.confirmLabel,
              zone: [s.zoneBottom, s.zoneTop],
              sl: s.slPrice,
              tp1: s.tp1Price,
              tp2: s.tp2Price,
              tp3: s.tp3Price
            } : {
              status: "WAITING",
              locked: false,
              stage: scan.tiers[t].stage,
              reason: scan.tiers[t].reason
            }
          ];
        })
      ) : null,
      lifecycle: lifecycleManager.getSnapshot(10)
    }
  };
}
app.get("/api/th/scan", (_req, res) => {
  if (latestScan && Date.now() - latestScan.scannedAt < 2500) {
    res.json({
      ...latestScan,
      mode: latestScanMode,
      chartLevels: chartLevels(latestScan),
      lifecycle: lifecycleManager.getSnapshot(8)
    });
    return;
  }
  const result = computeRawScan();
  if (!result) {
    res.status(503).json({ error: "Data pasaran belum sedia." });
    return;
  }
  const overlaid = lifecycleManager.overlayScan(result.scan, result.price);
  res.json({
    ...overlaid,
    mode: result.live ? result.payload.mode : "simulation",
    chartLevels: chartLevels(overlaid),
    lifecycle: lifecycleManager.getSnapshot(8)
  });
});
app.get("/api/market/status", (_req, res) => {
  if (HAS_OANDA_KEY) {
    const status2 = {
      mode: "oanda",
      environment: OANDA_ENV,
      message: `Bersambung ke OANDA ${OANDA_ENV === "live" ? "Live" : "Practice"} API`,
      updatedAt: Date.now()
    };
    res.json({ ...status2, ...thStatusExtra() });
    return;
  }
  const goldTvReady = getTvFeedPayload("XAU_USD") !== null;
  const status = goldTvReady ? {
    mode: "tradingview_oanda",
    environment: "tradingview",
    message: "Suapan live disegerakkan terus dari TradingView (OANDA:XAUUSD & OANDA:WTICOUSD)",
    updatedAt: Math.max(tvFeeds.XAU_USD.updatedAt, tvFeeds.WTICO_USD.updatedAt) || Date.now()
  } : {
    mode: "simulation",
    environment: "simulation",
    message: "Menyambung semula ke TradingView OANDA (fallback simulasi sementara)",
    updatedAt: Date.now()
  };
  res.json({ ...status, ...thStatusExtra() });
});
app.get("/api/market/candles", async (req, res) => {
  const instrument = parseInstrument(req.query.instrument ?? "XAU_USD");
  const timeframe = parseTimeframe(req.query.timeframe ?? "M15");
  const rawCount = Number(req.query.count ?? 320);
  const count = Number.isFinite(rawCount) ? Math.max(20, Math.min(400, Math.floor(rawCount))) : 320;
  if (!instrument || !timeframe) {
    res.status(400).json({ error: "Parameter instrument atau timeframe tidak sah." });
    return;
  }
  if (HAS_OANDA_KEY) {
    try {
      const candles2 = await fetchOandaCandles(instrument, timeframe, count);
      if (candles2.length > 0) {
        res.json({
          instrument,
          timeframe,
          mode: "oanda",
          environment: OANDA_ENV,
          candles: candles2,
          updatedAt: Date.now()
        });
        return;
      }
    } catch (err) {
      console.error("[OANDA candles fallback]", err.message);
    }
  }
  const tvPayload = await waitForTvFeedReady(instrument, 2500);
  if (tvPayload) {
    res.json({
      instrument,
      timeframe,
      mode: "tradingview_oanda",
      environment: "tradingview",
      candles: tvPayload.candlesByTf[timeframe].slice(-count),
      updatedAt: tvPayload.updatedAt
    });
    return;
  }
  advanceSimTick(instrument);
  const candles = simStores[instrument].candlesByTf[timeframe].slice(-count);
  res.json({
    instrument,
    timeframe,
    mode: "simulation",
    environment: "simulation",
    candles,
    updatedAt: Date.now()
  });
});
app.get("/api/market/multi", async (req, res) => {
  const instrument = parseInstrument(req.query.instrument ?? "XAU_USD");
  if (!instrument) {
    res.status(400).json({ error: "Parameter instrument tidak sah." });
    return;
  }
  const spread = instrument === "XAU_USD" ? 0.25 : 0.03;
  if (HAS_OANDA_KEY) {
    try {
      const entries = await Promise.all(
        ALLOWED_TIMEFRAMES.map(async (tf) => {
          const candles = await fetchOandaCandles(instrument, tf, 320);
          return [tf, candles];
        })
      );
      const candlesByTf = Object.fromEntries(entries);
      const m152 = candlesByTf.M15;
      const d1 = candlesByTf.D1;
      const last2 = m152.length > 0 ? m152[m152.length - 1].close : 0;
      const dayOpen = d1.length > 0 ? d1[d1.length - 1].open : last2;
      const changePct2 = dayOpen > 0 ? Math.round((last2 - dayOpen) / dayOpen * 1e4) / 100 : 0;
      const payload2 = {
        instrument,
        mode: "oanda",
        environment: OANDA_ENV,
        bid: roundTo(last2 - spread / 2, 2),
        ask: roundTo(last2 + spread / 2, 2),
        changePct: changePct2,
        updatedAt: Date.now(),
        candlesByTf
      };
      res.json(payload2);
      return;
    } catch (err) {
      console.error("[OANDA multi fallback]", err.message);
    }
  }
  const tvPayload = await waitForTvFeedReady(instrument, 3e3);
  if (tvPayload) {
    res.json(tvPayload);
    return;
  }
  advanceSimTick(instrument);
  const store = simStores[instrument];
  const m15 = store.candlesByTf.M15;
  const last = m15[m15.length - 1].close;
  const changePct = store.baseOpen > 0 ? Math.round((last - store.baseOpen) / store.baseOpen * 1e4) / 100 : 0;
  const payload = {
    instrument,
    mode: "simulation",
    environment: "simulation",
    bid: roundTo(last - spread / 2, 2),
    ask: roundTo(last + spread / 2, 2),
    changePct,
    updatedAt: Date.now(),
    candlesByTf: store.candlesByTf
  };
  res.json(payload);
});
async function startServer() {
  const isProd = process.env.NODE_ENV === "production";
  const port = Number(process.env.PORT ?? 3e3);
  if (!isProd) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path2.resolve(__dirname, "dist");
    if (fs2.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get("*", (_req, res) => {
        const indexPath = path2.resolve(distDir, "index.html");
        if (!indexPath.startsWith(distDir + path2.sep)) {
          res.status(403).end();
          return;
        }
        res.sendFile(indexPath);
      });
    }
  }
  app.listen(port, "0.0.0.0", () => {
    console.log(
      `[Trading Hours Live] Server berjalan di http://0.0.0.0:${port} (mod: ${HAS_OANDA_KEY ? `OANDA ${OANDA_ENV}` : "TradingView OANDA Live"})`
    );
    setTimeout(() => {
      runBackgroundSetupScan().catch(() => {
      });
    }, 5e3);
    setInterval(() => {
      runBackgroundSetupScan().catch(() => {
      });
    }, 1e3);
  });
}
startServer().catch((err) => {
  console.error("[Trading Hours Live] Gagal memulakan pelayan:", err);
  process.exit(1);
});
