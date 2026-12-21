import type { GameServer } from './types';
// Types that appear in shared/contracts/commands.md and api.md but not in types.ts.
import type {
  CheckKind, Confidence, GamePingReading, Incident, LatencyStats, RegionId, RouteTrace, Verdict,
  NatInfo, IspInfo, DnsTiming, Ipv6Status, MtuResult, VpnInfo, ConnectionSetup,
} from './types';

export interface AppError { code: string; message: string }

export interface HistoryItem {
  id: string;
  kind: CheckKind;
  startedAt: string;
  score: number;
  verdict: Verdict;
  ispBrand: string;
}

export interface ReportOptions {
  hideIps: boolean;
  includeScreenshot: boolean;
  request: string;
  accountId?: string;
  fibreRxDbm?: number;
  dsl?: { snrDb: number; attenuationDb: number; crcErrors: number };
  ticket?: { number: string; openedAt: string };
}

export interface NetworkInfoBundle {
  nat: NatInfo; isp: IspInfo; dns: DnsTiming[]; ipv6: Ipv6Status; mtu: MtuResult; vpn: VpnInfo;
}

export type PhoneMode = 'test' | 'spike-hunter' | 'room' | 'upload-screenshot' | 'upload-capture';
export type CaptureMode = 'match' | 'server-list';
/** phone://capture-received: the phone's PCAPdroid file arrived and is being analysed. */
export interface CaptureReceived { bytes: number; mode: CaptureMode }
export interface CaptureInterface { name: string; displayName: string; kind: string; suggested: boolean }
export interface CaptureStatus { captureId: string; seconds: number; packets: number; flows: number; ready?: boolean }
export interface SharingResult { ok: boolean; undoToken: string; steps?: string[] }
export interface MonitorResult { stats: LatencyStats; route: RouteTrace | null }
export interface SpeedResult { mbps: number; minMbps: number; medianMbps: number }
export interface CheckErrorEvent { checkId: string; code: string; message: string }

// ---------------------------------------------------------------- backend
export interface WhoAmI {
  asn: number | null; asName: string | null; ispId: string | null; brand: string;
  mobile: boolean; city: string | null; country: string | null; ip?: string | null;
}

export interface CommunityStats {
  asn: number | null; city: string | null;
  regions: {
    regionId: RegionId; medianMs: number | null; p25Ms: number | null; p75Ms: number | null; samples: number;
    last30MinMedianMs: number | null; byHour: (number | null)[];
  }[];
  percentileOf?: { regionId: RegionId; ms: number; betterThanPct: number }[];
  bestTimeTonight: { regionId: RegionId; hour: number; medianMs: number } | null;
  updatedAt: string;
}

export interface Rankings {
  city: string; region: RegionId;
  isps: { ispId: string; brand: string; medianMs: number; jitterMs: number; samples: number }[];
  updatedAt: string;
}

export interface IncidentsResponse { active: Incident[]; recent: Incident[] }

export interface SquadMember {
  id: string; nickname: string; client: 'app' | 'web'; light: boolean; connected: boolean;
  result?: SquadResult; live?: { rttMs: number | null };
}
export interface SquadResult {
  score: number; verdict: Verdict;
  regions: { regionId: RegionId; ms: number | null; jitterMs: number | null; lossPct: number | null }[];
  issues: { title: string; fix: string }[];
  light: boolean;
}
export interface SquadState {
  code: string; expiresAt: string; leaderId: string;
  phase: 'lobby' | 'testing' | 'results' | 'live';
  members: SquadMember[];
  bestRegion: { regionId: RegionId; worstMs: number } | null;
}
export interface SquadCreated { code: string; joinUrl: string; leaderToken: string; expiresAt: string }

export interface CertCreated { id: string; url: string; expiresAt: string }
export interface EventCreated { eventId: string; adminCode: string; joinCode: string }
export interface EventBoard {
  name: string;
  squads: { teamName: string; squadCode: string; members: number; bestRegion: RegionId | null; readiness: number }[];
}

export interface ServerReportCapture {
  regionId: RegionId; server: { ip: string }; rttMs: number | null; confidence: Confidence; clues: string[];
}

/** A server this player found (Community › Your servers). */
export interface MyServer {
  server: GameServer;
  confirmed: boolean;
  foundMs: number | null;
  liveMs: number | null;
  gameMs: number | null;
}

export interface ShareOutcome { ip: string; accepted: boolean; reason: string | null }

export type { GamePingReading, ConnectionSetup };
