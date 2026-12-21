// The ONLY place the UI talks to the Rust core (shared/contracts/commands.md).
// Inside Tauri: invoke/listen. In a normal browser (previews, Playwright): ./mock, loaded lazily
// so the mock code is never even fetched when running inside Tauri.
import type {
  AppNetUse, BufferbloatResult, CaptureResult, CheckOptions, CheckProgress, CheckReport, Environment,
  GamePingReading, Hop, LanDevice, LatencyStats, LiveSample, PhoneSession, PhoneTestResult, ProbeMethod,
  RegionId, RegionPing, RouteTrace, RouterInfo, BusyInfo, ServerPing, Settings, WifiScan, ConnectionSetup,
} from './types';
import type {
  AppError, CaptureInterface, CaptureMode, CaptureReceived, CaptureStatus, CheckErrorEvent, HistoryItem, MonitorResult,
  MyServer, NetworkInfoBundle, PhoneMode, ReportOptions, ShareOutcome, SharingResult, SpeedResult,
} from './extra-types';

export const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

export class ApiError extends Error {
  code: string;
  constructor(e: AppError) {
    super(e.message);
    this.code = e.code;
  }
}

type MockModule = typeof import('./mock');
let mockPromise: Promise<MockModule> | null = null;
function mock(): Promise<MockModule> {
  if (isTauri) throw new Error('mock requested inside Tauri');
  if (!mockPromise) mockPromise = import('./mock');
  return mockPromise;
}

function toApiError(e: unknown): ApiError {
  if (e instanceof ApiError) return e;
  if (e && typeof e === 'object' && 'code' in e && 'message' in e) {
    return new ApiError(e as AppError);
  }
  return new ApiError({ code: 'unknown', message: e instanceof Error ? e.message : String(e) });
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    if (isTauri) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<T>(cmd, args);
    }
    return (await (await mock()).invoke(cmd, args ?? {})) as T;
  } catch (e) {
    throw toApiError(e);
  }
}

/** Subscribe to a Tauri event (or mock event). Returns a synchronous unsubscribe. */
function on<T>(name: string, cb: (payload: T) => void): () => void {
  let un: (() => void) | null = null;
  let dead = false;
  const p: Promise<() => void> = isTauri
    ? import('@tauri-apps/api/event').then(({ listen }) => listen<T>(name, (e) => cb(e.payload)))
    : mock().then((m) => m.bus.on(name, (x) => cb(x as T)));
  p.then((u) => {
    if (dead) u();
    else un = u;
  }).catch(() => undefined);
  return () => {
    dead = true;
    un?.();
  };
}

