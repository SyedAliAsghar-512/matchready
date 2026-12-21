import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Level } from '../../lib/types';
import { scoreLevel } from '../../lib/format';
import { useApp } from '../../lib/store';

export { LiveChart } from './LiveChart';
export { ChannelChart } from './ChannelChart';

const LEVEL_VAR: Record<Level, string> = { good: 'var(--good)', okay: 'var(--okay)', bad: 'var(--bad)', info: 'var(--text-3)' };

/** Thin SVG sparkline. Nulls (lost probes) break the line and show a red tick. */
export function Sparkline({
  values, width = 120, height = 28, color = 'var(--accent)', min, max, strokeWidth = 1.5, fill = false, ariaLabel, fluid = false,
}: { values: (number | null)[]; width?: number; height?: number; color?: string; min?: number; max?: number; strokeWidth?: number; fill?: boolean; ariaLabel?: string; fluid?: boolean }) {
  const { d, area, ticks } = useMemo(() => {
    const ok = values.filter((v): v is number => v != null);
    if (ok.length < 2) return { d: '', area: '', ticks: [] as number[] };
    const lo = min ?? Math.min(...ok) * 0.9;
    const hi = max ?? Math.max(...ok) * 1.05;
    const span = Math.max(1, hi - lo);
    const n = values.length;
    const xs = (i: number) => (i / (n - 1)) * width;
    const ys = (v: number) => height - 1 - ((Math.min(hi, Math.max(lo, v)) - lo) / span) * (height - 2);
    let path = '';
    let pen = false;
    const t: number[] = [];
    values.forEach((v, i) => {
      if (v == null) {
        pen = false;
        t.push(xs(i));
        return;
      }
      path += `${pen ? 'L' : 'M'}${xs(i).toFixed(1)} ${ys(v).toFixed(1)}`;
      pen = true;
    });
    const firstIdx = values.findIndex((v) => v != null);
    const lastIdx = values.length - 1 - [...values].reverse().findIndex((v) => v != null);
    const a = fill ? `${path}L${xs(lastIdx).toFixed(1)} ${height}L${xs(firstIdx).toFixed(1)} ${height}Z` : '';
    return { d: path, area: a, ticks: t };
  }, [values, width, height, min, max, fill]);
  return (
    <svg width={fluid ? '100%' : width} height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio={fluid ? 'none' : undefined} role="img" aria-label={ariaLabel ?? 'Ping trend'} style={{ overflow: 'visible' }}>
      {area && <path d={area} fill={color} opacity={0.08} />}
      <path d={d} fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      {ticks.map((x, i) => (
        <rect key={i} x={x - 0.75} y={height - 5} width={1.5} height={5} fill="var(--bad)" />
      ))}
    </svg>
  );
}

/** Score ring: fills 0 → score over 1.2 s (ease-out), number counts up in sync, colour by threshold. */
export function ScoreRing({ score, size = 168, stroke = 8, label = 'Match readiness', animate = true }: { score: number; size?: number; stroke?: number; label?: string; animate?: boolean }) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const arc = useRef<SVGCircleElement>(null);
  const num = useRef<HTMLSpanElement>(null);
  const reduce = useApp((s) => !!s.settings?.reduceMotion || !!s.settings?.lightMode);
  useEffect(() => {
    const el = arc.current!;
    const n = num.current!;
    const set = (v: number) => {
      el.style.strokeDashoffset = String(c * (1 - v / 100));
      el.style.stroke = `var(--${scoreLevel(v) === 'good' ? 'good' : scoreLevel(v) === 'okay' ? 'okay' : 'bad'})`;
      n.textContent = String(Math.round(v));
    };
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!animate || reduce || mq) {
      set(score);
      return;
    }
    const t0 = performance.now();
    const D = 1200;
    let raf = 0;
    const tick = () => {
      const p = Math.min(1, (performance.now() - t0) / D);
      const e = 1 - Math.pow(1 - p, 3);
      set(score * e);
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    set(0);
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [score, c, animate, reduce]);
  return (
    <div className="score-ring" style={{ width: size, height: size, position: 'relative' }} role="img" aria-label={`${label}: ${score} out of 100`}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} style={{ transform: 'rotate(-90deg)' }}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--bg-4)" strokeWidth={stroke} />
        <circle ref={arc} cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c} />
      </svg>
      <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', textAlign: 'center' }}>
        <div>
          <span ref={num} className="big-num num" style={{ fontSize: size * 0.3, display: 'block' }}>0</span>
          <span className="dim" style={{ fontSize: 11, letterSpacing: '0.06em', textTransform: 'uppercase', fontWeight: 600 }}>of 100</span>
        </div>
      </div>
    </div>
  );
}

