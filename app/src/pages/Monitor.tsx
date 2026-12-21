import { useEffect, useMemo, useState } from 'react';
import { PictureInPicture2, Play, Square, X } from 'lucide-react';
import type { ServerPing } from '../lib/types';
import { api, isTauri } from '../lib/api';
import { monitorLive } from '../lib/live';
import { useMonitor, type MonitorTarget } from '../lib/monitor';
import { loadFound } from '../lib/found';
import { useApp } from '../lib/store';
import { REGION_NAME, REGIONS } from '../lib/config';
import { clock, duration, jitterLevel, lossLevel, ms, pct, pingLevel, worst } from '../lib/format';
import { LineChart, LiveChart } from '../components/charts';
import { IC, Note, PageHead, Status } from '../components/ui';
import './monitor.css';

const GUIDES = [{ v: 100, label: '100 ms — playable limit' }];

export function Monitor() {
  const settings = useApp((s) => s.settings)!;
  const { running, target, start, stop, spikes, result, clearResult, startedAt } = useMonitor();
  const [servers, setServers] = useState<ServerPing[]>([]);
  const [pick, setPick] = useState<string>('');
  const [userPicked, setUserPicked] = useState(false);
  const [now, setNow] = useState({ v: null as number | null, med: null as number | null, jit: null as number | null, loss: 0, n: 0 });

  useEffect(() => {
    api.getServers().then(setServers).catch(() => undefined);
  }, []);

  const targets: MonitorTarget[] = useMemo(() => {
    // 1) real game servers this player found with Find my server (nearest first)
    const found = loadFound()
      .slice()
      .sort((a, b) => Number(a.guessed) - Number(b.guessed) || (a.rttMs ?? 9999) - (b.rttMs ?? 9999))
      .map((f) => ({
        ip: f.ip,
        label: `${f.guessed ? 'Region not confirmed' : REGION_NAME[f.regionId]} · ${f.city ?? (f.country === 'PK' ? 'Pakistan' : f.owner ?? 'game server')} · found by you${f.rttMs != null ? ` · ${Math.round(f.rttMs)} ms` : ''}`,
        detail: `${f.kind === 'match' ? 'Match server' : 'Server-list ping server'} · ${f.owner ?? 'unknown owner'}${f.guessed ? ' · region not confirmed yet' : ''}`,
      }));
    const fromServers = servers
      .filter((s) => s.server.status !== 'stale')
      .sort((a, b) => (a.server.regionId === settings.gameRegion ? -1 : 0) - (b.server.regionId === settings.gameRegion ? -1 : 0))
      .map((s) => ({
        ip: s.server.ip,
        label: `${s.server.city ?? s.server.ip} · ${s.server.kind === 'match' ? 'match server' : 'region test server'}`,
        detail: `${REGION_NAME[s.server.regionId]} · ${s.server.owner ?? 'unknown owner'} · ${s.server.verified ? `verified by ${s.server.reports} players` : 'not verified yet'}`,
      }));
    const fromRegions = REGIONS.map((r) => ({
      ip: r.targets[0].host,
      label: `${r.name} estimate · ${r.targets[0].city}`,
      detail: `${r.targets[0].provider} cloud endpoint — not the game server itself`,
    }));
    const seen = new Set<string>();
    return [...found, ...fromServers, ...fromRegions].filter((t) => (seen.has(t.ip) ? false : (seen.add(t.ip), true)));
  }, [servers, settings.gameRegion]);

  useEffect(() => {
    if (!userPicked && targets.length) setPick(target?.ip ?? targets[0].ip);
  }, [targets, userPicked, target]);

  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => {
      const pts = monitorLive.points;
      const vals = pts.map((p) => p.v).filter((v): v is number => v != null);
      const sorted = [...vals].sort((a, b) => a - b);
      let j = 0;
      for (let i = 1; i < vals.length; i++) j += Math.abs(vals[i] - vals[i - 1]);
      setNow({
        v: pts[pts.length - 1]?.v ?? null,
        med: sorted.length ? sorted[sorted.length >> 1] : null,
        jit: vals.length > 1 ? j / (vals.length - 1) : null,
        loss: pts.length ? ((pts.length - vals.length) / pts.length) * 100 : 0,
        n: pts.length,
      });
    }, 500);
    return () => clearInterval(t);
  }, [running]);

  const selected = targets.find((t) => t.ip === pick);
  const openWidget = () => {
    if (isTauri) void api.showWidget();
    else window.open(`${location.pathname}${location.search}#/widget`, 'mr-widget', 'width=240,height=84');
  };

  return (
    <div className="page">
      <PageHead
        title="Live Monitor"
        sub="Keep this running during a match. Your PC pings the server every second, so you can see exactly when a spike happened."
        actions={<button className="btn" onClick={openWidget}><PictureInPicture2 {...IC} /> Floating widget</button>}
      />

      <section className="card mon-bar">
        <label className="field" style={{ flex: 1 }}>
          <span className="field-label">Target</span>
          <select className="select" value={pick} onChange={(e) => { setPick(e.target.value); setUserPicked(true); }} disabled={running}>
            {targets.map((t) => <option key={t.ip} value={t.ip}>{t.label} — {t.ip}</option>)}
          </select>
        </label>
        <div className="mon-detail dim small">{selected?.detail}</div>
        {running ? (
          <button className="btn" onClick={() => stop()}><Square size={14} strokeWidth={1.5} /> Stop</button>
        ) : (
          <button className="btn primary" disabled={!selected} onClick={() => selected && start(selected)}><Play size={14} strokeWidth={1.5} /> Start monitoring</button>
        )}
      </section>

      {(running || !result) && (
        <section className="card mt-16 mon-live">
          <div className="row between">
            <div className="stack s-4">
              <span className="label">{running ? `Live · ${target?.label}` : 'Not running'}</span>
              <span className="dim small">{running ? `Started ${clock(new Date(startedAt))} · ${duration((Date.now() - startedAt) / 1000)}` : 'Pick a target and press Start. Leave it on for the whole match.'}</span>
            </div>
            <div className="row" style={{ alignItems: 'baseline' }}>
              <span className={`big-num num mon-now c-${now.v == null ? 'info' : pingLevel(now.v)}`}>{running && now.v != null ? now.v : '–'}</span>
              <span className="unit" style={{ fontSize: 15 }}>ms</span>
            </div>
          </div>
          <LiveChart buffer={monitorLive} windowMs={60_000} height={280} minY={120} guides={GUIDES} ariaLabel="Live ping to the selected server" />
          <div className="stats-row">
            <div className="stat"><span className="label">Median</span><span className="v md num">{ms(now.med)}<span className="unit">ms</span></span></div>
            <div className="stat"><span className="label">Jitter</span><span className="v md num">{ms(now.jit)}<span className="unit">ms</span></span><Status level={jitterLevel(now.jit)} /></div>
            <div className="stat"><span className="label">Lost</span><span className="v md num">{pct(now.loss)}<span className="unit">%</span></span><Status level={lossLevel(now.n ? now.loss : null)} /></div>
            <div className="stat"><span className="label">Spikes</span><span className="v md num">{spikes.length}</span><span className="s">over median + 30 ms</span></div>
          </div>
          {spikes.length > 0 && (
            <div className="mon-spikes">
              <span className="label">Spike log</span>
              <div className="row wrap gap-8 mt-8">
                {spikes.slice(-12).reverse().map((s, i) => (
                  <span key={i} className="tag bad num">{clock(new Date(s.at))} · {s.ms} ms</span>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      {result && !running && <Timeline onClose={clearResult} />}

      <Note kind="info">
        <strong>Wired through your PC?</strong> When Find my server is capturing, the monitor also reads the game's own packet timing, so it catches jitter and loss bursts the ping cannot see.
      </Note>
    </div>
  );
}

function Timeline({ onClose }: { onClose: () => void }) {
  const result = useMonitor((s) => s.result)!;
  const spikes = useMonitor((s) => s.spikes);
  const calib = useApp((s) => s.settings?.calibration);
  const st = result.stats;
  const level = worst(pingLevel(st.medianMs), jitterLevel(st.jitterMs), lossLevel(st.lossPct));
  const problem = result.route?.hops.find((h) => h.ttl === result.route?.problemHop);
  const offset = calib?.me ?? null;
  return (
    <section className="card mt-16">
      <div className="card-head">
        <h3>After the match · {result.target.label}</h3>
        <button className="btn ghost sm icon" aria-label="Close timeline" onClick={onClose}><X size={14} strokeWidth={1.5} /></button>
      </div>
      <div className="row gap-24 wrap" style={{ marginBottom: 12 }}>
        <Status level={level}>{level === 'good' ? 'Stable match' : level === 'okay' ? (spikes.length ? 'Playable, with spikes' : 'Playable match') : 'Rough match'}</Status>
        <span className="muted small num">{duration(st.durationMs / 1000)} · median {ms(st.medianMs)} ms · jitter {ms(st.jitterMs)} ms · loss {pct(st.lossPct)}% · {spikes.length} spikes</span>
      </div>
      <LineChart
        series={[{ id: 'ping', label: 'Ping', points: result.samples.map((p) => ({ x: p.t / 1000, y: p.v })) }]}
        markers={spikes.map((s) => ({ x: s.t / 1000, label: `${s.ms} ms` }))}
        guides={[{ y: 100, label: '100 ms' }]}
        xFormat={(x) => `${Math.floor(x / 60)}:${String(Math.round(x % 60)).padStart(2, '0')}`}
        height={220}
        ariaLabel="Ping over the match with spikes marked"
      />
      <div className="grid-2 mt-16">
        <div className="inset">
          <span className="label">Where the spikes started</span>
          <p className="mt-8">{problem ? <>Hop {problem.ttl}: <strong>{problem.label}</strong>{problem.city ? ` (${problem.city})` : ''}. Hops before it stayed flat.</> : 'No single hop stood out. The spikes were spread along the route.'}</p>
        </div>
        <div className="inset">
          <span className="label">Game ms vs PC ms</span>
          <p className="mt-8">{offset != null ? <>The game usually shows about <strong className="num">{offset > 0 ? '+' : ''}{offset} ms</strong> compared to this PC's reading, so expect about <span className="num">{ms((st.medianMs ?? 0) + offset)}</span> ms in-game.</> : 'Save a game ping reading on Servers → Read game ping to compare.'}</p>
        </div>
      </div>
    </section>
  );
}
