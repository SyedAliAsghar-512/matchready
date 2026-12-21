// Squad Check room: one SQLite-backed Durable Object per room code, WebSocket hibernation API.
// Phases: lobby -> testing (leader "start") -> results (everyone connected has a result) ->
// live (members stream live RTT during the match). Max 6 members, leader token, leader kick,
// 3-hour lifetime enforced by an alarm that closes sockets and deletes all storage.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { REGION_IDS } from "../config";
import { randomString, sha256Hex } from "../lib/crypto";
import { HOUR, iso } from "../lib/time";
import { cleanName, cleanText } from "../lib/validate";

export const SQUAD = {
  MAX_MEMBERS: 6,
  TTL_MS: 3 * HOUR,
  MAX_MESSAGE_BYTES: 4096,
  LIVE_MIN_INTERVAL_MS: 250,
  START_DELAY_MS: 3000,
  NICK_MAX: 20,
  /** WebSocket close codes. */
  CLOSE_KICKED: 4001,
  CLOSE_FULL: 4409,
};

export type Phase = "lobby" | "testing" | "results" | "live";
export type Verdict = "ready" | "playable" | "not-recommended";
const VERDICTS: Verdict[] = ["ready", "playable", "not-recommended"];

export interface MemberResult {
  score: number;
  verdict: Verdict;
  regions: { regionId: string; ms: number | null; jitterMs: number | null; lossPct: number | null }[];
  issues: { title: string; fix: string }[];
  light: boolean;
  at: string;
}

interface Member {
  id: string;
  nickname: string;
  client: "app" | "web";
  light: boolean;
  connected: boolean;
  result: MemberResult | null;
  live: { rttMs: number; at: string } | null;
  joinedAt: number;
}

interface Room {
  code: string;
  createdAt: number;
  expiresAt: number;
  leaderId: string;
  leaderTokenHash: string;
  phase: Phase;
  regionIds: string[];
  members: Member[];
  banned: string[];
}

export interface SquadMemberState {
  id: string;
  nickname: string;
  client: "app" | "web";
  light: boolean;
  connected: boolean;
  result?: MemberResult;
  live?: { rttMs: number; at: string };
}

export interface SquadState {
  code: string;
  expiresAt: string;
  leaderId: string;
  /** The receiving member's own id (null over plain HTTP, where there is no member). */
  you: string | null;
  regionIds: string[];
  phase: Phase;
  members: SquadMemberState[];
  bestRegion: { regionId: string; worstMs: number } | null;
}

export interface InitParams {
  code: string;
  nickname: string;
  regionIds: string[];
  leaderTokenHash: string;
  now: number;
}

/** Region minimising the worst member's ping (only regions every tested member has a ping for). */
export function bestRegion(
  members: { result: MemberResult | null }[],
  regionIds: string[],
): { regionId: string; worstMs: number } | null {
  const tested = members.filter((m) => m.result);
  if (tested.length === 0) return null;
  const candidates = regionIds.length
    ? regionIds
    : [...new Set(tested.flatMap((m) => m.result!.regions.map((r) => r.regionId)))];
  let best: { regionId: string; worstMs: number } | null = null;
  for (const regionId of candidates) {
    let worst = -Infinity;
    let complete = true;
    for (const m of tested) {
      const ms = m.result!.regions.find((r) => r.regionId === regionId)?.ms;
      if (ms === null || ms === undefined) {
        complete = false;
        break;
      }
      worst = Math.max(worst, ms);
    }
    if (complete && (best === null || worst < best.worstMs)) best = { regionId, worstMs: Math.round(worst) };
  }
  return best;
}

function num(v: unknown, min: number, max: number): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : null;
}

export function parseResult(msg: Record<string, unknown>, now: number): MemberResult | null {
  const score = num(msg.score, 0, 100);
  const verdict = VERDICTS.includes(msg.verdict as Verdict) ? (msg.verdict as Verdict) : null;
  if (score === null || verdict === null || !Array.isArray(msg.regions) || msg.regions.length > REGION_IDS.length) {
    return null;
  }
  const regions: MemberResult["regions"] = [];
  for (const r of msg.regions) {
    if (typeof r !== "object" || r === null) return null;
    const o = r as Record<string, unknown>;
    if (!(REGION_IDS as readonly unknown[]).includes(o.regionId)) return null;
    if (regions.some((x) => x.regionId === o.regionId)) return null;
    regions.push({
      regionId: o.regionId as string,
      ms: num(o.ms, 0, 5000),
      jitterMs: num(o.jitterMs, 0, 5000),
      lossPct: num(o.lossPct, 0, 100),
    });
  }
  const issuesIn = Array.isArray(msg.issues) ? msg.issues.slice(0, 5) : [];
  const issues = issuesIn
    .filter((i): i is Record<string, unknown> => typeof i === "object" && i !== null)
    .map((i) => ({
      title: typeof i.title === "string" ? cleanText(i.title.replace(/[<>]/g, ""), 120) : "",
      fix: typeof i.fix === "string" ? cleanText(i.fix.replace(/[<>]/g, ""), 200) : "",
    }))
    .filter((i) => i.title);
  return { score: Math.round(score), verdict, regions, issues, light: msg.light === true, at: iso(now) };
}

