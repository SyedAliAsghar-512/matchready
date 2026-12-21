import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import dawn from "./fixtures/dawn.xml?raw";
import propk from "./fixtures/propakistani.xml?raw";
import techjuice from "./fixtures/techjuice.xml?raw";
import tribune from "./fixtures/tribune.xml?raw";
import brecorder from "./fixtures/brecorder.xml?raw";
import atom from "./fixtures/atom.xml?raw";
import { matchNews } from "../src/news/match";
import { canonicalLink, parseFeed, parseFeedDate, titleKey } from "../src/news/parse";
import {
  FEEDS,
  ingestCandidates,
  ongoingOutage,
  parseIodaAlerts,
  reevaluateNewsIncidents,
  runNews,
  selectCandidates,
} from "../src/news/run";
import { createIncident } from "../src/incidents/store";
import { HOUR, MINUTE } from "../src/lib/time";
import { freshDb, jsonResponse, mockFetch, rows } from "./helpers";

// Mon 21 Dec 2026, 17:00 PKT
const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);

beforeEach(freshDb);
afterEach(() => vi.restoreAllMocks());

describe("feed parser", () => {
  it("parses Dawn-style RSS with entity-encoded HTML", () => {
    const items = parseFeed(dawn);
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({
      title: "Internet speeds drop nationwide after SMW-4 submarine cable fault",
      link: "https://www.dawn.com/news/9000001/internet-speeds-drop-nationwide-after-smw-4-submarine-cable-fault",
      publishedAt: Date.UTC(2026, 11, 21, 9, 5, 10),
    });
    expect(items[0].summary).toContain("Users across the country reported slow browsing");
    expect(items[0].summary).not.toContain("<");
    expect(items[1].title).toBe("PM meets Oman’s sultan in Muscat");
  });

  it("parses WordPress RSS with CDATA (ProPakistani, TechJuice)", () => {
    const p = parseFeed(propk);
    expect(p).toHaveLength(3);
    expect(p[0].summary).toBe("The Pakistan Telecommunication Authority (PTA) has confirmed that users may face slow internet & higher latency.");
    expect(p[0].publishedAt).toBe(Date.UTC(2026, 11, 21, 9, 30));
    expect(parseFeed(techjuice)).toHaveLength(2);
  });

  it("handles Express Tribune's two-digit years", () => {
    const t = parseFeed(tribune);
    expect(t[0].publishedAt).toBe(Date.UTC(2026, 11, 21, 10, 54, 3));
    expect(parseFeedDate("Mon, 21 Dec 26 09:07:27 +0500")).toBe(Date.UTC(2026, 11, 21, 4, 7, 27));
    expect(parseFeedDate("21 Dec 2026 10:00 GMT")).toBe(Date.UTC(2026, 11, 21, 10, 0));
    expect(parseFeedDate("2026-12-21T07:00:00+05:00")).toBe(Date.UTC(2026, 11, 21, 2, 0));
    expect(parseFeedDate("garbage")).toBeNull();
  });

  it("parses Atom feeds (alternate link, updated date)", () => {
    const a = parseFeed(atom);
    expect(a).toHaveLength(2);
    expect(a[0].link).toBe("https://example.org/news/undersea-cable-cut?utm_source=rss&id=7#top");
    expect(a[0].publishedAt).toBe(Date.UTC(2026, 11, 21, 8));
    expect(a[1].publishedAt).toBe(Date.UTC(2026, 11, 21, 2));
    expect(canonicalLink(a[0].link)).toBe("https://example.org/news/undersea-cable-cut?id=7");
  });

  it("survives junk input", () => {
    expect(parseFeed("")).toEqual([]);
    expect(parseFeed("<html><body>Not a feed</body></html>")).toEqual([]);
    expect(parseFeed("<rss><item><title>No link</title></item></rss>")).toEqual([]);
  });

  it("dedupe keys", () => {
    expect(canonicalLink("http://www.Dawn.com/news/1/x/?utm_medium=rss#c")).toBe("https://dawn.com/news/1/x");
    expect(titleKey("SMW-4 Cable Fault!")).toBe(titleKey("smw 4 cable  fault"));
  });
});

