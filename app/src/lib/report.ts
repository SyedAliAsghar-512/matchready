// Builds the ISP report model used by the live preview and the WhatsApp-ready text.
// (Inside Tauri the PDF itself is produced by report_build in Rust from the same inputs.)
import type { CheckReport, RegionId, Settings } from './types';
import type { ReportOptions } from './extra-types';
import { PTA, REGION_NAME, ispById } from './config';
import { dateTime, maskIp, ms, pct } from './format';

export interface ReportModel {
  isp: string; asn: number | null; city: string | null; accountId: string | null;
  setup: string; routerModel: string | null; wanIp: string; publicIp: string; cgnat: string;
  region: RegionId; regionName: string;
  rows: { label: string; at: string; peak: boolean; pingMs: number | null; jitterMs: number | null; lossPct: number | null; gameMs: number | null; loadedAddedMs: number | null }[];
  physicsMinMs: number | null;
  server: { ip: string; where: string } | null;
  route: { problemHop: number | null; via: string | null; extraMs: number | null; hops: { ttl: number; label: string; ip: string; ms: number | null; city: string | null; problem: boolean }[] } | null;
  speed: { measured: number | null; packageMbps: number | null };
  fibreRxDbm: number | null;
  dsl: ReportOptions['dsl'] | null;
  request: string;
  ticket: ReportOptions['ticket'] | null;
  contacts: { kind: string; value: string }[];
  samples: (number | null)[];
}

const isPeak = (iso: string) => {
  const h = new Date(iso).getHours();
  return h >= 19 || h === 0;
};

/** Fill the {placeholders} used by content/isp-report.json request texts. */
export function fillRequest(text: string, m: Omit<ReportModel, 'request'>): string {
  const num = (v: number) => v.toLocaleString('en-US');
  const minus = (v: number) => (v < 0 ? `\u2212${Math.abs(v)}` : String(v));
  const values: Record<string, string> = {
    serverIp: m.server?.ip ?? m.route?.hops[m.route.hops.length - 1]?.ip ?? 'the game server',
    dataCenter: m.server?.where ? `${m.server.where.split(', ')[1] ?? m.server.where} (${m.server.where.split(', ')[0]})` : `${m.regionName} game servers`,
    hop: m.route?.problemHop != null ? String(m.route.problemHop) : 'the marked hop',
    measured: m.speed.measured != null ? `${Math.round(m.speed.measured)} Mbps` : 'the measured speed',
    package: m.speed.packageMbps != null ? `${m.speed.packageMbps} Mbps` : 'my package speed',
    rxDbm: m.fibreRxDbm != null ? minus(m.fibreRxDbm) : '(not measured)',
    snr: m.dsl ? String(m.dsl.snrDb) : '(not measured)',
    crc: m.dsl ? num(m.dsl.crcErrors) : '(not measured)',
  };
  return text.replace(/\{(\w+)\}/g, (all, k: string) => values[k] ?? all);
}

