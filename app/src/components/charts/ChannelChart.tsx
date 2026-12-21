import { useEffect, useRef, useState } from 'react';
import type { Band, WifiNeighbor } from '../../lib/types';

const RANGE: Record<'2.4' | '5', { from: number; to: number; ticks: number[] }> = {
  '2.4': { from: -1, to: 15, ticks: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13] },
  '5': { from: 28, to: 169, ticks: [36, 44, 52, 60, 100, 108, 116, 124, 132, 140, 149, 157, 165] },
};

/** Neighbouring networks drawn as arcs over their channels; height = signal strength. */
export function ChannelChart({ neighbors, band, best, height = 240 }: { neighbors: WifiNeighbor[]; band: Exclude<Band, '6'>; best?: number | null; height?: number }) {
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(640);
  useEffect(() => {
    const ro = new ResizeObserver(() => box.current && setW(box.current.clientWidth));
    if (box.current) ro.observe(box.current);
    return () => ro.disconnect();
  }, []);
  const R = RANGE[band];
  const padL = 40;
  const padR = 8;
  const padT = 14;
  const padB = 24;
  const pw = w - padL - padR;
  const ph = height - padT - padB;
  const X = (ch: number) => padL + ((ch - R.from) / (R.to - R.from)) * pw;
  const Y = (dbm: number) => padT + ph - ((Math.max(-95, Math.min(-25, dbm)) + 95) / 70) * ph;
  const base = padT + ph;
  const list = neighbors.filter((n) => n.band === band).sort((a, b) => a.rssiDbm - b.rssiDbm);
  const half = (n: WifiNeighbor) => (band === '2.4' ? (n.widthMhz >= 40 ? 4 : 2) : n.widthMhz / 10);
  const center = (n: WifiNeighbor) => (band === '5' && n.widthMhz >= 40 ? n.channel + n.widthMhz / 10 - 2 : n.channel);
  return (
    <div ref={box} className="channel-chart">
      <svg width={w} height={height} role="img" aria-label={`${band} GHz channels: ${list.length} networks`}>
        {[-30, -50, -70, -90].map((d) => (
          <g key={d}>
            <line x1={padL} x2={padL + pw} y1={Y(d) + 0.5} y2={Y(d) + 0.5} stroke="var(--line)" />
            <text x={padL - 8} y={Y(d)} fill="var(--text-3)" fontSize="10" textAnchor="end" dominantBaseline="middle">{d}</text>
          </g>
        ))}
        <text x={padL - 8} y={padT - 6} fill="var(--text-3)" fontSize="10" textAnchor="end">dBm</text>
        <line x1={padL} x2={padL + pw} y1={base + 0.5} y2={base + 0.5} stroke="var(--line-strong)" />
        {R.ticks.map((t) => (
          <text key={t} x={X(t)} y={height - 7} fill="var(--text-3)" fontSize="10" textAnchor="middle" className="num">{t}</text>
        ))}
        {band === '5' && (
          <g>
            <rect x={X(50)} y={padT} width={X(146) - X(50)} height={ph} fill="var(--info)" opacity={0.04} />
            <text x={(X(50) + X(146)) / 2} y={padT + 10} fill="var(--text-3)" fontSize="10" textAnchor="middle">DFS channels (radar may force a switch)</text>
          </g>
        )}
        {best != null && (
          <g>
            <line x1={X(best)} x2={X(best)} y1={padT + 14} y2={base} stroke="var(--good)" strokeDasharray="3 3" />
            <text x={X(best)} y={padT + 26 + (band === '5' ? 10 : 0)} fill="var(--good)" fontSize="11" fontWeight="600" textAnchor="middle">Best: {best}</text>
          </g>
        )}
        {list.map((n, i) => {
          const c = center(n);
          const x0 = X(c - half(n));
          const x1 = X(c + half(n));
          const y = Y(n.rssiDbm);
          const k = (x1 - x0) * 0.22;
          const d = `M${x0} ${base} C${x0 + k * 0.4} ${y} ${x0 + k} ${y} ${x0 + k * 1.6} ${y} L${x1 - k * 1.6} ${y} C${x1 - k} ${y} ${x1 - k * 0.4} ${y} ${x1} ${base}`;
          const showLabel = n.isCurrent || n.rssiDbm > -74;
          return (
            <g key={`${n.bssid ?? i}-${n.channel}`}>
              <path d={d} fill={n.isCurrent ? 'var(--accent)' : 'var(--text-3)'} opacity={n.isCurrent ? 0.12 : 0.05} />
              <path d={d} fill="none" stroke={n.isCurrent ? 'var(--accent)' : 'var(--text-3)'} strokeWidth={n.isCurrent ? 1.75 : 1.25} opacity={n.isCurrent ? 1 : 0.75} />
              {showLabel && (
                <text x={X(c)} y={y - 6} fill={n.isCurrent ? 'var(--accent)' : 'var(--text-2)'} fontSize="11" textAnchor="middle" fontWeight={n.isCurrent ? 600 : 400}>
                  {n.ssid ?? (n.isCurrent ? 'Your network' : 'Hidden name')}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
