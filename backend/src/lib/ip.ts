// IP parsing, canonical formatting and private / reserved / bogon detection.

export function parseIPv4(s: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  let n = 0;
  for (let i = 1; i <= 4; i++) {
    const part = m[i];
    if (part.length > 1 && part.startsWith("0")) return null; // no octal-looking octets
    const v = Number(part);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

export function formatIPv4(n: number): string {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
}

export function parseIPv6(input: string): bigint | null {
  let s = input.toLowerCase();
  if (s.length > 45 || s.length < 2) return null;
  if (s.includes("%")) return null; // zone ids are link-local only
  // Embedded IPv4 tail (e.g. ::ffff:1.2.3.4).
  let tail: number[] = [];
  const lastColon = s.lastIndexOf(":");
  if (s.slice(lastColon + 1).includes(".")) {
    const v4 = parseIPv4(s.slice(lastColon + 1));
    if (v4 === null) return null;
    tail = [v4 >>> 16, v4 & 0xffff];
    s = s.slice(0, lastColon + 1) + "0:0";
  }
  const dbl = s.split("::");
  if (dbl.length > 2) return null;
  const parseGroups = (part: string): number[] | null => {
    if (part === "") return [];
    const groups = part.split(":");
    const out: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = parseGroups(dbl[0]);
  const rest = dbl.length === 2 ? parseGroups(dbl[1]) : [];
  if (!head || !rest) return null;
  let groups: number[];
  if (dbl.length === 2) {
    const missing = 8 - head.length - rest.length;
    if (missing < 1) return null;
    groups = [...head, ...new Array(missing).fill(0), ...rest];
  } else {
    if (head.length !== 8) return null;
    groups = head;
  }
  if (tail.length) {
    groups[6] = tail[0];
    groups[7] = tail[1];
  }
  let n = 0n;
  for (const g of groups) n = (n << 16n) | BigInt(g);
  return n;
}

/** RFC 5952 canonical text form. */
export function formatIPv6(n: bigint): string {
  const groups: number[] = [];
  for (let i = 7; i >= 0; i--) groups.push(Number((n >> BigInt(i * 16)) & 0xffffn));
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLen && j - i >= 2) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestStart < 0) return hex.join(":");
  const left = hex.slice(0, bestStart).join(":");
  const right = hex.slice(bestStart + bestLen).join(":");
  return `${left}::${right}`;
}

export type ParsedIp = { version: 4; value: number; text: string } | { version: 6; value: bigint; text: string };

export function parseIp(s: unknown): ParsedIp | null {
  if (typeof s !== "string") return null;
  const t = s.trim();
  const v4 = parseIPv4(t);
  if (v4 !== null) return { version: 4, value: v4, text: formatIPv4(v4) };
  if (!t.includes(":")) return null;
  const v6 = parseIPv6(t);
  if (v6 === null) return null;
  return { version: 6, value: v6, text: formatIPv6(v6) };
}

const V4_BOGONS: [string, number][] = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT shared space
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link local
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast (deprecated)
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
];
const V4_RANGES = V4_BOGONS.map(([base, len]) => {
  const b = parseIPv4(base)!;
  const size = 2 ** (32 - len);
  return [b, b + size - 1] as const;
});

const V6_BOGONS: [string, number][] = [
  ["::", 128],
  ["::1", 128],
  ["::ffff:0:0", 96], // IPv4-mapped (checked as IPv4 instead)
  ["64:ff9b::", 96], // NAT64
  ["64:ff9b:1::", 48], // local NAT64
  ["100::", 64], // discard
  ["2001::", 23], // IETF protocol assignments (incl. Teredo)
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4
  ["3fff::", 20], // documentation (RFC 9637)
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link local
  ["fec0::", 10], // site local (deprecated)
  ["ff00::", 8], // multicast
];
const V6_RANGES = V6_BOGONS.map(([base, len]) => {
  const b = parseIPv6(base)!;
  const size = 1n << BigInt(128 - len);
  const start = (b >> BigInt(128 - len)) << BigInt(128 - len);
  return [start, start + size - 1n] as const;
});
const GLOBAL_UNICAST_START = parseIPv6("2000::")!;
const GLOBAL_UNICAST_END = parseIPv6("3fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff")!;

/** True for publicly routable unicast addresses (not private, reserved, documentation or bogon). */
export function isPublicIp(ip: ParsedIp): boolean {
  if (ip.version === 4) {
    return !V4_RANGES.some(([a, b]) => ip.value >= a && ip.value <= b);
  }
  if (ip.value >> 32n === 0xffffn) {
    return isPublicIp({ version: 4, value: Number(ip.value & 0xffffffffn), text: "" });
  }
  if (ip.value < GLOBAL_UNICAST_START || ip.value > GLOBAL_UNICAST_END) return false;
  return !V6_RANGES.some(([a, b]) => ip.value >= a && ip.value <= b);
}
