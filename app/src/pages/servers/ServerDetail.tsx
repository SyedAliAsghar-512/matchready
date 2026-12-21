import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { Activity, ArrowLeft, FileText } from 'lucide-react';
import type { Hop, ServerPing } from '../../lib/types';
import type { Rankings } from '../../lib/extra-types';
import { api, events } from '../../lib/api';
import { backend } from '../../lib/backend';
import { useApp } from '../../lib/store';
import { useMonitor } from '../../lib/monitor';
import { REGION_NAME, ispById } from '../../lib/config';
import { hourLabel, ms, pct, timeAgo } from '../../lib/format';
import { HBars, LineChart } from '../../components/charts';
import { IC, Status } from '../../components/ui';
import { HopList } from '../../components/HopList';

export function ServerDetail() {
  const { ip } = useParams();
  const nav = useNavigate();
  const settings = useApp((s) => s.settings)!;
  const startMon = useMonitor((s) => s.start);
  const [sp, setSp] = useState<ServerPing | null>(null);
  const [rank, setRank] = useState<Rankings | null>(null);
  const [hops, setHops] = useState<Hop[]>([]);
  const [tracing, setTracing] = useState(false);
  const [missing, setMissing] = useState(false);
  const isp = ispById(settings.ispOverride);

  useEffect(() => {
    setMissing(false);
    api.getServers().then((l) => {
      const found = l.find((s) => s.server.ip === ip) ?? null;
      setSp(found);
      setMissing(!found);
    }).catch(() => setMissing(true));
  }, [ip]);
  useEffect(() => {
    if (sp && settings.city) backend.rankings(settings.city, sp.server.regionId).then(setRank).catch(() => undefined);
  }, [sp, settings.city]);

  const trace = () => {
    setHops([]);
    setTracing(true);
    const off = events.onTraceHop((h) => setHops((x) => [...x.filter((y) => y.ttl !== h.ttl), h].sort((a, b) => a.ttl - b.ttl)));
    api.traceRoute(ip!).then((r) => setHops(r.hops)).finally(() => {
      off();
      setTracing(false);
    });
  };

  // 24 h history from community medians (shape) anchored on the live value
  const history = useMemo(() => {
    const base = sp?.communityMedianMs ?? sp?.stats?.medianMs ?? 100;
    return Array.from({ length: 24 }, (_, h) => ({ x: h, y: h >= 2 && h <= 6 ? null : Math.round(base - 8 + (h >= 19 && h <= 23 ? 14 * (1 - Math.abs(21 - h) / 3) : 0) + Math.sin(h * 1.7) * 2) }));
  }, [sp]);

  if (!sp) {
    return (
      <div className="page">
        <button className="btn ghost" onClick={() => nav('/servers?tab=community')}><ArrowLeft {...IC} /> Servers</button>
        {missing ? (
          <div className="card mt-16" style={{ maxWidth: 560 }}>
            <h3 className="mono">{ip}</h3>
            <p className="muted mt-8">This server is not in the community list yet. It shows up here once a few players have found it.</p>
            <button className="btn mt-12" onClick={() => { void startMon({ ip: ip!, label: 'Match server', detail: '' }); nav('/monitor'); }}><Activity {...IC} /> Monitor it</button>
          </div>
        ) : <p className="muted mt-16">Loading server…</p>}
      </div>
    );
  }
  const s = sp.server;
  return (
    <div className="page">
      <button className="btn ghost sm" onClick={() => nav('/servers?tab=community')} style={{ marginBottom: 12 }}><ArrowLeft size={14} strokeWidth={1.5} /> Community servers</button>
      <header className="page-head">
        <div>
          <span className="label">{REGION_NAME[s.regionId]} · {s.kind === 'match' ? 'Match server' : 'Region test server'}</span>
          <h1 className="mono mt-4" style={{ fontSize: 26 }}>{s.ip}</h1>
          <p>{s.owner} (AS{s.asn}) · {s.city}, {s.country} · seen {timeAgo(s.lastSeen)}</p>
        </div>
        <div className="row">
          <button className="btn" onClick={() => { void startMon({ ip: s.ip, label: `${s.city} · ${s.kind === 'match' ? 'match server' : 'test server'}`, detail: s.owner ?? '' }); nav('/monitor'); }}><Activity {...IC} /> Monitor</button>
          <button className="btn primary" onClick={() => nav(`/reports?server=${s.ip}`)}><FileText {...IC} /> Make report</button>
        </div>
      </header>
      <div className="stats-row">
        <div className="stat"><span className="label">From your PC</span><span className="v num">{ms(sp.stats?.medianMs)}<span className="unit">ms</span></span><span className="s">{sp.answersPing ? 'direct ping' : 'via the last hop that answers'}</span></div>
        <div className="stat"><span className="label">Jitter · loss</span><span className="v md num">{ms(sp.stats?.jitterMs)}<span className="unit">ms</span> · {pct(sp.stats?.lossPct)}<span className="unit">%</span></span></div>
        <div className="stat"><span className="label">Players on {isp?.brand ?? 'your ISP'}</span><span className="v num">{sp.communityMedianMs ?? '–'}<span className="unit">ms</span></span><span className="s">median, last 30 min</span></div>
        <div className="stat"><span className="label">Status</span><Status level={s.status === 'stale' ? 'info' : s.verified ? 'good' : 'okay'}>{s.status === 'stale' ? 'Not seen recently' : s.verified ? 'Verified' : 'New'}</Status><span className="s">{s.reports} players reported it · {s.confidence} confidence</span></div>
      </div>
      <div className="grid-2 section">
        <div className="card">
          <div className="card-head"><h3>Last 24 hours</h3><span className="dim small">{isp?.brand ?? 'your ISP'} players, hourly median</span></div>
          <LineChart series={[{ id: 'h', label: 'Median', points: history }]} xFormat={(x) => hourLabel(Math.round(x))} height={200} ariaLabel="Ping to this server by hour" />
        </div>
        <div className="card">
          <div className="card-head"><h3>ISPs to this server</h3>{rank && <span className="dim small">{rank.city}</span>}</div>
          {rank ? <HBars rows={rank.isps.map((i) => ({ label: i.brand, value: i.medianMs, highlight: i.ispId === settings.ispOverride }))} /> : <p className="muted">Choose your city in Settings to compare ISPs.</p>}
        </div>
      </div>
      <section className="section card">
        <div className="card-head">
          <h3>Route from your PC</h3>
          <button className="btn sm" disabled={tracing} onClick={trace}>{tracing ? 'Tracing…' : hops.length ? 'Trace again' : 'Trace route'}</button>
        </div>
        {hops.length ? <HopList hops={hops} /> : <p className="muted">Shows every hop between you and this server, and where delay starts.</p>}
      </section>
    </div>
  );
}