export function buildReportModel(reports: CheckReport[], o: ReportOptions, settings: Settings): ReportModel {
  const sorted = [...reports].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const main = [...sorted].reverse().find((r) => r.route) ?? sorted[sorted.length - 1];
  const region = settings.gameRegion;
  const isp = main?.isp;
  const cfg = ispById(isp?.id ?? settings.ispOverride);
  const hide = o.hideIps;
  const link = main?.link;
  const wired = link?.kind === 'ethernet';
  const phoneWired = settings.phoneConnection === 'ethernet';
  const setup = wired
    ? phoneWired ? 'Fully wired: Phone → Ethernet → PC → Ethernet → Router' : 'PC on Ethernet → Router (phone on Wi-Fi)'
    : 'PC on Wi-Fi → Router';
  const rp = (r: CheckReport) => r.regions.find((x) => x.regionId === region) ?? null;
  const rows = sorted.map((r) => {
    const reg = rp(r);
    return {
      label: r.kind === 'quick' ? 'Quick check' : r.kind === 'full' ? 'Full check' : 'Deep check',
      at: r.startedAt,
      peak: isPeak(r.startedAt),
      pingMs: reg?.estimate?.medianMs ?? null,
      jitterMs: r.internet?.jitterMs ?? null,
      lossPct: r.internet?.lossPct ?? null,
      gameMs: reg?.gameMs ?? null,
      loadedAddedMs: r.bufferbloat?.download.addedMs ?? null,
    };
  });
  const srv = main?.servers?.find((s) => s.server.regionId === region && s.server.kind === 'match') ?? null;
  const route = main?.route
    ? {
        problemHop: main.route.problemHop,
        via: main.route.detour?.via ?? null,
        extraMs: main.route.detour?.extraMs ?? null,
        hops: main.route.hops.map((h) => ({
          ttl: h.ttl, label: h.label, ip: h.ip ? maskIp(h.ip, hide && h.ttl <= 2) : '*', ms: h.stats.medianMs, city: h.city,
          problem: h.ttl === main.route!.problemHop,
        })),
      }
    : null;
  const srvIp = srv ? maskIp(srv.server.ip, hide) : null;
  const model: Omit<ReportModel, 'request'> = {
    isp: isp?.brand ?? cfg?.brand ?? 'Your ISP',
    asn: isp?.asn ?? null,
    city: settings.city,
    accountId: o.accountId?.trim() || null,
    setup,
    routerModel: main?.routerInfo?.model ? `${main.routerInfo.manufacturer ?? ''} ${main.routerInfo.model}`.trim() : null,
    wanIp: maskIp(main?.nat?.wanIp, hide),
    publicIp: maskIp(main?.nat?.publicIp, hide),
    cgnat: main?.nat ? (main.nat.cgnat === 'yes' ? 'Yes' : main.nat.cgnat === 'likely' ? 'Likely' : main.nat.cgnat === 'no' ? 'No' : 'Unknown') : 'Not checked',
    region, regionName: REGION_NAME[region],
    rows,
    physicsMinMs: main ? rp(main)?.physicsMinMs ?? null : null,
    server: srv ? { ip: srvIp!, where: `${srv.server.owner ?? 'Unknown owner'}, ${srv.server.city ?? 'unknown city'}` } : null,
    route,
    speed: { measured: main?.bufferbloat?.download.mbps ?? null, packageMbps: settings.packageMbps },
    fibreRxDbm: o.fibreRxDbm ?? null,
    dsl: o.dsl ?? null,
    ticket: o.ticket ?? null,
    contacts: (isp?.contacts?.length ? isp.contacts : cfg?.contacts ?? []).map((c) => ({ kind: c.kind, value: c.value })),
    samples: main?.internet?.samples ?? [],
  };
  return { ...model, request: fillRequest(o.request, model) };
}

export function buildWhatsappText(reports: CheckReport[], o: ReportOptions, settings: Settings): string {
  const m = buildReportModel(reports, o, settings);
  const L: string[] = [];
  L.push(`${m.isp} complaint: unstable connection for online gaming`);
  if (m.accountId) L.push(`Account ID: ${m.accountId}`);
  if (m.ticket?.number) L.push(`Previous ticket: ${m.ticket.number}`);
  L.push(`City: ${m.city ?? 'not set'} · Setup: ${m.setup}`);
  if (m.routerModel) L.push(`Router/ONT: ${m.routerModel}`);
  L.push('');
  L.push(`Measurements to ${m.regionName} game servers:`);
  for (const r of m.rows) {
    L.push(`• ${dateTime(r.at)} (${r.peak ? 'peak' : 'off-peak'}): ping ${ms(r.pingMs)} ms, jitter ${ms(r.jitterMs)} ms, loss ${pct(r.lossPct)}%${r.loadedAddedMs != null ? `, +${ms(r.loadedAddedMs)} ms under load` : ''}`);
  }
  const near = m.physicsMinMs != null && m.rows.some((r) => r.gameMs != null && r.gameMs < m.physicsMinMs!);
  if (m.physicsMinMs != null && !near) L.push(`• Physics minimum for this distance: ${m.physicsMinMs} ms`);
  if (m.route?.via) L.push(`• Route goes via ${m.route.via}, adding about ${m.route.extraMs} ms (problem starts at hop ${m.route.problemHop})`);
  else if (m.route?.problemHop) L.push(`• Delay starts at hop ${m.route.problemHop} on the route`);
  if (m.server) L.push(`• Game server: ${m.server.ip} (${m.server.where})`);
  if (m.fibreRxDbm != null) L.push(`• Fibre signal (ONT Rx): ${m.fibreRxDbm} dBm`);
  if (m.dsl) L.push(`• DSL: SNR margin ${m.dsl.snrDb} dB, attenuation ${m.dsl.attenuationDb} dB, CRC errors ${m.dsl.crcErrors}`);
  if (m.speed.measured != null && m.speed.packageMbps) L.push(`• Download ${Math.round(m.speed.measured)} Mbps on a ${m.speed.packageMbps} Mbps package`);
  L.push(`PTA limits: jitter ${PTA.limits.jitterMs} ms, packet loss ${PTA.limits.lossPct}%.`);
  L.push('');
  L.push(`Request: ${m.request}`);
  L.push('');
  L.push('Measured with MatchReady (free network checker).');
  return L.join('\n');
}