export class SquadRoom extends DurableObject<Env> {
  private room: Room | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.room = (await ctx.storage.get<Room>("room")) ?? null;
    });
  }

  private live(now = Date.now()): Room | null {
    return this.room && this.room.expiresAt > now ? this.room : null;
  }

  private async save(): Promise<void> {
    if (this.room) await this.ctx.storage.put("room", this.room);
  }

  private state(room: Room, you: string | null): SquadState {
    return {
      code: room.code,
      expiresAt: iso(room.expiresAt),
      leaderId: room.leaderId,
      you,
      regionIds: [...room.regionIds],
      phase: room.phase,
      members: room.members.map((m) => ({
        id: m.id,
        nickname: m.nickname,
        client: m.client,
        light: m.light,
        connected: m.connected,
        ...(m.result ? { result: m.result } : {}),
        ...(m.live ? { live: m.live } : {}),
      })),
      bestRegion: bestRegion(room.members, room.regionIds),
    };
  }

  private send(ws: WebSocket, msg: unknown): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      /* socket already gone */
    }
  }

  private broadcast(): void {
    const room = this.room;
    if (!room) return;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as { memberId?: string } | null;
      // Flattened `{ type: 'state', ...SquadState }`; `you` is the receiving member's own id.
      this.send(ws, { type: "state", ...this.state(room, att?.memberId ?? null) });
    }
  }

  private uniqueNick(room: Room, wanted: string, selfId?: string): string {
    let nick = wanted;
    let n = 2;
    const taken = (s: string) => room.members.some((m) => m.id !== selfId && m.nickname.toLowerCase() === s.toLowerCase());
    while (taken(nick)) nick = `${Array.from(wanted).slice(0, SQUAD.NICK_MAX - 2).join("")} ${n++}`;
    return nick;
  }

  // ------------------------------------------------------------------------------ RPC
  async init(p: InitParams): Promise<{ ok: boolean; leaderId?: string; expiresAt?: number }> {
    if (this.live(p.now)) return { ok: false };
    if (this.room) await this.ctx.storage.deleteAll();
    const leaderId = randomString(8);
    this.room = {
      code: p.code,
      createdAt: p.now,
      expiresAt: p.now + SQUAD.TTL_MS,
      leaderId,
      leaderTokenHash: p.leaderTokenHash,
      phase: "lobby",
      regionIds: p.regionIds,
      members: [
        { id: leaderId, nickname: p.nickname, client: "app", light: false, connected: false, result: null, live: null, joinedAt: p.now },
      ],
      banned: [],
    };
    await this.save();
    await this.ctx.storage.setAlarm(this.room.expiresAt);
    return { ok: true, leaderId, expiresAt: this.room.expiresAt };
  }

  async getState(): Promise<SquadState | null> {
    const room = this.live();
    return room ? this.state(room, null) : null;
  }

  // ------------------------------------------------------------------------------ WebSocket
  async fetch(request: Request): Promise<Response> {
    const room = this.live();
    if (!room) return Response.json({ error: "not-found", message: "Squad room not found or closed" }, { status: 404 });
    if ((request.headers.get("Upgrade") ?? "").toLowerCase() !== "websocket") {
      return Response.json({ error: "upgrade-required" }, { status: 426 });
    }
    const url = new URL(request.url);
    const nick = cleanName(url.searchParams.get("nick"), SQUAD.NICK_MAX);
    const client: "app" | "web" = url.searchParams.get("client") === "web" ? "web" : "app";
    const token = url.searchParams.get("token");
    const pair = new WebSocketPair();
    const [clientWs, server] = Object.values(pair);

    const refuse = (code: string, message: string, closeCode: number): Response => {
      server.accept();
      this.send(server, { type: "error", code, message });
      server.close(closeCode, code);
      return new Response(null, { status: 101, webSocket: clientWs });
    };

    let member: Member | undefined;
    if (token && token.length <= 128 && (await sha256Hex(token)) === room.leaderTokenHash) {
      member = room.members.find((m) => m.id === room.leaderId);
      if (!member) {
        member = { id: room.leaderId, nickname: nick ?? "Leader", client, light: false, connected: false, result: null, live: null, joinedAt: Date.now() };
        room.members.unshift(member);
      }
      if (nick) member.nickname = this.uniqueNick(room, nick, member.id);
      member.client = client;
    } else {
      if (nick && room.banned.includes(nick.toLowerCase())) return refuse("kicked", "The squad leader removed you from this room", SQUAD.CLOSE_KICKED);
      member = nick
        ? room.members.find(
            (m) => m.id !== room.leaderId && !m.connected && m.nickname.toLowerCase() === nick.toLowerCase(),
          )
        : undefined;
      if (!member) {
        if (room.members.length >= SQUAD.MAX_MEMBERS) return refuse("full", "This squad already has 6 players", SQUAD.CLOSE_FULL);
        member = {
          id: randomString(8),
          nickname: this.uniqueNick(room, nick ?? `Player ${room.members.length + 1}`),
          client,
          light: client === "web",
          connected: false,
          result: null,
          live: null,
          joinedAt: Date.now(),
        };
        room.members.push(member);
      }
    }
    member.connected = true;
    this.ctx.acceptWebSocket(server, [member.id]);
    server.serializeAttachment({ memberId: member.id });
    await this.save();
    this.broadcast();
    return new Response(null, { status: 101, webSocket: clientWs });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const now = Date.now();
    const room = this.live(now);
    if (!room) {
      this.send(ws, { type: "closed" });
      ws.close(1000, "closed");
      return;
    }
    if (typeof message !== "string" || message.length > SQUAD.MAX_MESSAGE_BYTES) return;
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(message);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const att = ws.deserializeAttachment() as { memberId?: string } | null;
    const member = room.members.find((m) => m.id === att?.memberId);
    if (!member) {
      this.send(ws, { type: "kicked" });
      ws.close(SQUAD.CLOSE_KICKED, "kicked");
      return;
    }
    const isLeader = member.id === room.leaderId;

    switch (msg.type) {
      case "hello": {
        const n = cleanName(msg.nickname, SQUAD.NICK_MAX);
        if (n && !room.banned.includes(n.toLowerCase())) member.nickname = this.uniqueNick(room, n, member.id);
        if (msg.client === "app" || msg.client === "web") member.client = msg.client;
        break;
      }
      case "result": {
        const r = parseResult(msg, now);
        if (!r) {
          this.send(ws, { type: "error", code: "bad-result", message: "Result message is invalid" });
          return;
        }
        member.result = r;
        member.light = r.light;
        const connected = room.members.filter((m) => m.connected);
        if ((room.phase === "lobby" || room.phase === "testing") && connected.every((m) => m.result)) {
          room.phase = "results";
        }
        break;
      }
      case "live": {
        const rtt = num(msg.rttMs, 0, 5000);
        if (rtt === null) return;
        if (member.live && now - Date.parse(member.live.at) < SQUAD.LIVE_MIN_INTERVAL_MS) return;
        member.live = { rttMs: Math.round(rtt), at: iso(now) };
        if (room.phase === "results" || room.phase === "testing") room.phase = "live";
        break;
      }
      case "start": {
        if (!isLeader) {
          this.send(ws, { type: "error", code: "not-leader", message: "Only the squad leader can start" });
          return;
        }
        room.phase = "testing";
        for (const m of room.members) {
          m.result = null;
          m.live = null;
        }
        const at = iso(now + SQUAD.START_DELAY_MS);
        for (const s of this.ctx.getWebSockets()) this.send(s, { type: "start", at });
        break;
      }
      case "kick": {
        if (!isLeader) {
          this.send(ws, { type: "error", code: "not-leader", message: "Only the squad leader can remove players" });
          return;
        }
        const targetId = typeof msg.memberId === "string" ? msg.memberId : "";
        const target = room.members.find((m) => m.id === targetId);
        if (!target || target.id === room.leaderId) return;
        room.members = room.members.filter((m) => m.id !== target.id);
        room.banned.push(target.nickname.toLowerCase());
        for (const s of this.ctx.getWebSockets(target.id)) {
          this.send(s, { type: "kicked" });
          s.close(SQUAD.CLOSE_KICKED, "kicked");
        }
        break;
      }
      case "bye": {
        if (isLeader) member.connected = false;
        else room.members = room.members.filter((m) => m.id !== member.id);
        ws.close(1000, "bye");
        break;
      }
      default:
        return;
    }
    await this.save();
    this.broadcast();
  }

  private async dropSocket(ws: WebSocket): Promise<void> {
    const room = this.live();
    if (!room) return;
    const att = ws.deserializeAttachment() as { memberId?: string } | null;
    const member = room.members.find((m) => m.id === att?.memberId);
    if (!member) return;
    const stillOpen = this.ctx.getWebSockets(member.id).some((s) => s !== ws && s.readyState === WebSocket.OPEN);
    if (stillOpen) return;
    member.connected = false;
    // In the lobby a player who leaves without a result frees their slot.
    if (room.phase === "lobby" && !member.result && member.id !== room.leaderId) {
      room.members = room.members.filter((m) => m.id !== member.id);
    }
    await this.save();
    this.broadcast();
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    try {
      ws.close(1000, "closed");
    } catch {
      /* already closed */
    }
    await this.dropSocket(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.dropSocket(ws);
  }

  async alarm(): Promise<void> {
    const room = this.room;
    if (room && room.expiresAt > Date.now()) {
      await this.ctx.storage.setAlarm(room.expiresAt);
      return;
    }
    for (const ws of this.ctx.getWebSockets()) {
      this.send(ws, { type: "closed" });
      try {
        ws.close(1000, "closed");
      } catch {
        /* ignore */
      }
    }
    this.room = null;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}