export const api = {
  // environment & settings
  getEnvironment: () => call<Environment>('get_environment'),
  getSettings: () => call<Settings>('get_settings'),
  setSettings: (patch: Partial<Settings>) => call<Settings>('set_settings', { patch }),
  deleteMyData: () => call<void>('delete_my_data'),

  // checks
  startCheck: (options: CheckOptions) => call<{ checkId: string }>('start_check', { options }),
  cancelCheck: (checkId: string) => call<void>('cancel_check', { checkId }),
  getCheck: (checkId: string) => call<CheckReport>('get_check', { checkId }),

  // individual tools
  ping: (target: string, count: number, intervalMs: number, method?: ProbeMethod) =>
    call<LatencyStats>('ping', { target, count, intervalMs, method }),
  traceRoute: (target: string) => call<RouteTrace>('trace_route', { target }),
  regionPings: (regionIds: RegionId[]) => call<RegionPing[]>('region_pings', { regionIds }),
  runBufferbloat: (dataSaver: boolean) => call<BufferbloatResult>('run_bufferbloat', { dataSaver }),
  getWifi: () => call<WifiScan>('get_wifi'),
  requestLocation: () => call<{ granted: boolean }>('request_location'),
  getNetworkInfo: () => call<NetworkInfoBundle>('get_network_info'),
  getRouterInfo: () => call<RouterInfo>('get_router_info'),
  getBusy: () => call<BusyInfo>('get_busy'),
  getLanDevices: () => call<LanDevice[]>('get_lan_devices'),
  getPcApps: () => call<AppNetUse[]>('get_pc_apps'),
  speedTest: (seconds: number, direction: 'down' | 'up') => call<SpeedResult>('speed_test', { seconds, direction }),

  // live monitor
  monitorStart: (targetIp: string, label: string) => call<{ monitorId: string }>('monitor_start', { targetIp, label }),
  monitorStop: (monitorId: string) => call<MonitorResult>('monitor_stop', { monitorId }),
  showWidget: () => call<void>('show_widget'),
  hideWidget: () => call<void>('hide_widget'),

  // phone
  phoneSessionStart: (mode: PhoneMode) => call<PhoneSession>('phone_session_start', { mode }),
  phoneSessionStop: () => call<void>('phone_session_stop'),

  // game servers
  getServers: (regionId?: RegionId) => call<ServerPing[]>('get_servers', { regionId }),
  captureInterfaces: () => call<CaptureInterface[]>('capture_interfaces'),
  captureStart: (mode: CaptureMode, interfaceName: string, setup: ConnectionSetup) =>
    call<{ captureId: string }>('capture_start', { mode, interfaceName, setup }),
  captureStop: (captureId: string) => call<CaptureResult>('capture_stop', { captureId }),
  /** Analyse a .pcap / .pcapng recorded elsewhere (PCAPdroid on the phone). No admin needed. */
  captureImport: (input: { path?: string; base64?: string }, mode: CaptureMode) =>
    call<CaptureResult>('capture_import', { ...input, mode }),
  ocrImage: (input: { path?: string; base64?: string }) => call<GamePingReading>('ocr_image', input),
  readScreen: () => call<GamePingReading>('read_screen'),
  saveGameReading: (reading: GamePingReading) => call<void>('save_game_reading', { reading }),
  confirmRegions: (reading: GamePingReading) => call<CaptureResult>('confirm_regions', { reading }),
  myServers: () => call<MyServer[]>('my_servers'),
  shareMyServers: () => call<ShareOutcome[]>('share_my_servers'),
  sharingStart: (fromInterface: string, toInterface: string) =>
    call<SharingResult>('sharing_start', { fromInterface, toInterface }),
  sharingStop: (undoToken: string) => call<void>('sharing_stop', { undoToken }),

  // reports & history
  historyList: (limit?: number) => call<HistoryItem[]>('history_list', { limit }),
  historyGet: (id: string) => call<CheckReport>('history_get', { id }),
  historyDelete: (id: string) => call<void>('history_delete', { id }),
  reportBuild: (checkIds: string[], options: ReportOptions) =>
    call<{ pdfPath: string; text: string }>('report_build', { checkIds, options }),
  shareCard: (checkId: string) => call<{ pngPath: string }>('share_card', { checkId }),
  openPath: (path: string) => call<void>('open_path', { path }),
};

export const events = {
  onCheckProgress: (cb: (p: CheckProgress) => void) => on<CheckProgress>('check://progress', cb),
  onCheckSample: (cb: (s: LiveSample) => void) => on<LiveSample>('check://sample', cb),
  onCheckDone: (cb: (r: CheckReport) => void) => on<CheckReport>('check://done', cb),
  onCheckError: (cb: (e: CheckErrorEvent) => void) => on<CheckErrorEvent>('check://error', cb),
  onTraceHop: (cb: (h: Hop) => void) => on<Hop>('trace://hop', cb),
  onMonitorSample: (cb: (s: LiveSample) => void) => on<LiveSample>('monitor://sample', cb),
  onPhoneJoined: (cb: (d: { device: string }) => void) => on<{ device: string }>('phone://joined', cb),
  onPhoneSample: (cb: (s: LiveSample) => void) => on<LiveSample>('phone://sample', cb),
  onPhoneDone: (cb: (r: PhoneTestResult) => void) => on<PhoneTestResult>('phone://done', cb),
  onPhoneScreenshot: (cb: (r: GamePingReading) => void) => on<GamePingReading>('phone://screenshot', cb),
  onPhoneCaptureReceived: (cb: (r: CaptureReceived) => void) => on<CaptureReceived>('phone://capture-received', cb),
  onPhoneCapture: (cb: (r: CaptureResult) => void) => on<CaptureResult>('phone://capture', cb),
  onPhoneError: (cb: (e: AppError) => void) => on<AppError>('phone://error', cb),
  onCaptureStatus: (cb: (s: CaptureStatus) => void) => on<CaptureStatus>('capture://status', cb),
};

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}