describe("keyword matching", () => {
  it("matches cable names, generic cable words and national slowdowns", () => {
    expect(matchNews("Internet speeds drop after SMW-4 submarine cable fault", "")).toMatchObject({ topic: "cable", cables: ["smw4"] });
    expect(matchNews("Fault in SEA-ME-WE 5 slows browsing", "")).toMatchObject({ cables: ["smw5"] });
    expect(matchNews("AAE-1 and IMEWE cables cut", "")).toMatchObject({ cables: ["aae1", "imewe"] });
    expect(matchNews("TW1 outage", "")).toMatchObject({ cables: ["tw1"] });
    expect(matchNews("Africa-1 cable repair delayed", "")).toMatchObject({ cables: ["africa1"] });
    expect(matchNews("PEACE cable damaged", "")).toMatchObject({ cables: ["peace"] });
    expect(matchNews("Undersea cable cut slows internet", "")).toMatchObject({ topic: "cable", cables: [] });
    expect(matchNews("Internet slowdown reported across Pakistan", "")).toMatchObject({ topic: "national" });
    expect(matchNews("Internet outage hits parts of the country", "")).toMatchObject({ topic: "national" });
    expect(matchNews("PTA says internet services will be restored by evening", "")).toMatchObject({ topic: "national" });
  });

  it("ignores routine news without a disruption", () => {
    expect(matchNews("PEACE cable lands in Karachi, adding new capacity", "The new system adds bandwidth.")).toBeNull();
    expect(matchNews("PTA Issues Licence to New Satellite Internet Provider", "Commercial services.")).toBeNull();
    expect(matchNews("Peace talks resume in Doha", "Negotiators said talks broke down.")).toBeNull();
    expect(matchNews("Power outage hits Karachi", "")).toBeNull();
    expect(matchNews("Parents attend pta meeting about internet safety", "slow")).toBeNull();
  });
});

