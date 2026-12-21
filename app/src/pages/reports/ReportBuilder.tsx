import { useEffect, useMemo, useState } from 'react';
import { Copy, FileDown, MessageCircle, Phone, Mail, Globe } from 'lucide-react';
import type { CheckReport } from '../../lib/types';
import type { HistoryItem, Rankings, ReportOptions } from '../../lib/extra-types';
import { api, errorMessage } from '../../lib/api';
import { backend } from '../../lib/backend';
import { toast, useApp } from '../../lib/store';
import { useTickets } from '../../lib/tickets';
import { ISP_REPORT } from '../../lib/content';
import { PTA, ispById } from '../../lib/config';
import { buildReportModel, buildWhatsappText, fillRequest, type ReportModel } from '../../lib/report';
import { copyText } from '../../lib/platform';
import { KIND_META, cls, dateTime, ms, pct } from '../../lib/format';
import { Field, IC, Spinner, Toggle } from '../../components/ui';

// issue id -> content/isp-report.json request id
const REQUEST_FOR_ISSUE: Record<string, string> = {
  'route-detour': 'routing', 'ping-high-region': 'routing', 'route-problem-hop': 'line-check', 'loss-high': 'line-check', 'loss-bursts': 'line-check',
  'jitter-high': 'line-check', 'bufferbloat-isp': 'congestion', 'speed-below-package': 'speed', 'fibre-signal-weak': 'fibre-signal', 'dsl-line-bad': 'dsl-line', cgnat: 'public-ip',
};
const isPeak = (iso: string) => {
  const h = new Date(iso).getHours();
  return h >= 19 || h === 0;
};

