// Small, dependency-free RSS 2.0 / RSS 1.0 (RDF) / Atom parser. Tolerant of CDATA, entities,
// namespaces, missing fields and odd dates (e.g. Express Tribune's 2-digit years).

export interface FeedItem {
  title: string;
  link: string;
  /** Plain-text summary, used only for keyword matching and never stored. */
  summary: string;
  publishedAt: number | null;
}

const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  hellip: "…",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return m;
      try {
        return String.fromCodePoint(code);
      } catch {
        return m;
      }
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

/** Text content of an XML fragment: CDATA unwrapped, entities decoded, tags removed. */
export function textOf(fragment: string): string {
  let s = fragment.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, inner: string) => inner.replace(/&/g, "&amp;").replace(/</g, "&lt;"));
  // Entity-encoded HTML inside descriptions: decode once, strip tags, decode again.
  s = decodeEntities(s.replace(/<[^>]*>/g, " "));
  s = s.replace(/<[^>]*>/g, " ");
  s = decodeEntities(s);
  return s.replace(/\s+/g, " ").trim();
}

function firstTag(block: string, names: string[]): string | null {
  for (const name of names) {
    const re = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i");
    const m = re.exec(block);
    if (m) return m[1];
  }
  return null;
}

function atomLink(block: string): string | null {
  const links = [...block.matchAll(/<link\b([^>]*?)\/?>/gi)].map((m) => m[1]);
  let fallback: string | null = null;
  for (const attrs of links) {
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    if (!href) continue;
    const rel = /\brel\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    if (!rel || rel === "alternate") return decodeEntities(href);
    fallback ??= decodeEntities(href);
  }
  return fallback;
}

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/** Parses RFC 822 / 2822 dates (2- or 4-digit years, numeric or named zones) and ISO 8601. */
export function parseFeedDate(raw: string | null): number | null {
  if (!raw) return null;
  const s = raw.trim();
  const iso = /^\d{4}-\d{2}-\d{2}(T[\d:.]+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(s);
  if (iso) {
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : null;
  }
  const m = /^(?:[A-Za-z]{3},?\s+)?(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{2,4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([A-Za-z]{1,5}|[+-]\d{4})?/.exec(s);
  if (m) {
    const month = MONTHS[m[2].toLowerCase()];
    if (month === undefined) return null;
    let year = Number(m[3]);
    if (m[3].length === 2) year += year < 70 ? 2000 : 1900;
    let offsetMin = 0;
    const z = m[7];
    if (z && /^[+-]\d{4}$/.test(z)) {
      offsetMin = (z[0] === "-" ? -1 : 1) * (Number(z.slice(1, 3)) * 60 + Number(z.slice(3, 5)));
    } else if (z) {
      const zones: Record<string, number> = { GMT: 0, UT: 0, UTC: 0, Z: 0, PKT: 300, EST: -300, EDT: -240, CST: -360, CDT: -300, MST: -420, MDT: -360, PST: -480, PDT: -420 };
      offsetMin = zones[z.toUpperCase()] ?? 0;
    }
    const t = Date.UTC(year, month, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0)) - offsetMin * 60_000;
    return Number.isFinite(t) ? t : null;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

export function parseFeed(xml: string): FeedItem[] {
  const items: FeedItem[] = [];
  const blocks = [
    ...[...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].map((m) => ({ kind: "rss" as const, body: m[1] })),
    ...[...xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)].map((m) => ({ kind: "atom" as const, body: m[1] })),
  ];
  for (const b of blocks) {
    const titleRaw = firstTag(b.body, ["title"]);
    const title = titleRaw ? textOf(titleRaw) : "";
    let link: string | null = null;
    if (b.kind === "rss") {
      const l = firstTag(b.body, ["link"]);
      link = l ? textOf(l) : null;
      if (!link) {
        const guid = /<guid\b([^>]*)>([\s\S]*?)<\/guid>/i.exec(b.body);
        if (guid && !/isPermaLink\s*=\s*["']false["']/i.test(guid[1])) link = textOf(guid[2]);
      }
      if (!link) link = atomLink(b.body);
    } else {
      link = atomLink(b.body);
    }
    const summaryRaw = firstTag(b.body, ["description", "summary", "content:encoded", "content"]);
    const date = firstTag(b.body, ["pubDate", "dc:date", "published", "updated", "issued"]);
    if (!title || !link || !/^https?:\/\//i.test(link)) continue;
    items.push({
      title: title.slice(0, 300),
      link: link.trim(),
      summary: summaryRaw ? textOf(summaryRaw).slice(0, 2000) : "",
      publishedAt: parseFeedDate(date ? textOf(date) : null),
    });
  }
  return items;
}

/** Canonical link for dedupe: https, no fragment, no tracking parameters, no trailing slash. */
export function canonicalLink(link: string): string {
  try {
    const u = new URL(link);
    u.hash = "";
    u.protocol = "https:";
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|ref$|amp$)/i.test(k)) u.searchParams.delete(k);
    }
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
    let s = u.toString();
    if (s.endsWith("/")) s = s.slice(0, -1);
    return s;
  } catch {
    return link.trim();
  }
}

/** Title fingerprint for cross-feed dedupe ("SMW-4 cable fault..." == "SMW-4 Cable Fault ..."). */
export function titleKey(title: string): string {
  return title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .slice(0, 160);
}
