import { create } from 'zustand';
import type { CheckKind, CheckOptions, CheckProgress, CheckReport, Environment, Incident, RegionId, Settings, StageId } from './types';
import { api, errorMessage, events } from './api';
import { backend, activeIncident } from './backend';
import { checkLive } from './live';
import { updater, notify } from './platform';

// ---------------------------------------------------------------- toasts
export interface Toast { id: number; kind: 'info' | 'good' | 'bad'; text: string; action?: { label: string; run: () => void } }
interface ToastState { toasts: Toast[]; push(t: Omit<Toast, 'id'>): void; dismiss(id: number): void }
let toastId = 0;
export const useToasts = create<ToastState>((set, get) => ({
  toasts: [],
  push(t) {
    const id = ++toastId;
    set({ toasts: [...get().toasts.slice(-3), { ...t, id }] });
    setTimeout(() => get().dismiss(id), t.action ? 7000 : 4200);
  },
  dismiss(id) {
    set({ toasts: get().toasts.filter((x) => x.id !== id) });
  },
}));
export const toast = (text: string, kind: Toast['kind'] = 'info', action?: Toast['action']) =>
  useToasts.getState().push({ text, kind, action });

// ---------------------------------------------------------------- app (env + settings)
interface AppState {
  env: Environment | null;
  settings: Settings | null;
  ready: boolean;
  error: string | null;
  init(): Promise<void>;
  update(patch: Partial<Settings>): Promise<void>;
  refreshEnv(): Promise<Environment | null>;
}
export const useApp = create<AppState>((set, get) => ({
  env: null,
  settings: null,
  ready: false,
  error: null,
  async init() {
    try {
      const [env, settings] = await Promise.all([api.getEnvironment(), api.getSettings()]);
      set({ env, settings, ready: true });
    } catch (e) {
      set({ error: errorMessage(e), ready: true });
    }
  },
  async update(patch) {
    const prev = get().settings;
    if (prev) set({ settings: { ...prev, ...patch } });
    try {
      const s = await api.setSettings(patch);
      set({ settings: s });
    } catch (e) {
      if (prev) set({ settings: prev });
      toast(`Could not save: ${errorMessage(e)}`, 'bad');
    }
  },
  async refreshEnv() {
    try {
      const env = await api.getEnvironment();
      set({ env });
      return env;
    } catch {
      return null;
    }
  },
}));
export const useSettings = () => useApp((s) => s.settings);

// ---------------------------------------------------------------- check
export const STAGE_LABEL: Record<StageId, string> = {
  link: 'Cable and link',
  router: 'Your router',
  stability: 'Internet stability',
  servers: 'Game regions',
  load: 'Ping under load',
  route: 'Route to the server',
  network: 'Network details',
  phone: 'Phone',
  wifi: 'Wi-Fi around you',
  done: 'Done',
};
export const SERIES_LABEL: Record<string, string> = {
  router: 'Your router', internet: 'Cloudflare', 'load-idle': 'Idle', 'load-down': 'While downloading', 'load-up': 'While uploading',
  me: 'Middle East', asia: 'Asia', eu: 'Europe', krjp: 'KRJP', na: 'North America', sa: 'South America', af: 'Africa',
};

function plannedStages(kind: CheckKind, o: CheckOptions): StageId[] {
  const s: StageId[] = ['link', 'router', 'stability', 'servers'];
  if (kind === 'quick') return s;
  if (o.includeLoad) s.push('load');
  if (o.includeRoute) s.push('route');
  s.push('network');
  if (o.includeWifi) s.push('wifi');
  return s;
}

interface CheckState {
  phase: 'idle' | 'running' | 'done' | 'error';
  kind: CheckKind;
  checkId: string | null;
  progress: CheckProgress | null;
  stages: StageId[];
  report: CheckReport | null;
  error: string | null;
  startedAt: number;
  setKind(k: CheckKind): void;
  start(kind?: CheckKind): Promise<void>;
  cancel(): Promise<void>;
  show(r: CheckReport): void;
  reset(): void;
}

