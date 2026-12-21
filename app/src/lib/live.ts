// Mutable ring buffers for live samples. Charts read these every animation frame, so live
// data never goes through React state (no re-render per sample).
export interface LivePoint { at: number; v: number | null; series: string }

export class LiveBuffer {
  points: LivePoint[] = [];
  label = '';
  version = 0;
  constructor(private max = 3000) {}
  push(v: number | null, series: string, at = performance.now()) {
    this.points.push({ at, v, series });
    if (this.points.length > this.max) this.points.splice(0, this.points.length - this.max);
    this.version++;
  }
  clear() {
    this.points = [];
    this.version++;
  }
  last(): LivePoint | undefined {
    return this.points[this.points.length - 1];
  }
  values(series?: string, n = Infinity): number[] {
    const out: number[] = [];
    for (let i = this.points.length - 1; i >= 0 && out.length < n; i--) {
      const p = this.points[i];
      if (p.v != null && (!series || p.series === series)) out.push(p.v);
    }
    return out.reverse();
  }
}

export const checkLive = new LiveBuffer();
export const monitorLive = new LiveBuffer(4000);
export const phoneLive = new LiveBuffer();
