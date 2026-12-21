import { useEffect, useRef } from 'react';
import type { LiveBuffer } from '../../lib/live';
import { useApp } from '../../lib/store';

interface Props {
  buffer: LiveBuffer;
  windowMs?: number;
  height?: number;
  minY?: number;
  /** Faint dashed guide lines with a direct label, e.g. [{ v: 100, label: 'Bad above 100' }]. */
  guides?: { v: number; label: string }[];
  /** Show series name when the series changes (check stages). */
  seriesLabels?: Record<string, string>;
  ariaLabel: string;
}

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function niceStep(max: number): number {
  const raw = max / 4;
  const p = 10 ** Math.floor(Math.log10(raw));
  const n = raw / p;
  return (n < 1.5 ? 1 : n < 3.5 ? 2 : n < 7.5 ? 5 : 10) * p;
}

/** Live ping line scrolling right-to-left on a canvas (60 fps; 2 Hz in light mode). */
export function LiveChart({ buffer, windowMs = 12000, height = 220, minY = 20, guides = [], seriesLabels, ariaLabel }: Props) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const light = useApp((s) => !!s.settings?.lightMode);

  useEffect(() => {
    const cv = canvas.current!;
    const box = wrap.current!;
    const ctx = cv.getContext('2d')!;
    const col = {
      accent: cssVar('--accent'), grid: cssVar('--line'), text: cssVar('--text-3'), text2: cssVar('--text-2'),
      bad: cssVar('--bad'), okay: cssVar('--okay'), bg: cssVar('--bg-2'),
    };
    let w = 0;
    let h = 0;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const resize = () => {
      w = box.clientWidth;
      h = box.clientHeight;
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
      cv.style.width = `${w}px`;
      cv.style.height = `${h}px`;
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(box);

    let yMax = minY;
    let raf = 0;
    let timer = 0;
    const padR = 44;
    const padT = 18;
    const padB = 8;

    const draw = () => {
      const now = performance.now();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const plotW = w - padR;
      const plotH = h - padT - padB;
      const t0 = now - windowMs;
      const pts = buffer.points;
      let first = pts.length;
      for (let i = pts.length - 1; i >= 0; i--) {
        if (pts[i].at < t0 - 400) break;
        first = i;
      }
      let vmax = minY;
      for (let i = first; i < pts.length; i++) {
        const v = pts[i].v;
        if (v != null && v > vmax) vmax = v;
      }
      const target = Math.max(minY, vmax * 1.18);
      yMax += (target - yMax) * (light ? 1 : 0.08);
      const step = niceStep(yMax);
      const y = (v: number) => padT + plotH - (Math.min(v, yMax) / yMax) * plotH;
      const x = (at: number) => plotW - ((now - at) / windowMs) * plotW;

      // grid + right-hand labels
      ctx.lineWidth = 1;
      ctx.font = '10px ' + cssVar('--font-ui');
      ctx.textBaseline = 'middle';
      for (let g = 0; g <= yMax; g += step) {
        const yy = Math.round(y(g)) + 0.5;
        ctx.strokeStyle = col.grid;
        ctx.beginPath();
        ctx.moveTo(0, yy);
        ctx.lineTo(plotW, yy);
        ctx.stroke();
        ctx.fillStyle = col.text;
        ctx.fillText(`${Math.round(g)}`, plotW + 8, yy);
      }
      ctx.fillText('ms', plotW + 8, padT - 10);
      for (const gd of guides) {
        if (gd.v > yMax) continue;
        const yy = Math.round(y(gd.v)) + 0.5;
        ctx.setLineDash([3, 4]);
        ctx.strokeStyle = col.okay;
        ctx.globalAlpha = 0.5;
        ctx.beginPath();
        ctx.moveTo(0, yy);
        ctx.lineTo(plotW, yy);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 0.9;
        ctx.fillStyle = col.okay;
        ctx.textBaseline = 'bottom';
        ctx.fillText(gd.label, 6, yy - 3);
        ctx.textBaseline = 'middle';
        ctx.globalAlpha = 1;
      }

      // series dividers
      if (seriesLabels) {
        let prev = '';
        ctx.textBaseline = 'top';
        for (let i = first; i < pts.length; i++) {
          const p = pts[i];
          if (p.series !== prev) {
            const xx = Math.round(x(p.at)) + 0.5;
            if (prev && xx > 0) {
              ctx.strokeStyle = col.grid;
              ctx.beginPath();
              ctx.moveTo(xx, padT - 6);
              ctx.lineTo(xx, h - padB);
              ctx.stroke();
            }
            const text = seriesLabels[p.series] ?? p.series;
            const tw = ctx.measureText(text).width;
            if (xx > -tw) {
              ctx.fillStyle = col.text2;
              ctx.fillText(text, Math.min(plotW - tw - 4, Math.max(4, xx + 6)), 2);
            }
            prev = p.series;
          }
        }
        ctx.textBaseline = 'middle';
      }

      // the line
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, plotW, h);
      ctx.clip();
      ctx.lineWidth = 1.5;
      ctx.lineJoin = 'round';
      ctx.strokeStyle = col.accent;
      ctx.beginPath();
      let pen = false;
      let lastSeries = '';
      for (let i = first; i < pts.length; i++) {
        const p = pts[i];
        if (p.v == null || p.series !== lastSeries) {
          pen = false;
          lastSeries = p.series;
          if (p.v == null) {
            ctx.stroke();
            ctx.fillStyle = col.bad;
            ctx.fillRect(x(p.at) - 1, h - padB - 6, 2, 6);
            ctx.beginPath();
            continue;
          }
        }
        const xx = x(p.at);
        const yy = y(p.v);
        if (!pen) {
          ctx.moveTo(xx, yy);
          pen = true;
        } else ctx.lineTo(xx, yy);
      }
      ctx.stroke();
      ctx.restore();

      // head dot
      const last = pts[pts.length - 1];
      if (last && last.v != null && now - last.at < 2500) {
        const xx = Math.min(plotW, x(last.at));
        ctx.fillStyle = col.accent;
        ctx.beginPath();
        ctx.arc(xx, y(last.v), 3, 0, Math.PI * 2);
        ctx.fill();
      }
    };

    if (light) {
      draw();
      timer = window.setInterval(draw, 500);
    } else {
      const loop = () => {
        draw();
        raf = requestAnimationFrame(loop);
      };
      raf = requestAnimationFrame(loop);
    }
    return () => {
      cancelAnimationFrame(raf);
      clearInterval(timer);
      ro.disconnect();
    };
  }, [buffer, windowMs, minY, light, guides, seriesLabels]);

  return (
    <div ref={wrap} style={{ height, position: 'relative' }} role="img" aria-label={ariaLabel}>
      <canvas ref={canvas} />
    </div>
  );
}