let subscribed = false;
export const useCheck = create<CheckState>((set, get) => {
  const ensureSubscribed = () => {
    if (subscribed) return;
    subscribed = true;
    events.onCheckProgress((p) => {
      if (get().phase !== 'running' || (get().checkId && p.checkId !== get().checkId)) return;
      const stages = get().stages.includes(p.stage) || p.stage === 'done' ? get().stages : [...get().stages, p.stage];
      set({ progress: p, stages });
    });
    events.onCheckSample((s) => {
      if (get().phase !== 'running') return;
      checkLive.label = SERIES_LABEL[s.series] ?? s.series;
      checkLive.push(s.rttMs, s.series);
    });
    events.onCheckDone((r) => {
      if (get().phase !== 'running' || (get().checkId && r.id !== get().checkId)) return;
      set({ phase: 'done', report: r, checkId: r.id });
      if (document.hidden) void notify('Check finished', `Score ${r.score}. ${r.issues[0]?.title ?? ''}`);
    });
    events.onCheckError((e) => {
      if (get().checkId && e.checkId !== get().checkId) return;
      set({ phase: 'error', error: e.message });
    });
  };
  return {
    phase: 'idle',
    kind: 'full',
    checkId: null,
    progress: null,
    stages: [],
    report: null,
    error: null,
    startedAt: 0,
    setKind(k) {
      set({ kind: k });
    },
    async start(kind) {
      ensureSubscribed();
      if (get().phase === 'running') return;
      const k = kind ?? get().kind;
      const app = useApp.getState();
      const s = app.settings;
      const region: RegionId = s?.gameRegion ?? 'me';
      const regionIds = Array.from(new Set<RegionId>([region, 'me', 'asia', 'eu', ...(k === 'deep' ? (['krjp', 'na', 'sa', 'af'] as RegionId[]) : [])]));
      const options: CheckOptions = {
        kind: k,
        regionIds,
        includeLoad: k !== 'quick',
        includeRoute: k !== 'quick',
        includeWifi: k !== 'quick' && !!app.env?.hasWifiRadio,
        dataSaver: s?.dataSaver ?? false,
      };
      checkLive.clear();
      set({ phase: 'running', kind: k, progress: null, report: null, error: null, stages: plannedStages(k, options), startedAt: Date.now() });
      try {
        const { checkId } = await api.startCheck(options);
        set({ checkId });
      } catch (e) {
        set({ phase: 'error', error: errorMessage(e) });
      }
    },
    async cancel() {
      const id = get().checkId;
      set({ phase: 'idle', checkId: null, progress: null });
      if (id) await api.cancelCheck(id).catch(() => undefined);
    },
    show(r) {
      ensureSubscribed();
      set({ phase: 'done', report: r, checkId: r.id, kind: r.kind });
    },
    reset() {
      set({ phase: 'idle', progress: null, error: null });
    },
  };
});

// ---------------------------------------------------------------- incidents
interface IncidentState { incident: Incident | null; dismissed: string | null; load(): Promise<void>; dismiss(): void }
export const useIncident = create<IncidentState>((set, get) => ({
  incident: null,
  dismissed: sessionStorage.getItem('mr.incident.dismissed'),
  async load() {
    try {
      const r = await backend.incidents();
      const s = useApp.getState().settings;
      set({ incident: activeIncident(r, s?.ispOverride ?? 'ptcl', s?.gameRegion ?? 'me') });
    } catch {
      /* keep the last value */
    }
  },
  dismiss() {
    const id = get().incident?.id ?? null;
    if (id) sessionStorage.setItem('mr.incident.dismissed', id);
    set({ dismissed: id });
  },
}));

// ---------------------------------------------------------------- updater
export type UpdateStatus = 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'ready' | 'error';
interface UpdaterState {
  status: UpdateStatus; version: string | null; notes: string; pct: number; error: string | null; checkedAt: number | null;
  check(manual: boolean): Promise<void>;
  download(): Promise<void>;
  restart(): Promise<void>;
}
export const useUpdater = create<UpdaterState>((set, get) => ({
  status: 'idle',
  version: null,
  notes: '',
  pct: 0,
  error: null,
  checkedAt: null,
  async check(manual) {
    const st = get().status;
    if (st === 'checking' || st === 'downloading' || st === 'ready') return;
    set({ status: 'checking', error: null });
    try {
      const u = await updater.check();
      set({ checkedAt: Date.now() });
      if (!u) {
        set({ status: 'up-to-date' });
        return;
      }
      set({ status: 'available', version: u.version, notes: u.notes });
      const auto = useApp.getState().settings?.autoUpdate ?? true;
      if (manual || auto) await get().download();
    } catch (e) {
      set({ status: manual ? 'error' : 'idle', error: errorMessage(e) });
    }
  },
  async download() {
    set({ status: 'downloading', pct: 0 });
    try {
      await updater.download((pct) => set({ pct }));
      set({ status: 'ready', pct: 100 });
    } catch (e) {
      set({ status: 'error', error: errorMessage(e) });
    }
  },
  async restart() {
    try {
      await updater.installAndRestart();
    } catch (e) {
      set({ status: 'error', error: errorMessage(e) });
    }
  },
}));
