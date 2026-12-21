import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createExecutionContext, env } from "cloudflare:test";
import { handle } from "../src/index";
import { notifyIncidents, telegramWebhookSecret } from "../src/bots/bots";
import { createIncident } from "../src/incidents/store";
import { bytesToHex, verifyEd25519 } from "../src/lib/crypto";
import { call, freshDb, jsonOf, mockFetch, rows } from "./helpers";

beforeEach(freshDb);
afterEach(() => vi.restoreAllMocks());

const enc = new TextEncoder();

async function keyPair() {
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pub = bytesToHex((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer);
  const sign = async (msg: string) => bytesToHex(await crypto.subtle.sign({ name: "Ed25519" }, kp.privateKey, enc.encode(msg)));
  return { pub, sign };
}

function discordRequest(body: string, headers: Record<string, string>) {
  return new Request("https://api.test/discord/interactions", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body,
  });
}

describe("Discord interactions", () => {
  it("is disabled (404) without DISCORD_PUBLIC_KEY", async () => {
    const res = await call("/discord/interactions", { body: { type: 1 } });
    expect(res.status).toBe(404);
  });

  it("verifies Ed25519 signatures with Web Crypto", async () => {
    const { pub, sign } = await keyPair();
    const ts = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ type: 1 });
    expect(await verifyEd25519(pub, await sign(ts + body), ts + body)).toBe(true);
    expect(await verifyEd25519(pub, await sign(ts + body), ts + body + " ")).toBe(false);
    expect(await verifyEd25519(pub, "00".repeat(64), ts + body)).toBe(false);
    expect(await verifyEd25519("zz", "00", "x")).toBe(false);
  });

  it("answers PING and slash commands, rejects bad signatures", async () => {
    const { pub, sign } = await keyPair();
    const e = { ...env, DISCORD_PUBLIC_KEY: pub };
    const ts = String(Math.floor(Date.now() / 1000));

    const ping = JSON.stringify({ type: 1 });
    let res = await handle(discordRequest(ping, { "X-Signature-Ed25519": await sign(ts + ping), "X-Signature-Timestamp": ts }), e, createExecutionContext());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ type: 1 });

    res = await handle(discordRequest(ping, { "X-Signature-Ed25519": await sign(ts + "{}"), "X-Signature-Timestamp": ts }), e, createExecutionContext());
    expect(res.status).toBe(401);
    res = await handle(discordRequest(ping, {}), e, createExecutionContext());
    expect(res.status).toBe(401);

    await createIncident(env, {
      kind: "isp", status: "active", title: "PTCL users: +50 ms to Middle East since 8:40 PM", detail: "d",
      isps: ["ptcl"], regions: ["me"], startedAt: Date.now(), addedMs: 50, origin: "crowd", topic: "isp:ptcl:me",
    });
    const status = JSON.stringify({ type: 2, data: { name: "status", options: [{ name: "region", type: 3, value: "me" }] } });
    res = await handle(discordRequest(status, { "X-Signature-Ed25519": await sign(ts + status), "X-Signature-Timestamp": ts }), e, createExecutionContext());
    const out = (await res.json()) as { type: number; data: { content: string; allowed_mentions: unknown } };
    expect(out.type).toBe(4);
    expect(out.data.content).toContain("Middle East");
    expect(out.data.content).toContain("PTCL users: +50 ms");
    expect(out.data.content).not.toContain("Europe");
    expect(out.data.allowed_mentions).toEqual({ parse: [] });

    const inc = JSON.stringify({ type: 2, data: { name: "incidents" } });
    res = await handle(discordRequest(inc, { "X-Signature-Ed25519": await sign(ts + inc), "X-Signature-Timestamp": ts }), e, createExecutionContext());
    expect(((await res.json()) as { data: { content: string } }).data.content).toContain("Current incidents");
  });
});