export function MiniScore({ score, size = 36 }: { score: number; size?: number }) {
  const stroke = 3;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const lv = scoreLevel(score);
  return (
    <div style={{ width: size, height: size, position: 'relative', flex: 'none' }} role="img" aria-label={`Score ${score}`}>
      <svg width={size} height={size} style={{ transform: 'rotate(-90deg)' }}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--bg-4)" strokeWidth={stroke} />
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={LEVEL_VAR[lv]} strokeWidth={stroke} strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c * (1 - score / 100)} />
      </svg>
      <span className="num" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', fontSize: size * 0.34, fontWeight: 600 }}>{score}</span>
    </div>
  );
}

/** Countdown ring for the guided restart. */
export function CountdownRing({ total, left, size = 120, children }: { total: number; left: number; size?: number; children?: ReactNode }) {
  const stroke = 4;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  return (
    <div style={{ width: size, height: size, position: 'relative' }} role="timer" aria-label={`${left} seconds left`}>
      <svg width={size} height={size} style={{ transform: 'rotate(-90deg)' }}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--bg-4)" strokeWidth={stroke} />
        <circle
          cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--accent)" strokeWidth={stroke} strokeLinecap="round"
          strokeDasharray={c} strokeDashoffset={c * (1 - left / Math.max(1, total))} style={{ transition: 'stroke-dashoffset 1s linear' }}
        />
      </svg>
      <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', textAlign: 'center' }}>{children}</div>
    </div>
  );
}

