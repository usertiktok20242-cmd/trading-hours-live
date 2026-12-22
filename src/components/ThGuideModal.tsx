import { X } from 'lucide-react';
import { TH_WINDOWS } from '../lib/tradingHoursEngine';

interface ThGuideModalProps {
  open: boolean;
  onClose: () => void;
}

export function ThGuideModal({ open, onClose }: ThGuideModalProps) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center" role="dialog" aria-modal="true" aria-label="Panduan CSC Trading Hours">
      <div className="max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-t-xl bg-white p-5 shadow-xl sm:rounded-xl">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-[#0F172A]">⏰ Panduan CSC Trading Hours (SOP ringkas)</h2>
          <button type="button" onClick={onClose} aria-label="Tutup" className="cursor-pointer rounded-md border border-[#E2E8F0] p-1.5 text-[#475569]">
            <X className="h-4 w-4" />
          </button>
        </div>

        <section className="mt-4">
          <h3 className="text-sm font-semibold text-[#0F172A]">Window TH (MYT, UTC+8) · toleransi ±5 minit</h3>
          <table className="mt-2 w-full text-xs">
            <thead className="text-left text-[#64748B]">
              <tr><th className="py-1">Window</th><th>Julat praktikal</th><th>Kekuatan</th></tr>
            </thead>
            <tbody className="font-mono">
              {TH_WINDOWS.map((w) => (
                <tr key={w.label} className="border-t border-[#F1F5F9]">
                  <td className="py-1 font-semibold">{w.label}</td><td>{w.practicalRange}</td><td className="font-sans">{w.strength}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-1 text-[11px] text-[#64748B]">Di luar ±5 minit = bukan window TH. Jangan paksa entry.</p>
        </section>

        <section className="mt-4">
          <h3 className="text-sm font-semibold text-[#0F172A]">Sesi (MYT)</h3>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-[#334155]">
            <li>Asia: ~7:00–9:00 pagi (plan harian ~7:45 pagi)</li>
            <li>London buka: 4:00 petang (musim sejuk) / 3:00 petang (DST)</li>
            <li>Data US: 9:30 malam / 8:30 malam (DST) · New York buka: 10:30 malam / 9:30 malam (DST)</li>
            <li>Tiada entry baru 30 minit sebelum/selepas berita high-impact (NFP, CPI, FOMC).</li>
          </ul>
        </section>

        <section className="mt-4">
          <h3 className="text-sm font-semibold text-[#0F172A]">Langkah (CSC TH v2)</h3>
          <ol className="mt-1 list-decimal space-y-0.5 pl-5 text-xs text-[#334155]">
            <li><b>1st Step</b> — chart bersih, arah dari struktur H4, mark SNR H4/H1 (level horizontal bersih, NO ZONE tebal).</li>
            <li><b>2nd Step</b> — turun M15 (confirmation) → M5 (timing halus). 3T: Tanda, Tengok, Tunggu.</li>
            <li><b>3rd Step</b> — entry pada window TH bila body close M15 reject level / 2nd movement. Wick tidak kira.</li>
            <li>Reject → second movement + TH · Break (body close M15) → tunggu retest RBS/SBR, jangan chase.</li>
            <li>FC dalam H1 sama tanpa TH baru hanya jika: masih H1 sama + 2nd movement jelas + body close M15.</li>
          </ol>
        </section>

        <section className="mt-4">
          <h3 className="text-sm font-semibold text-[#0F172A]">SL / TP / Cutloss</h3>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-[#334155]">
            <li>Kawasan entry kecil 3–5 dolar sekitar level SNR / RBS / SBR — bukan mid-range.</li>
            <li>SL = seberang wick rejection + 20 pips ($2.00).</li>
            <li>TP1 +50 pips ($5.00) · TP2 +100 pips ($10.00) · TP3 +150 pips ($15.00). Selepas TP1, alih baki ke BE+10 pips.</li>
            <li>Setup gagal hanya bila <b>body close M15</b> di seberang level. Break M5 sahaja belum invalid.</li>
            <li>Plan rasmi: layer 0.05, maks 20 layer (12 TP1 / 8 TP2). App kira risiko ikut 0.01 lot = 1 USC setiap $1.00.</li>
          </ul>
        </section>

        <section className="mt-4">
          <h3 className="text-sm font-semibold text-[#0F172A]">Jenis setup CSC (carta user)</h3>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-[#334155]">
            <li><b>H1 BO + Pullback SNR Jam Lama</b> — H1 BO, harga pullback ke SNR jam sebelumnya pada xx:00 / window TH, candle close rejection.</li>
            <li><b>Conti Buy / Conti Sell (2nd Move)</b> — gagal BO support/resistance H1, pecah level kecil lawan, pullback 2nd move untuk continuation.</li>
            <li><b>Reversal Structure RBS/SBR 2nd Entry</b> — selepas BO, pullback ke RBS/SBR H1 terdekat pada xx:00 + entry ke-2 struktur reversal LTF.</li>
            <li><b>S→R (SBR) / R→S (RBS) Step Ladder</b> — retest bertingkat ikut trend.</li>
            <li><b>Setup ikut trend sahaja</b> (H4, atau H1 bila H4 sideways) · <b>setup tidak bertindih</b> antara tahap risiko (jarak level/zon ≥ $3.00).</li>
            <li><b>OHLC / OLHC</b> — laluan candle H1 semasa dikira dari masa high vs low pada M1.</li>
          </ul>
        </section>

        <section className="mt-4">
          <h3 className="text-sm font-semibold text-[#0F172A]">3 Tahap Risiko dalam app</h3>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-[#334155]">
            <li><b>Low Risk</b> — arah H4 + SNR H4/H1 (+ Asia/Prev Day) · confirmation body close M15.</li>
            <li><b>Medium Risk</b> — SNR M15 · confirmation body close M5.</li>
            <li><b>High Risk</b> — SNR M5 · sniper body close M1 (komuniti: M1 untuk reversal / bila M5 tiada struktur jelas).</li>
          </ul>
        </section>
        <p className="mt-4 text-[11px] text-[#64748B]">Rujukan sahaja — tiada jaminan keuntungan. Sentiasa guna SL.</p>
      </div>
    </div>
  );
}