describe("Telegram webhook", () => {
  const TOKEN = "123456:TEST-ONLY-TOKEN";
  const update = (text: string) =>
    JSON.stringify({ update_id: 1, message: { message_id: 5, chat: { id: 42, type: "private" }, text } });

  it("is disabled (404) without TELEGRAM_BOT_TOKEN", async () => {
    expect((await call("/telegram/webhook", { body: update("/status") })).status).toBe(404);
  });

  it("requires the derived secret header and answers /status and /incidents", async () => {
    const e = { ...env, TELEGRAM_BOT_TOKEN: TOKEN };
    const secret = await telegramWebhookSecret(TOKEN);
    const req = (text: string, s = secret) =>
      new Request("https://api.test/telegram/webhook", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": s },
        body: update(text),
      });
    expect((await handle(req("/status", "wrong"), e, createExecutionContext())).status).toBe(401);
    let res = await handle(req("/status eu"), e, createExecutionContext());
    let body = (await res.json()) as { method: string; chat_id: number; text: string };
    expect(body.method).toBe("sendMessage");
    expect(body.chat_id).toBe(42);
    expect(body.text).toContain("Europe");
    res = await handle(req("/incidents@MatchReadyBot"), e, createExecutionContext());
    body = (await res.json()) as typeof body;
    expect(body.text).toContain("No known incidents");
    res = await handle(req("hello there"), e, createExecutionContext());
    expect(await res.json()).toEqual({ ok: true });
  });
});

describe("incident posting", () => {
  it("skips posting when no bot secrets are configured", async () => {
    const { calls } = mockFetch(() => new Response("{}"));
    await createIncident(env, { kind: "game", status: "active", title: "t", detail: "d", isps: [], regions: ["me"], startedAt: Date.now(), addedMs: 1, origin: "crowd", topic: "game:me" });
    expect(await notifyIncidents(env)).toEqual({ posted: 0, skipped: true });
    expect(calls).toHaveLength(0);
  });

  it("posts new, confirmed and resolved incidents to Telegram and Discord once", async () => {
    const sent: { host: string; body: Record<string, unknown>; auth: string | null }[] = [];
    mockFetch(async (url, init) => {
      sent.push({ host: url.hostname, body: JSON.parse(String(init?.body)), auth: new Headers(init?.headers).get("Authorization") });
      return new Response("{}", { status: 200 });
    });
    const e = { ...env, TELEGRAM_BOT_TOKEN: "1:T", TELEGRAM_CHANNEL_ID: "@matchready", DISCORD_BOT_TOKEN: "D", DISCORD_CHANNEL_ID: "999" };
    const now = Date.now();
    const id = await createIncident(env, { kind: "cable", status: "possible", title: "SMW-4 cable fault: slow international internet", detail: "News.", isps: [], regions: [], startedAt: now, addedMs: null, origin: "news", topic: "news" }, now);
    expect(await notifyIncidents(e, now)).toEqual({ posted: 1, skipped: false });
    expect(sent.map((s) => s.host)).toEqual(["api.telegram.org", "discord.com"]);
    expect(sent[0].body).toMatchObject({ chat_id: "@matchready" });
    expect(String(sent[0].body.text)).toMatch(/^❔ Possible incident: SMW-4 cable fault/);
    expect(sent[1].auth).toBe("Bot D");
    expect(await notifyIncidents(e, now)).toEqual({ posted: 0, skipped: false });

    await env.DB.prepare("UPDATE incidents SET status = 'active', updated_at = ? WHERE id = ?").bind(now, id).run();
    await notifyIncidents(e, now);
    expect(String(sent[2].body.text)).toMatch(/^⚠️ Confirmed: /);
    await env.DB.prepare("UPDATE incidents SET status = 'resolved', updated_at = ? WHERE id = ?").bind(now, id).run();
    await notifyIncidents(e, now);
    expect(String(sent[4].body.text)).toBe("✅ Resolved: SMW-4 cable fault: slow international internet");
    expect((await rows<{ notified_status: string }>("SELECT notified_status FROM incidents"))[0].notified_status).toBe("resolved");
  });

  it("retries later when posting fails", async () => {
    let fail = true;
    mockFetch(() => new Response("{}", { status: fail ? 500 : 200 }));
    const e = { ...env, TELEGRAM_BOT_TOKEN: "1:T", TELEGRAM_CHANNEL_ID: "-100" };
    await createIncident(env, { kind: "national", status: "active", title: "x", detail: "", isps: [], regions: [], startedAt: Date.now(), addedMs: null, origin: "manual", topic: "m" });
    expect((await notifyIncidents(e)).posted).toBe(0);
    fail = false;
    expect((await notifyIncidents(e)).posted).toBe(1);
  });
});

describe("bot status text", () => {
  it("is reachable via HTTP helpers too", async () => {
    // regions/status feeds the bots; sanity-check it is public JSON without IPs
    const body = await jsonOf(await call("/v1/regions/status"));
    expect(JSON.stringify(body)).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
  });
});