export function ReportBuilder({ initialCheck, initialRequest }: { initialCheck: string | null; initialRequest: string | null }) {
  const settings = useApp((s) => s.settings)!;
  const update = useApp((s) => s.update);
  const tickets = useTickets((s) => s.tickets);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [reports, setReports] = useState<Record<string, CheckReport>>({});
  const [requestId, setRequestId] = useState<string>(ISP_REPORT.requests[0]?.id ?? '');
  const [hideIps, setHideIps] = useState(settings.hideIpsInReports);
  const [shot, setShot] = useState(true);
  const [account, setAccount] = useState(settings.accountId ?? '');
  const [busy, setBusy] = useState<'pdf' | 'text' | null>(null);
  const [rank, setRank] = useState<Rankings | null>(null);
  const openTicket = tickets.find((t) => t.status !== 'fixed');
  const line = useMemo(() => JSON.parse(localStorage.getItem('mr.lineStats') ?? '{}') as Pick<ReportOptions, 'fibreRxDbm' | 'dsl'>, []);
  const isp = ispById(settings.ispOverride);

  useEffect(() => {
    api.historyList(40).then((h) => {
      setHistory(h);
      const pre: string[] = [];
      if (initialCheck && h.some((x) => x.id === initialCheck)) pre.push(initialCheck);
      const full = h.find((x) => x.kind !== 'quick' && !pre.includes(x.id));
      if (!pre.length && full) pre.push(full.id);
      const otherSide = h.find((x) => !pre.includes(x.id) && pre[0] && isPeak(x.startedAt) !== isPeak(h.find((y) => y.id === pre[0])!.startedAt));
      if (otherSide) pre.push(otherSide.id);
      setSelected(pre);
    }).catch(() => undefined);
    if (settings.city) backend.rankings(settings.city, settings.gameRegion).then(setRank).catch(() => undefined);
  }, [initialCheck, settings.city, settings.gameRegion]);

  useEffect(() => {
    const key = initialRequest ? REQUEST_FOR_ISSUE[initialRequest] : null;
    if (!key) return;
    const r = ISP_REPORT.requests.find((x) => x.id === key);
    if (r) setRequestId(r.id);
  }, [initialRequest]);

  useEffect(() => {
    for (const id of selected) {
      if (!reports[id]) api.historyGet(id).then((r) => setReports((m) => ({ ...m, [id]: r }))).catch(() => undefined);
    }
  }, [selected, reports]);

  const request = ISP_REPORT.requests.find((r) => r.id === requestId)?.text ?? '';
  const options: ReportOptions = {
    hideIps, includeScreenshot: shot, request, accountId: account || undefined,
    fibreRxDbm: line.fibreRxDbm, dsl: line.dsl,
    ticket: openTicket ? { number: openTicket.number, openedAt: openTicket.openedAt } : undefined,
  };
  const chosen = selected.map((id) => reports[id]).filter(Boolean);
  const model = chosen.length ? buildReportModel(chosen, options, settings) : null;

  const savePdf = async () => {
    setBusy('pdf');
    try {
      if (account !== (settings.accountId ?? '')) void update({ accountId: account || null });
      const r = await api.reportBuild(selected, options);
      toast(`Saved ${r.pdfPath}`, 'good', { label: 'Open', run: () => void api.openPath(r.pdfPath) });
    } catch (e) {
      toast(`Could not make the PDF: ${errorMessage(e)}`, 'bad');
    } finally {
      setBusy(null);
    }
  };
  const copyWa = async () => {
    setBusy('text');
    try {
      const text = chosen.length ? buildWhatsappText(chosen, options, settings) : (await api.reportBuild(selected, options)).text;
      await copyText(text);
      toast('WhatsApp text copied. Paste it into your chat with the ISP.', 'good');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="rb">
      <aside className="rb-controls stack s-20">
        <p className="muted small">{ISP_REPORT.intro}</p>
        <section>
          <span className="label">Checks to include</span>
          <p className="dim small mt-4">Pick at least one peak (7 PM–midnight) and one off-peak check. It shows the problem isn't a one-off.</p>
          <div className="rb-checks mt-8">
            {history.slice(0, 12).map((h) => (
              <label key={h.id} className={cls('rb-check', selected.includes(h.id) && 'sel')}>
                <input type="checkbox" checked={selected.includes(h.id)} onChange={(e) => setSelected(e.target.checked ? [...selected, h.id] : selected.filter((x) => x !== h.id))} />
                <span className="stack s-4" style={{ flex: 1 }}>
                  <span>{dateTime(h.startedAt)}</span>
                  <span className="dim small">{KIND_META[h.kind].label} · score {h.score}</span>
                </span>
                <span className={cls('tag', isPeak(h.startedAt) ? 'okay' : '')}>{isPeak(h.startedAt) ? 'Peak' : 'Off-peak'}</span>
              </label>
            ))}
            {!history.length && <p className="muted small">No checks yet. Run a Full check first.</p>}
          </div>
        </section>
        <section>
          <span className="label">What you are asking for</span>
          <div className="choices mt-8" role="radiogroup" aria-label="Request">
            {ISP_REPORT.requests.map((r) => (
              <button key={r.id} role="radio" aria-checked={requestId === r.id} className="choice rb-req" onClick={() => setRequestId(r.id)}>
                <span className="radio" aria-hidden />
                <span className="stack s-4">
                  <span className="small">{r.when}</span>
                  {requestId === r.id && model && <span className="small dim">"{fillRequest(r.text, model)}"</span>}
                </span>
              </button>
            ))}
          </div>
          <p className="dim small mt-8">One clear request gets acted on. A list of complaints gets a scripted reply.</p>
        </section>
        <section className="stack s-12">
          <span className="label">Options</span>
          <label className="row between"><span>Hide IP addresses</span><Toggle checked={hideIps} onChange={setHideIps} label="Hide IP addresses" /></label>
          <label className="row between"><span>Include server-list screenshot</span><Toggle checked={shot} onChange={setShot} label="Include screenshot" /></label>
          <Field label="ISP account ID" hint="Only goes into the report. Never uploaded."><input className="input" value={account} onChange={(e) => setAccount(e.target.value)} placeholder="e.g. 0423xxxxxxx" /></Field>
          {openTicket && <p className="small muted">Previous ticket {openTicket.number} will be quoted.</p>}
          {(line.fibreRxDbm != null || line.dsl) && <p className="small muted">Line stats from Fix Center → Line checks will be added.</p>}
        </section>
        <div className="stack s-8">
          <button className="btn primary" disabled={!selected.length || !!busy} onClick={savePdf}>{busy === 'pdf' ? <Spinner /> : <FileDown {...IC} />} Save PDF</button>
          <button className="btn" disabled={!selected.length || !!busy} onClick={copyWa}>{busy === 'text' ? <Spinner /> : <MessageCircle {...IC} />} Copy WhatsApp text</button>
        </div>
        {isp && (
          <section>
            <span className="label">Contact {isp.brand}</span>
            <ul className="rb-contacts mt-8">
              {isp.contacts.length === 0 && <li className="muted small">We don't have a confirmed contact for {isp.brand} yet. Use the number on your bill.</li>}
              {isp.contacts.map((c) => (
                <li key={c.value}>
                  {c.kind === 'email' ? <Mail size={14} strokeWidth={1.5} /> : c.kind === 'web' ? <Globe size={14} strokeWidth={1.5} /> : c.kind === 'whatsapp' ? <MessageCircle size={14} strokeWidth={1.5} /> : <Phone size={14} strokeWidth={1.5} />}
                  <span className="num">{c.value}</span>
                  {!c.verified && <span className="dim small">unconfirmed</span>}
                  <span className="spacer" />
                  <button className="btn ghost sm icon" aria-label={`Copy ${c.value}`} onClick={() => copyText(c.value).then(() => toast('Copied', 'good'))}><Copy size={13} strokeWidth={1.5} /></button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </aside>
      <div className="rb-preview-wrap">
        <div className="row between" style={{ marginBottom: 10 }}>
          <span className="label">Preview</span>
          <span className="dim small">This is what your ISP will see</span>
        </div>
        {model ? <Paper m={model} rank={rank} shot={shot} /> : <div className="paper paper-empty"><Spinner /> Loading checks…</div>}
      </div>
    </div>
  );
}

function PaperChart({ samples }: { samples: (number | null)[] }) {
  const vals = samples.slice(-240);
  const ok = vals.filter((v): v is number => v != null);
  if (ok.length < 2) return null;
  const max = Math.max(...ok) * 1.1;
  const W = 480;
  const H = 70;
  let d = '';
  let pen = false;
  vals.forEach((v, i) => {
    if (v == null) { pen = false; return; }
    d += `${pen ? 'L' : 'M'}${((i / (vals.length - 1)) * W).toFixed(1)} ${(H - (v / max) * H).toFixed(1)}`;
    pen = true;
  });
  return (
    <svg viewBox={`0 0 ${W} ${H + 12}`} width="100%" className="paper-chart" role="img" aria-label="Ping over the test">
      <line x1="0" x2={W} y1={H - (15 / max) * H} y2={H - (15 / max) * H} stroke="#ccc" strokeDasharray="3 3" />
      <path d={d} fill="none" stroke="#0e7c74" strokeWidth="1.2" />
      <text x="0" y={H + 10} fontSize="8" fill="#777">Ping to Cloudflare during the check, {vals.length} probes</text>
    </svg>
  );
}

function Paper({ m, rank, shot }: { m: ReportModel; rank: Rankings | null; shot: boolean }) {
  const worstJitter = Math.max(...m.rows.map((r) => r.jitterMs ?? 0));
  const worstLoss = Math.max(...m.rows.map((r) => r.lossPct ?? 0));
  const peak = m.rows.filter((r) => r.peak);
  const off = m.rows.filter((r) => !r.peak);
  const near = m.physicsMinMs != null && m.rows.some((r) => r.gameMs != null && r.gameMs < m.physicsMinMs!);
  const avg = (rs: typeof m.rows) => (rs.length ? rs.reduce((a, r) => a + (r.pingMs ?? 0), 0) / rs.length : null);
  return (
    <article className="paper" aria-label="ISP report preview">
      <header className="paper-head">
        <div>
          <div className="paper-kicker">Internet quality report</div>
          <h2>{m.isp}{m.accountId ? ` · Account ${m.accountId}` : ''}</h2>
          <div className="paper-sub">{m.city ?? 'City not set'} · prepared {dateTime(new Date())}</div>
        </div>
        <div className="paper-brand">MatchReady</div>
      </header>
      <p className="paper-p">I am reporting a problem with my {m.isp} connection. The measurements below show it, with times, the route and PTA's limits.</p>
      <table className="paper-kv">
        <tbody>
          <tr><th>Setup</th><td>{m.setup}</td><th>Router / ONT</th><td>{m.routerModel ?? '–'}</td></tr>
          <tr><th>Router WAN IP</th><td>{m.wanIp}</td><th>Public IP</th><td>{m.publicIp}</td></tr>
          <tr><th>CGNAT</th><td>{m.cgnat}</td><th>Network</th><td>{m.asn ? `AS${m.asn}` : '–'}</td></tr>
          {m.server && <tr><th>Game server</th><td colSpan={3}>{m.server.ip} — {m.server.where}</td></tr>}
        </tbody>
      </table>
      <h3 className="paper-h">Measurements to {m.regionName} game servers</h3>
      <table className="paper-tbl">
        <thead><tr><th>Time</th><th /><th>Ping</th><th>Game shows</th><th>Jitter</th><th>Loss</th><th>Under load</th></tr></thead>
        <tbody>{m.rows.map((r) => (
          <tr key={r.at}><td>{dateTime(r.at)}</td><td>{r.peak ? 'Peak' : 'Off-peak'}</td><td>{ms(r.pingMs)} ms</td><td>{r.gameMs != null ? `${r.gameMs} ms` : '–'}</td><td>{ms(r.jitterMs)} ms</td><td>{pct(r.lossPct)}%</td><td>{r.loadedAddedMs != null ? `+${ms(r.loadedAddedMs)} ms` : '–'}</td></tr>
        ))}</tbody>
      </table>
      {peak.length > 0 && off.length > 0 && <p className="paper-p">Peak-hour ping averages {ms(avg(peak))} ms against {ms(avg(off))} ms off-peak.{m.physicsMinMs != null && !near && ` The physical minimum for this distance is ${m.physicsMinMs} ms.`}{near && ' The game shows a server close to me, so any delay above that is on the route.'}</p>}
      <PaperChart samples={m.samples} />
      {m.route && (
        <>
          <h3 className="paper-h">Route{m.route.via ? ` — detour via ${m.route.via} (+${m.route.extraMs} ms)` : ''}</h3>
          <table className="paper-tbl">
            <tbody>{m.route.hops.map((h) => (
              <tr key={h.ttl} className={h.problem ? 'paper-problem' : undefined}><td>{h.ttl}</td><td>{h.label}</td><td>{h.ip}</td><td>{h.city ?? ''}</td><td>{h.ms != null ? `${ms(h.ms)} ms` : '*'}</td><td>{h.problem ? 'delay starts here' : ''}</td></tr>
            ))}</tbody>
          </table>
        </>
      )}
      <h3 className="paper-h">PTA quality limits</h3>
      <table className="paper-tbl">
        <thead><tr><th>Measure</th><th>PTA limit</th><th>Measured (worst)</th><th>Result</th></tr></thead>
        <tbody>
          <tr><td>Jitter</td><td>{PTA.limits.jitterMs} ms</td><td>{ms(worstJitter)} ms</td><td>{worstJitter <= PTA.limits.jitterMs ? 'Within limit' : 'Over limit'}</td></tr>
          <tr><td>Packet loss</td><td>{PTA.limits.lossPct}%</td><td>{pct(worstLoss)}%</td><td>{worstLoss < PTA.limits.lossPct ? 'Within limit' : 'Over limit'}</td></tr>
          <tr><td>International latency</td><td>{PTA.limits.internationalLatencyMs} ms</td><td>{ms(Math.max(...m.rows.map((r) => r.pingMs ?? 0)))} ms</td><td>{Math.max(...m.rows.map((r) => r.pingMs ?? 0)) <= PTA.limits.internationalLatencyMs ? 'Within limit' : 'Over limit'}</td></tr>
        </tbody>
      </table>
      {rank && (
        <p className="paper-p">Other ISPs in {rank.city} to the same region: {rank.isps.filter((i) => i.brand !== m.isp).slice(0, 3).map((i) => `${i.brand} ${i.medianMs} ms`).join(', ')} (anonymous MatchReady users, median).</p>
      )}
      {(m.fibreRxDbm != null || m.dsl || (m.speed.measured && m.speed.packageMbps)) && (
        <p className="paper-p">
          {m.fibreRxDbm != null && `Fibre Rx power ${m.fibreRxDbm} dBm. `}
          {m.dsl && `DSL SNR margin ${m.dsl.snrDb} dB, attenuation ${m.dsl.attenuationDb} dB, ${m.dsl.crcErrors} CRC errors. `}
          {m.speed.measured && m.speed.packageMbps && `Download measured ${Math.round(m.speed.measured)} Mbps on a ${m.speed.packageMbps} Mbps package.`}
        </p>
      )}
      {shot && <div className="paper-shot">In-game server list screenshot (cropped) attached on page 2</div>}
      <div className="paper-request"><strong>Request:</strong> {m.request}</div>
      {m.ticket && <p className="paper-p">Previous ticket: {m.ticket.number}, opened {dateTime(m.ticket.openedAt)}.</p>}
      <footer className="paper-foot">{ISP_REPORT.disclaimer}</footer>
    </article>
  );
}