export interface LinePoint { x: number; y: number | null }
/** Static SVG line chart with hover read-out, direct-labelled guides and optional spike markers. */
export function LineChart({
  series, height = 200, guides = [], markers = [], xFormat, yUnit = 'ms', yMin = 0, yMaxHint, ariaLabel,
}: {
  series: { id: string; label?: string; points: LinePoint[]; color?: string; dashed?: boolean }[];
  height?: number; guides?: { y: number; label: string; color?: string }[]; markers?: { x: number; label: string }[];
  xFormat: (x: number) => string; yUnit?: string; yMin?: number; yMaxHint?: number; ariaLabel: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(600);
  const [hover, setHover] = useState<number | null>(null);
  useEffect(() => {
    const ro = new ResizeObserver(() => box.current && setW(box.current.clientWidth));
    if (box.current) ro.observe(box.current);
    return () => ro.disconnect();
  }, []);
  const all = series.flatMap((s) => s.points);
  const xs = all.map((p) => p.x);
  const ys = all.map((p) => p.y).filter((v): v is number => v != null);
  const x0 = Math.min(...xs);
  const x1 = Math.max(...xs);
  const ymax = Math.max(yMaxHint ?? 0, ...ys, ...guides.map((g) => g.y)) * 1.12 || 1;
  const padL = 36;
  const padR = 12;
  const padT = 10;
  const padB = 22;
  const pw = Math.max(10, w - padL - padR);
  const ph = height - padT - padB;
  const X = (x: number) => padL + (x1 === x0 ? pw / 2 : ((x - x0) / (x1 - x0)) * pw);
  const Y = (y: number) => padT + ph - ((y - yMin) / (ymax - yMin)) * ph;
  const step = (() => {
    const raw = ymax / 4;
    const p = 10 ** Math.floor(Math.log10(raw));
    const n = raw / p;
    return (n < 1.5 ? 1 : n < 3.5 ? 2 : n < 7.5 ? 5 : 10) * p;
  })();
  const grid: number[] = [];
  for (let g = yMin; g <= ymax; g += step) grid.push(g);
  const xTicks = 5;
  const hoverPts = hover == null ? [] : series.map((s) => {
    let best: LinePoint | null = null;
    for (const p of s.points) if (!best || Math.abs(p.x - hover) < Math.abs(best.x - hover)) best = p;
    return { s, p: best };
  });
  const path = (pts: LinePoint[]) => {
    let d = '';
    let pen = false;
    for (const p of pts) {
      if (p.y == null) {
        pen = false;
        continue;
      }
      d += `${pen ? 'L' : 'M'}${X(p.x).toFixed(1)} ${Y(p.y).toFixed(1)}`;
      pen = true;
    }
    return d;
  };
  return (
    <div ref={box} style={{ position: 'relative' }}>
      <svg
        width={w} height={height} role="img" aria-label={ariaLabel}
        onMouseMove={(e) => {
          const rect = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
          const px = e.clientX - rect.left;
          if (px < padL || px > padL + pw) return setHover(null);
          setHover(x0 + ((px - padL) / pw) * (x1 - x0));
        }}
        onMouseLeave={() => setHover(null)}
      >
        {grid.map((g) => (
          <g key={g}>
            <line x1={padL} x2={padL + pw} y1={Y(g) + 0.5} y2={Y(g) + 0.5} stroke="var(--line)" />
            <text x={padL - 8} y={Y(g)} fill="var(--text-3)" fontSize="10" textAnchor="end" dominantBaseline="middle" className="num">{Math.round(g)}</text>
          </g>
        ))}
        <text x={padL - 8} y={padT - 2} fill="var(--text-3)" fontSize="10" textAnchor="end">{yUnit}</text>
        {Array.from({ length: xTicks }, (_, i) => x0 + ((x1 - x0) * i) / (xTicks - 1)).map((x, i) => (
          <text key={i} x={X(x)} y={height - 6} fill="var(--text-3)" fontSize="10" textAnchor={i === 0 ? 'start' : i === xTicks - 1 ? 'end' : 'middle'}>{xFormat(x)}</text>
        ))}
        {guides.map((g) => (
          <g key={g.label}>
            <line x1={padL} x2={padL + pw} y1={Y(g.y)} y2={Y(g.y)} stroke={g.color ?? 'var(--okay)'} strokeDasharray="3 4" opacity={0.55} />
            <text x={padL + pw} y={Y(g.y) - 5} fill={g.color ?? 'var(--okay)'} fontSize="10" textAnchor="end">{g.label}</text>
          </g>
        ))}
        {markers.map((m, i) => (
          <g key={i}>
            <line x1={X(m.x)} x2={X(m.x)} y1={padT} y2={padT + ph} stroke="var(--bad)" opacity={0.35} />
            <circle cx={X(m.x)} cy={padT + 3} r={3} fill="var(--bad)" />
          </g>
        ))}
        {series.map((s) => (
          <path key={s.id} d={path(s.points)} fill="none" stroke={s.color ?? 'var(--accent)'} strokeWidth={1.5} strokeDasharray={s.dashed ? '4 4' : undefined} strokeLinejoin="round" />
        ))}
        {hover != null && (
          <line x1={X(hover)} x2={X(hover)} y1={padT} y2={padT + ph} stroke="var(--line-strong)" />
        )}
        {hoverPts.map(({ s, p }) => p && p.y != null && <circle key={s.id} cx={X(p.x)} cy={Y(p.y)} r={3} fill={s.color ?? 'var(--accent)'} />)}
      </svg>
      {hover != null && hoverPts.length > 0 && hoverPts[0].p && (
        <div className="chart-tip" style={{ left: Math.min(w - 160, Math.max(0, X(hoverPts[0].p.x) + 10)) }}>
          <div className="dim small">{xFormat(hoverPts[0].p.x)}</div>
          {hoverPts.map(({ s, p }) => (
            <div key={s.id} className="row small">
              <i className="dot" style={{ background: s.color ?? 'var(--accent)' }} />
              <span className="muted">{s.label ?? s.id}</span>
              <span className="spacer" />
              <span className="num">{p?.y == null ? '–' : Math.round(p.y)}</span>
              <span className="dim">{yUnit}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Hour × weekday heatmap; higher `good` values = better. */
export function Heatmap({ cells, rows, format, ariaLabel }: { cells: (number | null)[][]; rows: string[]; format: (v: number) => string; ariaLabel: string }) {
  const vals = cells.flat().filter((v): v is number => v != null);
  const lo = Math.min(...vals);
  const hi = Math.max(...vals);
  const id = useId();
  return (
    <div className="heatmap" role="img" aria-label={ariaLabel} aria-describedby={id}>
      <div className="heatmap-grid" style={{ gridTemplateColumns: `36px repeat(24, minmax(0, 1fr))` }}>
        {cells.map((row, ri) => (
          <div key={ri} style={{ display: 'contents' }}>
            <span className="heatmap-row dim small">{rows[ri]}</span>
            {row.map((v, h) => {
              const t = v == null || hi === lo ? 0 : (v - lo) / (hi - lo);
              return (
                <span
                  key={h}
                  className="heatmap-cell"
                  title={v == null ? `${rows[ri]} ${h}:00 — no checks` : `${rows[ri]} ${h}:00 — ${format(v)}`}
                  style={{ background: v == null ? 'var(--bg-3)' : `rgba(46, 230, 214, ${0.08 + t * 0.78})` }}
                />
              );
            })}
          </div>
        ))}
        <span />
        {Array.from({ length: 24 }, (_, h) => (
          <span key={h} className="heatmap-hour dim">{h % 3 === 0 ? (h === 0 ? '12a' : h === 12 ? '12p' : h > 12 ? `${h - 12}p` : `${h}a`) : ''}</span>
        ))}
      </div>
      <div id={id} className="row small dim mt-12" style={{ gap: 6 }}>
        <span>Worse</span>
        {[0.1, 0.3, 0.5, 0.7, 0.86].map((a) => (
          <span key={a} className="heatmap-cell" style={{ width: 14, height: 10, background: `rgba(46, 230, 214, ${a})` }} />
        ))}
        <span>Better</span>
        <span className="heatmap-cell" style={{ width: 14, height: 10, marginLeft: 12, background: 'var(--bg-3)' }} />
        <span>No checks</span>
      </div>
    </div>
  );
}

/** Semicircle gauge (Wi-Fi signal). */
export function Gauge({ value, min, max, level, label, unit, size = 180 }: { value: number; min: number; max: number; level: Level; label: string; unit: string; size?: number }) {
  const r = size / 2 - 10;
  const cx = size / 2;
  const cy = size / 2 + 4;
  const t = Math.max(0, Math.min(1, (value - min) / (max - min)));
  const arc = (a0: number, a1: number) => {
    const p = (a: number) => [cx + r * Math.cos(Math.PI * (1 - a)), cy - r * Math.sin(Math.PI * (1 - a))];
    const [x0, y0] = p(a0);
    const [x1, y1] = p(a1);
    return `M${x0} ${y0} A${r} ${r} 0 0 1 ${x1} ${y1}`;
  };
  return (
    <div style={{ width: size, position: 'relative' }} role="img" aria-label={`${label}: ${value} ${unit}`}>
      <svg width={size} height={size / 2 + 14}>
        <path d={arc(0, 1)} stroke="var(--bg-4)" strokeWidth={8} fill="none" strokeLinecap="round" />
        <path d={arc(0, Math.max(0.02, t))} stroke={LEVEL_VAR[level]} strokeWidth={8} fill="none" strokeLinecap="round" />
      </svg>
      <div style={{ position: 'absolute', left: 0, right: 0, bottom: 2, textAlign: 'center' }}>
        <span className="big-num num" style={{ fontSize: 28 }}>{value}</span>
        <span className="unit" style={{ fontSize: 13 }}>{unit}</span>
      </div>
    </div>
  );
}

/** Horizontal bars with a direct value label (rankings, comparisons). */
export function HBars({ rows, unit = 'ms', max }: { rows: { label: ReactNode; value: number; highlight?: boolean; sub?: ReactNode }[]; unit?: string; max?: number }) {
  const m = max ?? Math.max(...rows.map((r) => r.value)) * 1.08;
  return (
    <div className="hbars">
      {rows.map((r, i) => (
        <div key={i} className={`hbar${r.highlight ? ' hl' : ''}`}>
          <span className="hbar-label">{r.label}{r.sub && <span className="dim small" style={{ marginLeft: 6 }}>{r.sub}</span>}</span>
          <span className="hbar-track"><i style={{ width: `${(r.value / m) * 100}%` }} /></span>
          <span className="num hbar-v">{Math.round(r.value)}<span className="unit">{unit}</span></span>
        </div>
      ))}
    </div>
  );
}