describe("incident rules from news", () => {
  const feeds = [
    { publisher: "Dawn", xml: dawn },
    { publisher: "ProPakistani", xml: propk },
    { publisher: "TechJuice", xml: techjuice },
    { publisher: "Express Tribune", xml: tribune },
    { publisher: "Business Recorder", xml: brecorder },
    { publisher: "Example", xml: atom },
  ];

  it("selects only recent, relevant items", () => {
    const c = selectCandidates(feeds, NOW);
    expect(c.map((x) => `${x.publisher}: ${x.item.title}`)).toEqual([
      "Dawn: Internet speeds drop nationwide after SMW-4 submarine cable fault",
      "ProPakistani: PTA Confirms Internet Disruption Due to Fault in SMW4 Cable",
      "TechJuice: Internet Slowdown Continues as SMW-4 Repair Ship Heads to Site",
      "Express Tribune: Internet outage hits parts of the country",
      "Business Recorder: 2Africa cable damaged in Red Sea, operators reroute traffic",
      "Example: Undersea cable cut slows internet in Pakistan",
    ]);
  });

  it("one source -> possible; a second publisher -> active", async () => {
    const all = selectCandidates(feeds, NOW);
    const r1 = await ingestCandidates(env, all.filter((c) => c.publisher === "Dawn"), NOW);
    await reevaluateNewsIncidents(env, NOW);
    let [inc] = await rows<{ id: string; status: string; kind: string; title: string; detail: string; origin: string }>("SELECT * FROM incidents");
    expect(inc).toMatchObject({ id: r1.incidentId, status: "possible", kind: "cable", origin: "news", title: "SMW-4 cable fault: slow international internet" });
    expect(inc.detail).toContain("not confirmed");

    await ingestCandidates(env, all.filter((c) => c.publisher === "TechJuice"), NOW + 15 * MINUTE);
    await reevaluateNewsIncidents(env, NOW + 15 * MINUTE);
    [inc] = await rows("SELECT * FROM incidents");
    expect(inc.status).toBe("active");
    const sources = await rows<{ publisher: string; title: string; url: string }>("SELECT publisher, title, url FROM incident_sources ORDER BY publisher");
    expect(sources.map((s) => s.publisher)).toEqual(["Dawn", "TechJuice"]);
    // Only headline + link + publisher are stored: no article text anywhere.
    const items = await rows<Record<string, unknown>>("SELECT * FROM news_items");
    expect(JSON.stringify(items)).not.toContain("Users across the country");
    expect(Object.keys(items[0]).sort()).toEqual(
      ["fetched_at", "id", "incident_id", "keywords", "link", "published_at", "publisher", "title", "title_key", "topic"].sort(),
    );
  });

  it("one source + a crowd signal -> active", async () => {
    const all = selectCandidates(feeds, NOW);
    await ingestCandidates(env, all.filter((c) => c.publisher === "Express Tribune"), NOW);
    await reevaluateNewsIncidents(env, NOW);
    expect((await rows<{ status: string; kind: string; title: string }>("SELECT status, kind, title FROM incidents"))[0]).toEqual({
      status: "possible",
      kind: "national",
      title: "Internet slowdown reported across Pakistan",
    });
    await createIncident(
      env,
      { kind: "isp", status: "active", title: "PTCL users: +60 ms", detail: "", isps: ["ptcl"], regions: ["me"], startedAt: NOW, addedMs: 60, origin: "crowd", topic: "isp:ptcl:me" },
      NOW,
    );
    await reevaluateNewsIncidents(env, NOW + MINUTE);
    const news = await rows<{ status: string }>("SELECT status FROM incidents WHERE topic = 'news'");
    expect(news[0].status).toBe("active");
  });

  it("dedupes by link and by headline", async () => {
    const all = selectCandidates(feeds, NOW);
    const dawnItems = all.filter((c) => c.publisher === "Dawn");
    expect((await ingestCandidates(env, dawnItems, NOW)).stored).toBe(1);
    expect((await ingestCandidates(env, dawnItems, NOW + MINUTE)).stored).toBe(0);
    const sameTitle = dawnItems.map((c) => ({ ...c, link: "https://dawn.com/news/other-url", publisher: "Dawn" }));
    expect((await ingestCandidates(env, sameTitle, NOW + 2 * MINUTE)).stored).toBe(0);
    expect(await rows("SELECT * FROM news_items")).toHaveLength(1);
  });

  it("auto-resolves 72 h after the last item unless the crowd still shows a rise", async () => {
    const all = selectCandidates(feeds, NOW);
    await ingestCandidates(env, all.slice(0, 2), NOW);
    expect(await reevaluateNewsIncidents(env, NOW + 71 * HOUR)).toEqual([]);
    // crowd still rising -> stays open
    const later = NOW + 73 * HOUR;
    const crowdId = await createIncident(
      env,
      { kind: "game", status: "active", title: "g", detail: "", isps: [], regions: ["me"], startedAt: later, addedMs: 40, origin: "crowd", topic: "game:me" },
      later,
    );
    expect(await reevaluateNewsIncidents(env, later)).toEqual([]);
    await env.DB.prepare("UPDATE incidents SET status = 'resolved' WHERE id = ?").bind(crowdId).run();
    const resolved = await reevaluateNewsIncidents(env, later + MINUTE);
    expect(resolved).toHaveLength(1);
    expect((await rows<{ status: string }>("SELECT status FROM incidents WHERE topic = 'news'"))[0].status).toBe("resolved");
  });
});

