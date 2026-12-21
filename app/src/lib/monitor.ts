// Live Monitor state lives outside the page so it keeps running while you navigate.
import { create } from 'zustand';
import type { LatencyStats, RouteTrace } from './types';
import { api, errorMessage, events } from './api';
import { monitorLive } from './live';
import { notify } from './platform';
import { toast, useApp } from './store';

export interface MonitorTarget { ip: string; label: string; detail: string }
export interface Spike { at: number; ms: number; t: number }

interface MonitorState {
  running: boolean;
  monitorId: string | null;
  target: MonitorTarget | null;
  startedAt: number;
  spikes: Spike[];
  result: { stats: LatencyStats; route: RouteTrace | null; samples: { t: number; v: number | null }[]; target: MonitorTarget } | null;
  start(t: MonitorTarget): Promise<void>;
  stop(): Promise<void>;
  clearResult(): void;
}

let sub: (() => void) | null = null;
const samples: { t: number; v: number | null }[] = [];

export const useMonitor = create<MonitorState>((set, get) => ({
  running: false,
  monitorId: null,
  target: null,
  startedAt: 0,
  spikes: [],
  result: null,
  async start(target) {
    if (get().running) return;
    monitorLive.clear();
    samples.length = 0;
    set({ running: true, target, startedAt: Date.now(), spikes: [], result: null });
    sub?.();
    // One monitor runs at a time, so every monitor://sample belongs to it.
    sub = events.onMonitorSample((s) => {
      if (!get().running) return;
      monitorLive.push(s.rttMs, 'match');
      samples.push({ t: s.t, v: s.rttMs });
      const vals = monitorLive.values(undefined, 60);
      if (s.rttMs != null && vals.length > 10) {
        const sorted = [...vals].sort((a, b) => a - b);
        const med = sorted[sorted.length >> 1];
        if (s.rttMs > med + 30) {
          set({ spikes: [...get().spikes, { at: Date.now(), ms: s.rttMs, t: s.t }] });
          if (useApp.getState().settings?.notifications.spikes && document.hidden) void notify('Ping spike', `${s.rttMs} ms to ${target.label}`);
        }
      }
    });
    try {
      const { monitorId } = await api.monitorStart(target.ip, target.label);
      set({ monitorId });
    } catch (e) {
      sub?.();
      sub = null;
      set({ running: false });
      toast(`Could not start: ${errorMessage(e)}`, 'bad');
    }
  },
  async stop() {
    const id = get().monitorId;
    const target = get().target;
    sub?.();
    sub = null;
    set({ running: false, monitorId: null });
    if (!id || !target) return;
    try {
      const r = await api.monitorStop(id);
      set({ result: { ...r, samples: [...samples], target } });
    } catch (e) {
      toast(`Could not stop cleanly: ${errorMessage(e)}`, 'bad');
    }
  },
  clearResult() {
    set({ result: null });
  },
}));
