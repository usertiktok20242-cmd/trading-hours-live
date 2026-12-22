import { useEffect, useRef, useState } from 'react';
import { formatMyt, type SnrLevel, type ThSetup } from '../lib/tradingHoursEngine';
import type { Candle, RiskTier } from '../types/trading';

export interface ChartOverlaySetup {
  tier: RiskTier;
  setup: ThSetup;
}

interface ThCandleChartProps {
  candles: Candle[];
  timeframe: string;
  levels: SnrLevel[];
  overlays: ChartOverlaySetup[];
  selectedTier: RiskTier;
  livePrice: number | null;
}

const TIER_COLOR: Record<RiskTier, string> = { low: '#15803D', medium: '#B45309', high: '#BE185D' };

export function ThCandleChart({ candles, timeframe, levels, overlays, selectedTier, livePrice }: ThCandleChartProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [size, setSize] = useState({ w: 800, h: 420 });
  const [visible, setVisible] = useState(300);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth;
      setSize({ w, h: w < 640 ? 340 : 440 });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const { w, h } = size;
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, w, h);
    const data = candles.slice(-visible);
    if (data.length === 0) {
      ctx.fillStyle = '#64748B';
      ctx.font = '12px "Plus Jakarta Sans", sans-serif';
      ctx.fillText('Memuatkan candle...', 16, 24);
      return;
    }
    const axisW = 64;
    const padTop = 14;
    const padBottom = 24;
    const plotW = w - axisW;
    const plotH = h - padTop - padBottom;

    const selected = overlays.find((o) => o.tier === selectedTier) ?? overlays[0];
    let hi = Math.max(...data.map((c) => c.high));
    let lo = Math.min(...data.map((c) => c.low));
    if (livePrice) {
      hi = Math.max(hi, livePrice);
      lo = Math.min(lo, livePrice);
    }
    if (selected) {
      const span = hi - lo;
      for (const p of [selected.setup.slPrice, selected.setup.tp1Price, selected.setup.tp2Price, selected.setup.tp3Price]) {
        if (p < hi + span * 0.6 && p > lo - span * 0.6) {
          hi = Math.max(hi, p);
          lo = Math.min(lo, p);
        }
      }
    }
    const padP = (hi - lo) * 0.06 || 1;
    hi += padP;
    lo -= padP;
    const y = (p: number) => padTop + ((hi - p) / (hi - lo)) * plotH;
    const slot = plotW / (data.length + 6);
    const bodyW = Math.max(1.5, slot * 0.66);

    ctx.font = '10px "JetBrains Mono", monospace';
    ctx.textBaseline = 'middle';
    const steps = 6;
    for (let i = 0; i <= steps; i++) {
      const p = lo + ((hi - lo) * i) / steps;
      const yy = y(p);
      ctx.strokeStyle = '#F1F5F9';
      ctx.beginPath();
      ctx.moveTo(0, yy);
      ctx.lineTo(plotW, yy);
      ctx.stroke();
      ctx.fillStyle = '#64748B';
      ctx.textAlign = 'left';
      ctx.fillText(p.toFixed(2), plotW + 6, yy);
    }

    // Hour separators (light) + DAILY Period Separators at 00:00 MYT (MT5 "Show Period Separators")
    const mytDay = (ms: number) => Math.floor((ms + 8 * 3600_000) / 86_400_000);
    for (let i = 0; i < data.length; i++) {
      const d = new Date(data[i].time + 8 * 3600_000);
      const newDay = i > 0 && mytDay(data[i].time) !== mytDay(data[i - 1].time);
      const x = i * slot + slot / 2;
      if (newDay) {
        ctx.strokeStyle = '#64748B';
        ctx.lineWidth = 1.2;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(x, padTop);
        ctx.lineTo(x, padTop + plotH);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.lineWidth = 1;
        const dd = String(d.getUTCDate()).padStart(2, '0');
        const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
        ctx.fillStyle = '#334155';
        ctx.font = 'bold 10px "JetBrains Mono", monospace';
        ctx.textAlign = 'left';
        ctx.fillText(dd + '/' + mm, x + 3, padTop + 6);
        ctx.font = '10px "JetBrains Mono", monospace';
        continue;
      }
      const isSep = timeframe === 'H4' || timeframe === 'H1' ? false : d.getUTCMinutes() === 0;
      if (isSep) {
        ctx.strokeStyle = '#E2E8F0';
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(x, padTop);
        ctx.lineTo(x, padTop + plotH);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#94A3B8';
        ctx.textAlign = 'center';
        ctx.fillText(formatMyt(data[i].time), x, h - 10);
      }
    }

    if (selected) {
      const s = selected.setup;
      ctx.fillStyle = s.direction === 'BUY' ? 'rgba(30,58,138,0.10)' : 'rgba(190,24,93,0.10)';
      const yt = y(s.zoneTop);
      const yb = y(s.zoneBottom);
      ctx.fillRect(0, yt, plotW, Math.max(1, yb - yt));
      ctx.strokeStyle = TIER_COLOR[selected.tier];
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(0.5, yt, plotW - 1, Math.max(1, yb - yt));
      ctx.setLineDash([]);
    }

    for (const l of levels) {
      if (l.price > hi || l.price < lo) continue;
      const yy = y(l.price);
      const resistance = l.price > (livePrice ?? data[data.length - 1].close);
      ctx.strokeStyle = resistance ? '#DC2626' : '#2563EB';
      ctx.lineWidth = l.sourceTf === 'H4' || l.sourceTf === 'H1' ? 1.4 : 1;
      ctx.beginPath();
      ctx.moveTo(0, yy);
      ctx.lineTo(plotW, yy);
      ctx.stroke();
      ctx.fillStyle = resistance ? '#DC2626' : '#2563EB';
      ctx.textAlign = 'left';
      ctx.font = '9px "JetBrains Mono", monospace';
      ctx.fillText(l.origin + ' ' + l.role, 4, yy - 6);
    }
    ctx.lineWidth = 1;

    data.forEach((c, i) => {
      const x = i * slot + slot / 2;
      const up = c.close >= c.open;
      const color = up ? '#1D4ED8' : '#DC2626';
      ctx.strokeStyle = color;
      ctx.beginPath();
      ctx.moveTo(x, y(c.high));
      ctx.lineTo(x, y(c.low));
      ctx.stroke();
      ctx.fillStyle = color;
      const top = y(Math.max(c.open, c.close));
      const bot = y(Math.min(c.open, c.close));
      ctx.fillRect(x - bodyW / 2, top, bodyW, Math.max(1, bot - top));
    });

    const badge = (p: number, text: string, color: string) => {
      if (p > hi || p < lo) return;
      const yy = y(p);
      ctx.strokeStyle = color;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(0, yy);
      ctx.lineTo(plotW, yy);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = color;
      ctx.fillRect(plotW, yy - 8, axisW, 16);
      ctx.fillStyle = '#FFFFFF';
      ctx.textAlign = 'left';
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.fillText(text, plotW + 4, yy);
    };

    for (const o of overlays) {
      if (selected && o.tier === selected.tier) continue;
      const s = o.setup;
      ctx.strokeStyle = TIER_COLOR[o.tier];
      ctx.globalAlpha = 0.5;
      for (const p of [s.zoneTop, s.zoneBottom]) {
        if (p > hi || p < lo) continue;
        ctx.beginPath();
        ctx.moveTo(0, y(p));
        ctx.lineTo(plotW, y(p));
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    if (selected) {
      const s = selected.setup;
      badge(s.slPrice, 'SL ' + s.slPrice.toFixed(2), '#B91C1C');
      badge(s.tp1Price, 'TP1 ' + s.tp1Price.toFixed(2), '#15803D');
      badge(s.tp2Price, 'TP2 ' + s.tp2Price.toFixed(2), '#166534');
      badge(s.tp3Price, 'TP3 ' + s.tp3Price.toFixed(2), '#14532D');
    }
    const lp = livePrice ?? data[data.length - 1].close;
    if (lp <= hi && lp >= lo) {
      const yy = y(lp);
      ctx.strokeStyle = '#0F172A';
      ctx.setLineDash([2, 2]);
      ctx.beginPath();
      ctx.moveTo(0, yy);
      ctx.lineTo(plotW, yy);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#0F172A';
      ctx.fillRect(plotW, yy - 8, axisW, 16);
      ctx.fillStyle = '#FFFFFF';
      ctx.fillText(lp.toFixed(2), plotW + 4, yy);
    }
  }, [candles, size, levels, overlays, selectedTier, livePrice, visible, timeframe]);

  return (
    <div className="rounded-lg border border-[#E2E8F0] bg-white">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#F1F5F9] px-3 py-2 text-xs text-[#64748B]">
        <span>Carta {timeframe} · OANDA:XAUUSD · merah = Resistance, biru = Support · kotak = kawasan entry · garis putus kelabu tebal = Daily Separator 00:00 MYT</span>
        <div className="inline-flex rounded-md border border-[#E2E8F0] p-0.5">
          {[90, 160, 300].map((n) => (
            <button
              key={n}
              type="button"
              onClick={() => setVisible(n)}
              className={`cursor-pointer rounded px-2 py-0.5 font-mono text-[11px] ${visible === n ? 'bg-[#1E3A8A] text-white' : 'text-[#64748B]'}`}
            >
              {n}
            </button>
          ))}
        </div>
      </div>
      <div ref={wrapRef} className="w-full">
        <canvas ref={canvasRef} aria-label={'Carta candlestick XAUUSD ' + timeframe} />
      </div>
    </div>
  );
}