describe("IODA", () => {
  const t = Math.floor(NOW / 1000);
  const alert = (datasource: string, time: number, level: string, value = 4000, historyValue = 6000) => ({
    datasource,
    entity: { code: "PK", name: "Pakistan", type: "country", subnames: [], attrs: {} },
    time,
    level,
    condition: level === "normal" ? "normal" : "< 0.8",
    value,
    historyValue,
    method: "median",
  });

  it("parses alerts and detects an ongoing outage per datasource", () => {
    const alerts = parseIodaAlerts({ type: "outages.alerts", data: [alert("bgp", t - 3000, "critical"), alert("bgp", t - 1200, "normal"), alert("ping-slash24", t - 600, "critical", 3000, 6000)] })!;
    expect(alerts).toHaveLength(3);
    expect(ongoingOutage(alerts, NOW)).toEqual({ datasources: ["ping-slash24"], worstRatio: 0.5 });
    expect(ongoingOutage([alert("bgp", t - 3 * 3600, "critical")].map((a) => parseIodaAlerts({ data: [a] })![0]), NOW)).toBeNull();
    expect(parseIodaAlerts({ error: "x" })).toBeNull();
  });

  it("runNews: feeds + IODA country/ASN signals create the right incidents", async () => {
    const byUrl: Record<string, string> = {
      "https://www.dawn.com/feeds/home": dawn,
      "https://propakistani.pk/feed/": propk,
      "https://www.techjuice.pk/feed/": techjuice,
      "https://tribune.com.pk/feed/home": tribune,
      "https://www.brecorder.com/feeds/latest-news": brecorder,
    };
    const empty = '<?xml version="1.0"?><rss version="2.0"><channel><title>x</title></channel></rss>';
    const { calls } = mockFetch((url) => {
      if (url.hostname === "api.ioda.inetintel.cc.gatech.edu") {
        const type = url.searchParams.get("entityType");
        const code = url.searchParams.get("entityCode");
        if (type === "country" && code === "PK") return jsonResponse({ type: "outages.alerts", data: [alert("ping-slash24", t - 900, "critical")] });
        if (type === "asn" && code === "17557") {
          return jsonResponse({ type: "outages.alerts", data: [alert("bgp", t - 900, "critical", 9000, 10000), alert("ping-slash24", t - 600, "critical", 9000, 10000)] });
        }
        if (type === "asn" && code === "9541") return jsonResponse({ type: "outages.alerts", data: [alert("bgp", t - 900, "critical", 9900, 10000)] });
        return jsonResponse({ type: "outages.alerts", data: [] });
      }
      if (url.toString() === "https://tribune.com.pk/feed/technology") return new Response("oops", { status: 500 });
      const xml = byUrl[url.toString()];
      return new Response(xml ?? empty, { headers: { "Content-Type": "application/rss+xml" } });
    });
    const report = await runNews(env, NOW);
    expect(calls.filter((u) => u.includes("ioda")).length).toBe(9); // PK + 8 ASNs
    expect(report.feedsOk).toBe(FEEDS.length - 1);
    expect(report.feedsFailed).toEqual(["https://tribune.com.pk/feed/technology"]);
    expect(report.matched).toBe(5);
    expect(report.stored).toBe(5);
    expect(report.ioda).toEqual({ country: true, asns: [17557], failed: false });

    const news = await rows<{ id: string; status: string; kind: string; title: string }>("SELECT * FROM incidents WHERE topic = 'news'");
    expect(news).toHaveLength(1);
    expect(news[0]).toMatchObject({ status: "active", kind: "cable" });
    expect(news[0].title).toBe("SMW-4 and 2Africa cable faults: slow international internet");
    const pubs = await rows<{ publisher: string }>("SELECT DISTINCT publisher FROM incident_sources WHERE incident_id = ? ORDER BY publisher", news[0].id);
    expect(pubs.map((p) => p.publisher)).toEqual(["Business Recorder", "Dawn", "Express Tribune", "IODA", "ProPakistani", "TechJuice"]);

    const ptcl = await rows<{ kind: string; status: string; isps: string; origin: string; title: string }>("SELECT * FROM incidents WHERE topic = 'ioda:asn:17557'");
    expect(ptcl[0]).toMatchObject({ kind: "isp", status: "possible", isps: '["ptcl"]', origin: "ioda", title: "PTCL: connectivity drop detected by IODA" });
    expect(await rows("SELECT * FROM incidents WHERE topic = 'ioda:asn:9541'")).toHaveLength(0); // weak single-source dip ignored

    // Second run: nothing new is stored, and the IODA ASN incident resolves once IODA is normal.
    vi.restoreAllMocks();
    mockFetch((url) =>
      url.hostname === "api.ioda.inetintel.cc.gatech.edu"
        ? jsonResponse({ type: "outages.alerts", data: [] })
        : new Response(byUrl[url.toString()] ?? empty),
    );
    const again = await runNews(env, NOW + 15 * MINUTE);
    expect(again.stored).toBe(0);
    expect((await rows<{ status: string }>("SELECT status FROM incidents WHERE topic = 'ioda:asn:17557'"))[0].status).toBe("resolved");
  });
});
