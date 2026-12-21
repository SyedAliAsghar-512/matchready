import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SELF, createExecutionContext, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { handle } from "../src/index";
import { bestRegion, parseResult, type SquadRoom } from "../src/squad/room";
import { readiness } from "../src/routes/squad";
import { BASE, call, freshDb, jsonOf, uuid, waitFor } from "./helpers";

beforeEach(freshDb);

type Msg = Record<string, any>;
interface Client {
  ws: WebSocket;
  msgs: Msg[];
  send: (m: Msg) => void;
  lastState: (pred?: (s: Msg) => boolean) => Promise<Msg>;
  next: (pred: (m: Msg) => boolean) => Promise<Msg>;
  closed: Promise<{ code: number }>;
}
const open: WebSocket[] = [];
afterEach(() => {
  for (const ws of open.splice(0)) {
    try {
      ws.close(1000, "done");
    } catch {
      /* ignore */
    }
  }
});

async function connect(code: string, params: Record<string, string>): Promise<Client> {
  const res = await SELF.fetch(`${BASE}/v1/squad/${code}/ws?${new URLSearchParams(params)}`, {
    headers: { Upgrade: "websocket", "CF-Connecting-IP": "81.2.69.10" },
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  const msgs: Msg[] = [];
  let resolveClosed!: (v: { code: number }) => void;
  const closed = new Promise<{ code: number }>((r) => (resolveClosed = r));
  ws.addEventListener("message", (e) => {
    msgs.push(JSON.parse(e.data as string));
  });
  ws.addEventListener("close", (e) => {
    resolveClosed({ code: e.code });
  });
  ws.accept();
  open.push(ws);
  return {
    ws,
    msgs,
    send: (m) => ws.send(JSON.stringify(m)),
    lastState: (pred = () => true) =>
      waitFor(() => [...msgs].reverse().find((m) => m.type === "state" && pred(m))),
    next: (pred) => waitFor(() => msgs.find(pred)),
    closed,
  };
}

async function createRoom(nickname = "Ali", regionIds = ["me", "eu"]) {
  const res = await call("/v1/squad", { body: { nickname, regionIds } });
  expect(res.status).toBe(200);
  return jsonOf<{ code: string; joinUrl: string; leaderToken: string; expiresAt: string }>(res);
}

const result = (me: number | null, eu: number | null, verdict = "ready", light = false) => ({
  type: "result",
  score: 88,
  verdict,
  regions: [
    { regionId: "me", ms: me, jitterMs: 2, lossPct: 0 },
    { regionId: "eu", ms: eu, jitterMs: 3, lossPct: 0 },
  ],
  issues: [{ title: "Wi-Fi <b>spikes</b>", fix: "Use a cable" }],
  light,
});

describe("squad helpers", () => {
  it("best region minimises the worst member's ping", () => {
    const r = (pairs: [string, number | null][]) => ({ result: { score: 1, verdict: "ready" as const, regions: pairs.map(([regionId, ms]) => ({ regionId, ms, jitterMs: null, lossPct: null })), issues: [], light: false, at: "" } });
    expect(bestRegion([r([["me", 60], ["eu", 130]]), r([["me", 150], ["eu", 140]])], [])).toEqual({ regionId: "eu", worstMs: 140 });
    expect(bestRegion([r([["me", 60], ["eu", null]]), r([["me", 90], ["eu", 100]])], [])).toEqual({ regionId: "me", worstMs: 90 });
    expect(bestRegion([r([["me", 60]])], ["eu"])).toBeNull();
    expect(bestRegion([{ result: null }], [])).toBeNull();
  });

  it("validates result messages", () => {
    expect(parseResult({ score: 50, verdict: "ready", regions: [], issues: [] }, 0)).not.toBeNull();
    expect(parseResult({ score: 500, verdict: "ready", regions: [] }, 0)).toBeNull();
    expect(parseResult({ score: 50, verdict: "great", regions: [] }, 0)).toBeNull();
    expect(parseResult({ score: 50, verdict: "ready", regions: [{ regionId: "mars", ms: 1 }] }, 0)).toBeNull();
  });
});

describe("Squad Check", () => {
  it("creates a room with a code, join link, leader token and 3 h expiry", async () => {
    const room = await createRoom("  Ali\u200b<script>  ");
    expect(room.code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
    expect(room.joinUrl).toContain(room.code);
    expect(room.leaderToken).toMatch(/^[0-9a-f]{48}$/);
    const ttl = Date.parse(room.expiresAt) - Date.now();
    expect(ttl).toBeGreaterThan(2.9 * 3600_000);
    expect(ttl).toBeLessThanOrEqual(3 * 3600_000);
    const state = await jsonOf(await call(`/v1/squad/${room.code.toLowerCase().slice(0, 3)}-${room.code.slice(3)}`));
    expect(state).toMatchObject({ code: room.code, phase: "lobby", bestRegion: null, you: null, regionIds: ["me", "eu"] });
    expect(Object.keys(state).sort()).toEqual(["bestRegion", "code", "expiresAt", "leaderId", "members", "phase", "regionIds", "you"]);
    expect(state.members).toEqual([{ id: state.leaderId, nickname: "Aliscript", client: "app", light: false, connected: false }]);
  });

  it("validates creation input", async () => {
    expect((await call("/v1/squad", { body: { nickname: "", regionIds: [] } })).status).toBe(400);
    expect((await call("/v1/squad", { body: { nickname: "<>", regionIds: [] } })).status).toBe(400);
    expect((await call("/v1/squad", { body: { nickname: "Ali", regionIds: ["mars"] } })).status).toBe(400);
    expect((await call("/v1/squad/ZZZZZZ")).status).toBe(404);
    expect((await call("/v1/squad/bad!")).status).toBe(404);
    expect((await call("/v1/squad/ABCDEF/ws")).status).toBe(426);
  });

  it("runs lobby -> testing -> results -> live with two WebSocket clients", async () => {
    const room = await createRoom();
    const leader = await connect(room.code, { nick: "Ali", client: "app", token: room.leaderToken });
    const s0 = await leader.lastState();
    expect(s0.you).toBe(s0.leaderId);
    expect(s0.regionIds).toEqual(["me", "eu"]);
    expect(s0.members[0]).toMatchObject({ nickname: "Ali", connected: true });

    const sara = await connect(room.code, { nick: "Sara", client: "web" });
    const s1 = await sara.lastState((s) => s.members.length === 2);
    // Each receiver gets its own id in `you`; regionIds come from POST /v1/squad.
    expect(s1.you).toBe(s1.members[1].id);
    expect(s1.you).not.toBe(s1.leaderId);
    expect(s1.regionIds).toEqual(["me", "eu"]);
    expect(s1.members[1]).toMatchObject({ nickname: "Sara", client: "web", light: true, connected: true });
    const l1 = await leader.lastState((s) => s.members.length === 2);
    expect(l1.you).toBe(l1.leaderId);

    // only the leader can start
    sara.send({ type: "start" });
    expect(await sara.next((m) => m.type === "error")).toMatchObject({ code: "not-leader" });

    leader.send({ type: "start" });
    const start = await sara.next((m) => m.type === "start");
    expect(Date.parse(start.at)).toBeGreaterThan(Date.now() - 1000);
    await leader.lastState((s) => s.phase === "testing");

    leader.send(result(70, 140));
    await sara.lastState((s) => s.members[0].result?.score === 88);
    sara.send(result(95, 120, "playable", true));
    const done = await leader.lastState((s) => s.phase === "results");
    expect(done.bestRegion).toEqual({ regionId: "me", worstMs: 95 });
    expect(done.members[0].result.issues).toEqual([{ title: "Wi-Fi bspikes/b", fix: "Use a cable" }]);
    expect(done.members[1].result).toMatchObject({ verdict: "playable", light: true });

    leader.send({ type: "live", rttMs: 72.4 });
    const live = await sara.lastState((s) => s.phase === "live");
    expect(live.members[0].live).toMatchObject({ rttMs: 72 });

    // garbage is ignored, oversized messages too
    sara.send({ type: "nonsense" });
    sara.ws.send("not json");
    sara.ws.send("x".repeat(10_000));

    // squad state is visible over HTTP as well
    const http = await jsonOf(await call(`/v1/squad/${room.code}`));
    expect(http.phase).toBe("live");
    expect(http.members).toHaveLength(2);
  });

  it("lets the leader kick a player, who cannot rejoin with the same nickname", async () => {
    const room = await createRoom();
    const leader = await connect(room.code, { nick: "Ali", token: room.leaderToken });
    const bob = await connect(room.code, { nick: "Bob" });
    const s = await leader.lastState((st) => st.members.length === 2);
    const bobId = s.members[1].id;
    bob.send({ type: "kick", memberId: s.leaderId }); // not leader: refused
    expect(await bob.next((m) => m.type === "error")).toMatchObject({ code: "not-leader" });
    leader.send({ type: "kick", memberId: bobId });
    expect(await bob.next((m) => m.type === "kicked")).toEqual({ type: "kicked" });
    expect((await bob.closed).code).toBe(4001);
    await leader.lastState((st) => st.members.length === 1);
    const again = await connect(room.code, { nick: "bob" });
    expect(await again.next((m) => m.type === "error")).toMatchObject({ code: "kicked" });
    expect((await again.closed).code).toBe(4001);
  });

  it("allows at most 6 members", async () => {
    const room = await createRoom();
    const leader = await connect(room.code, { nick: "Ali", token: room.leaderToken });
    for (let i = 1; i <= 5; i++) await connect(room.code, { nick: `P${i}` });
    await leader.lastState((s) => s.members.length === 6);
    const seventh = await connect(room.code, { nick: "P7" });
    expect(await seventh.next((m) => m.type === "error")).toMatchObject({ code: "full" });
    expect((await seventh.closed).code).toBe(4409);
    // duplicate nicknames are made unique
    const st = await leader.lastState();
    expect(new Set(st.members.map((m: Msg) => m.nickname.toLowerCase())).size).toBe(6);
  });

  it("closes the room after 3 hours via the alarm", async () => {
    const room = await createRoom();
    const leader = await connect(room.code, { nick: "Ali", token: room.leaderToken });
    await leader.lastState();
    const stub = env.SQUAD.get(env.SQUAD.idFromName(room.code));
    // Not yet expired: the alarm just re-arms.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await call(`/v1/squad/${room.code}`)).status).toBe(200);
    await runInDurableObject(stub, async (instance: SquadRoom, state) => {
      const r = (instance as unknown as { room: { expiresAt: number } }).room;
      r.expiresAt = Date.now() - 1;
      await state.storage.put("room", r);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await leader.next((m) => m.type === "closed")).toEqual({ type: "closed" });
    expect((await call(`/v1/squad/${room.code}`)).status).toBe(404);
    await runInDurableObject(stub, async (_i, state) => {
      expect(await state.storage.get("room")).toBeUndefined();
    });
  });
});

describe("events (organizer dashboard)", () => {
  it("creates an event, adds squads and shows readiness", async () => {
    const ev = await jsonOf(await call("/v1/events", { body: { name: "Lahore Cup <Finals>" } }));
    expect(ev.eventId).toMatch(/^[a-z2-9]{12}$/);
    expect(ev.joinCode).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
    expect(ev.adminCode).toMatch(/^[a-z2-9]{20}$/);

    const room = await createRoom();
    const leader = await connect(room.code, { nick: "Ali", token: room.leaderToken });
    const mate = await connect(room.code, { nick: "Sara" });
    await leader.lastState((s) => s.members.length === 2);

    expect((await call(`/v1/events/${ev.joinCode}/squads`, { body: { squadCode: room.code, teamName: "Team Falcon" } })).status).toBe(200);
    expect((await call(`/v1/events/${ev.joinCode}/squads`, { body: { squadCode: "ZZZZZZ", teamName: "Ghost" } })).status).toBe(404);
    expect((await call(`/v1/events/${ev.joinCode}/squads`, { body: { squadCode: "!!", teamName: "Bad" } })).status).toBe(400);
    expect((await call(`/v1/events/AAAAAA/squads`, { body: { squadCode: room.code, teamName: "X" } })).status).toBe(404);

    expect((await call(`/v1/events/${ev.eventId}?admin=wrong`)).status).toBe(403);
    let board = await jsonOf(await call(`/v1/events/${ev.eventId}?admin=${ev.adminCode}`));
    expect(board.name).toBe("Lahore Cup Finals");
    expect(board.squads).toHaveLength(1);
    expect(board.squads[0]).toMatchObject({ teamName: "Team Falcon", squadCode: room.code, readiness: "waiting", bestRegion: null });
    expect(board.squads[0].members).toHaveLength(2);

    leader.send(result(70, 140));
    mate.send(result(90, 150, "playable"));
    await leader.lastState((s) => s.phase === "results");
    board = await jsonOf(await call(`/v1/events/${ev.eventId}?admin=${ev.adminCode}`));
    expect(board.squads[0]).toMatchObject({ readiness: "playable", bestRegion: { regionId: "me", worstMs: 90 } });
    expect(board.squads[0].members[1]).toMatchObject({ nickname: "Sara", score: 88, verdict: "playable" });
  });

  it("readiness rules", () => {
    expect(readiness(null)).toBe("closed");
    const m = (verdict: string | null, connected = true) => ({ id: "x", nickname: "n", client: "app" as const, light: false, connected, ...(verdict ? { result: { verdict } as never } : {}) });
    const st = (members: ReturnType<typeof m>[]) => ({ code: "C", expiresAt: "", leaderId: "x", you: null, regionIds: [], phase: "results" as const, members, bestRegion: null });
    expect(readiness(st([m("ready"), m("ready")]))).toBe("ready");
    expect(readiness(st([m("ready"), m("not-recommended")]))).toBe("not-recommended");
    expect(readiness(st([m("ready"), m(null)]))).toBe("waiting");
    expect(readiness(st([m("ready"), m(null, false)]))).toBe("ready");
  });
});

describe("certificates", () => {
  it("issues a 7-day certificate that only the Worker can write", async () => {
    const res = await call("/v1/cert", {
      body: {
        installId: uuid(),
        checkSummary: { score: 91, verdict: "ready", kind: "full", ispBrand: "PTCL", city: "Lahore", wired: true, regions: [{ regionId: "me", medianMs: 71, jitterMs: 2, lossPct: 0 }], secret: "dropped" },
      },
    });
    expect(res.status).toBe(200);
    const cert = await jsonOf(res);
    expect(cert.id).toMatch(/^[a-z2-9]{10}$/);
    expect(cert.url).toContain(cert.id);
    const ttl = Date.parse(cert.expiresAt) - Date.now();
    expect(ttl).toBeGreaterThan(6.9 * 86400_000);
    const v = await jsonOf(await call(`/v1/cert/${cert.id}`));
    expect(v.valid).toBe(true);
    expect(v.summary).toEqual({ score: 91, verdict: "ready", kind: "full", ispBrand: "PTCL", city: "Lahore", wired: true, regions: [{ regionId: "me", medianMs: 71, jitterMs: 2, lossPct: 0 }] });
    await env.DB.prepare("UPDATE certs SET expires_at = ? WHERE id = ?").bind(Date.now() - 1, cert.id).run();
    expect((await jsonOf(await call(`/v1/cert/${cert.id}`))).valid).toBe(false);
    const forged = await call("/v1/cert/abcdefghjk");
    expect(forged.status).toBe(404);
    expect(await jsonOf(forged)).toMatchObject({ valid: false });
  });

  it("validates the summary and uses SITE_URL for links", async () => {
    expect((await call("/v1/cert", { body: { installId: uuid(), checkSummary: { score: 200, verdict: "ready" } } })).status).toBe(400);
    expect((await call("/v1/cert", { body: { installId: uuid(), checkSummary: { score: 50, verdict: "meh" } } })).status).toBe(400);
    const req = new Request("https://api.test/v1/cert", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "81.2.69.3" },
      body: JSON.stringify({ installId: uuid(), checkSummary: { score: 50, verdict: "playable" } }),
    });
    const res = await handle(req, { ...env, SITE_URL: "https://matchready.example/" }, createExecutionContext());
    const body = (await res.json()) as { id: string; url: string };
    expect(body.url).toBe(`https://matchready.example/cert/?id=${body.id}`);
  });
});
