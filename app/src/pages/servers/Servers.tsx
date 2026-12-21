import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { Lock, RefreshCw } from 'lucide-react';
import type { GameServer, RegionId, RegionPing, ServerPing } from '../../lib/types';
import type { MyServer, Rankings } from '../../lib/extra-types';
import { api, errorMessage } from '../../lib/api';
import { backend } from '../../lib/backend';
import { toast, useApp } from '../../lib/store';
import { ALL_REGIONS, REGION_LOCK_NOTE, REGION_NAME, REGION_SHORT, ispById } from '../../lib/config';
import { ms, pingStatus, timeAgo } from '../../lib/format';
import { lowPingNote, regionPlace } from '../../lib/regions';
import { HBars, Sparkline } from '../../components/charts';
import { Note, PageHead, Spinner, Status, Tabs, Toggle } from '../../components/ui';
import { FindServer } from './FindServer';
import { ReadPing } from './ReadPing';
import './servers.css';

type Tab = 'regions' | 'community' | 'find' | 'read';

export function Servers() {
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab) || 'regions';
  return (
    <div className="page">
      <PageHead title="Servers" sub="How far you are from each game region and from the real servers other players have found." />
      <div className="region-lock">
        <Lock size={14} strokeWidth={1.5} className="c-okay" />
        <span>{REGION_LOCK_NOTE}</span>
      </div>
      <Tabs<Tab>
        value={tab}
        onChange={(t) => setParams({ tab: t })}
        tabs={[
          { id: 'regions', label: 'Regions' },
          { id: 'community', label: 'Community servers' },
          { id: 'find', label: 'Find my server' },
          { id: 'read', label: 'Read game ping' },
        ]}
      />
      {tab === 'regions' && <RegionsTab />}
      {tab === 'community' && <CommunityTab />}
      {tab === 'find' && <FindServer />}
      {tab === 'read' && <ReadPing />}
    </div>
  );
}

function statusOf(s: GameServer): { level: 'good' | 'okay' | 'info'; text: string } {
  if (s.status === 'stale') return { level: 'info', text: 'Not seen recently' };
  if (s.verified) return { level: 'good', text: `Verified · ${s.reports}` };
  return { level: 'okay', text: `New · ${s.reports} report${s.reports === 1 ? '' : 's'}` };
}

function RegionsTab() {
  const settings = useApp((s) => s.settings)!;
  const [rows, setRows] = useState<RegionPing[]>([]);
  const [servers, setServers] = useState<ServerPing[]>([]);
  const [rank, setRank] = useState<Rankings | null>(null);
  const [live, setLive] = useState(true);
  const hist = useRef<Record<string, (number | null)[]>>({});
  const isp = ispById(settings.ispOverride);

  useEffect(() => {
    api.getServers().then(setServers).catch(() => undefined);
    if (settings.city) backend.rankings(settings.city, settings.gameRegion).then(setRank).catch(() => undefined);
  }, [settings.city, settings.gameRegion]);

  useEffect(() => {
    let dead = false;
    const load = () =>
      api.regionPings(ALL_REGIONS).then((r) => {
        if (dead) return;
        for (const x of r) {
          const h = (hist.current[x.regionId] ??= []);
          h.push(x.calibratedMs ?? x.estimate?.medianMs ?? null);
          if (h.length > 24) h.shift();
        }
        setRows(r);
      }).catch(() => undefined);
    void load();
    if (!live) return () => { dead = true; };
    const t = setInterval(load, 3000);
    return () => {
      dead = true;
      clearInterval(t);
    };
  }, [live]);

  const sorted = [...rows].sort((a, b) => (a.regionId === settings.gameRegion ? -1 : b.regionId === settings.gameRegion ? 1 : (a.calibratedMs ?? 999) - (b.calibratedMs ?? 999)));
  const testServer = (id: RegionId) => servers.find((s) => s.server.regionId === id && s.server.kind === 'region-test' && s.server.status !== 'stale');

  return (
    <>
      <div className="row between" style={{ marginBottom: 12 }}>
        <span className="muted small">Measured from this PC every 3 seconds. "Game says" is the last number you saved from the in-game server list.</span>
        <div className="row gap-8">
          <span className="small muted">Live</span>
          <Toggle checked={live} onChange={setLive} label="Live updates" />
        </div>
      </div>
      <div className="card flush">
        <table className="tbl">
          <thead>
            <tr>
              <th>Region</th><th>Server</th><th>Data center</th><th className="r">Game says</th><th className="r">Live from your PC</th>
              <th className="r">Players on {isp?.brand ?? 'your ISP'}</th><th>Status</th>
            </tr>
          </thead>
          <tbody>
            {sorted.length === 0 && Array.from({ length: 7 }, (_, i) => <tr key={i}><td colSpan={7}><span className="skeleton" /></td></tr>)}
            {sorted.map((r) => {
              const ts = testServer(r.regionId);
              const v = r.calibratedMs ?? r.estimate?.medianMs ?? null;
              const place = regionPlace(r, settings.country === 'PK');
              const st = pingStatus(v);
              return (
                <tr key={r.regionId} className={r.regionId === settings.gameRegion ? 'sel' : undefined}>
                  <td>
                    <span style={{ fontWeight: 500 }}>{r.name}</span>
                    {r.regionId === settings.gameRegion && <span className="tag accent" style={{ marginLeft: 8 }}>Yours</span>}
                  </td>
                  <td>
                    {ts ? <span className="mono small">{ts.server.ip}</span> : <span className="muted">Estimate</span>}
                    <span className="sub">{ts ? 'Region test server' : r.perTarget.map((p) => p.label.split('(')[1]?.replace(')', '')).filter(Boolean).join(' + ')}</span>
                  </td>
                  <td className={place.closer ? undefined : 'muted'}>{place.text}{place.closer && <span className="sub">game ping is below the {r.physicsMinMs} ms physics minimum to {place.assumedCity}</span>}</td>
                  <td className="r num">{r.gameMs != null ? <>{r.gameMs} <span className="dim">ms</span><span className="sub">{timeAgo(r.gameMsAt)}</span></> : <span className="dim">–</span>}</td>
                  <td className="r">
                    <span className="row gap-8" style={{ justifyContent: 'flex-end' }}>
                      <Sparkline values={hist.current[r.regionId] ?? []} width={56} height={18} />
                      <span className="num live-ms">{ms(v)}</span><span className="dim">ms</span>
                    </span>
                    <span className="sub num">{place.closer ? 'server is near you' : `fastest possible ${r.physicsMinMs ?? '–'} ms`}</span>
                  </td>
                  <td className="r num">{r.communityMedianMs != null ? <>{r.communityMedianMs} <span className="dim">ms</span></> : <span className="dim">–</span>}</td>
                  <td><Status level={st.level}>{st.word}</Status></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="dim small mt-8">Estimates use TCP connect time to cloud servers in each region (Tencent Cloud and AWS). PUBG MOBILE does not publish its server cities, so they are best guesses.</p>
      {sorted.filter((r) => regionPlace(r).closer).map((r) => <Note key={r.regionId} kind="info">{lowPingNote(r.regionId)} The game's own number wins over our estimate when they disagree.</Note>)}

      {rank && (
        <section className="section grid-2">
          <div className="card">
            <div className="card-head"><h3>ISPs in {rank.city} to {REGION_NAME[rank.region]}</h3><span className="dim small">median, last 7 days</span></div>
            <HBars rows={rank.isps.map((i) => ({ label: i.brand, value: i.medianMs, highlight: i.ispId === settings.ispOverride, sub: `${i.samples}` }))} />
          </div>
          <div className="card">
            <h3>Game problem or ISP problem?</h3>
            <p className="muted mt-8">If every ISP gets slower to one region at the same moment, the problem is on the game's side and no router fix will help. If only your ISP rises, it is your ISP's route.</p>
            <p className="mt-12 small"><Status level="good">Right now: no region-wide rise.</Status></p>
            <p className="dim small mt-8">Based on anonymous results from players who share them.</p>
          </div>
        </section>
      )}
    </>
  );
}

function CommunityTab() {
  const nav = useNavigate();
  const settings = useApp((s) => s.settings)!;
  const [list, setList] = useState<ServerPing[] | null>(null);
  const [region, setRegion] = useState<RegionId | 'all'>(settings.gameRegion);
  const [mode, setMode] = useState<string>('all');
  const [showStale, setShowStale] = useState(false);
  const [loading, setLoading] = useState(false);
  const isp = ispById(settings.ispOverride);

  const load = () => {
    setLoading(true);
    api.getServers().then(setList).catch(() => setList([])).finally(() => setLoading(false));
  };
  useEffect(load, []);

  const rows = useMemo(() => (list ?? []).filter((s) =>
    (region === 'all' || s.server.regionId === region) && (mode === 'all' || s.server.mode === mode) && (showStale || s.server.status !== 'stale'),
  ), [list, region, mode, showStale]);

  return (
    <>
      <YourServers community={list} onShared={load} />
      <div className="filters">
        <div className="chips">
          <button className="chip" aria-pressed={region === 'all'} onClick={() => setRegion('all')}>All regions</button>
          {ALL_REGIONS.map((r) => <button key={r} className="chip" aria-pressed={region === r} onClick={() => setRegion(r)}>{REGION_SHORT[r]}</button>)}
        </div>
        <span className="spacer" />
        <select className="select" style={{ width: 150 }} value={mode} onChange={(e) => setMode(e.target.value)} aria-label="Mode">
          <option value="all">All modes</option><option value="tdm">TDM</option><option value="classic">Classic</option><option value="arena">Arena</option>
        </select>
        <label className="row gap-8 small muted"><Toggle checked={showStale} onChange={setShowStale} label="Show not seen recently" />Old servers</label>
        <button className="btn sm icon" aria-label="Refresh" onClick={load}><RefreshCw size={14} strokeWidth={1.5} className={loading ? 'spin' : undefined} /></button>
      </div>
      <div className="card flush">
        <table className="tbl">
          <thead>
            <tr><th>Region</th><th>Server</th><th>Data center</th><th className="r">Game says</th><th className="r">Live from your PC</th><th className="r">Players on {isp?.brand ?? 'your ISP'}</th><th>Status</th></tr>
          </thead>
          <tbody>
            {rows.map((s) => {
              const st = statusOf(s.server);
              return (
                <tr key={s.server.ip} className="click" onClick={() => nav(`/servers/${s.server.ip}`)} tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && nav(`/servers/${s.server.ip}`)}>
                  <td>{REGION_SHORT[s.server.regionId]}</td>
                  <td><span className="mono small">{s.server.ip}</span><span className="sub">{s.server.kind === 'match' ? `Match server · ${s.server.mode === 'unknown' ? 'mode unknown' : s.server.mode.toUpperCase()}` : 'Region test server'}</span></td>
                  <td>{s.server.owner ?? 'Unknown owner'}<span className="sub">{placeOf(s.server)}</span></td>
                  <td className="r dim">–</td>
                  <td className="r num">
                    {ms(s.stats?.medianMs)} <span className="dim">ms</span>
                    {!s.answersPing && <span className="sub">via last hop</span>}
                  </td>
                  <td className="r num">{s.communityMedianMs != null ? <>{s.communityMedianMs} <span className="dim">ms</span></> : <span className="dim">–</span>}</td>
                  <td><Status level={st.level}>{st.text}</Status><span className="sub">seen {timeAgo(s.server.lastSeen)}</span></td>
                </tr>
              );
            })}
            {list && rows.length === 0 && <tr><td colSpan={7} className="muted" style={{ height: 64 }}>No servers match these filters yet. Use Find my server to add the one you play on.</td></tr>}
          </tbody>
        </table>
      </div>
      <Note kind="info">
        Servers are found by players using <strong>Find my server</strong>. One becomes Verified after 3 different players report it. Servers that ignore ping are measured to the last hop that answers.
      </Note>
    </>
  );
}

function placeOf(s: GameServer): string {
  const country = s.country === 'PK' ? 'Pakistan' : s.country;
  return [s.city, country].filter(Boolean).join(', ') || 'Location unknown';
}

/** The servers this player found and confirmed, with live ping and whether they are on the community list. */
function YourServers({ community, onShared }: { community: ServerPing[] | null; onShared: () => void }) {
  const nav = useNavigate();
  const [mine, setMine] = useState<MyServer[] | null>(null);
  const [sharing, setSharing] = useState(false);
  const refresh = () => { api.myServers().then(setMine).catch(() => setMine([])); };
  useEffect(refresh, []);
  if (!mine) return <div className="card tight muted small"><Spinner /> Checking the servers you found…</div>;
  const confirmed = mine.filter((m) => m.confirmed);
  const unconfirmed = mine.length - confirmed.length;
  if (mine.length === 0) return null;
  const onList = (ip: string) => (community ?? []).some((c) => c.server.ip === ip);
  const notShared = confirmed.filter((m) => !onList(m.server.ip));
  const share = async () => {
    setSharing(true);
    try {
      const out = await api.shareMyServers();
      const ok = out.filter((o) => o.accepted).length;
      const bad = out.filter((o) => !o.accepted);
      toast(bad.length ? `${ok} of ${out.length} servers added. ${bad.map((b) => `${b.ip}: ${b.reason ?? 'refused'}`).join(', ')}` : `${ok} servers added to the community list.`, bad.length ? 'info' : 'good');
      onShared();
    } catch (e) {
      toast(errorMessage(e), 'bad');
    } finally {
      setSharing(false);
    }
  };
  return (
    <section className="card flush your-servers">
      <div className="row your-head">
        <div>
          <h3>Your servers</h3>
          <p className="small muted">Found with Find my server on this computer. Regions are the ones you confirmed from the game's server list.</p>
        </div>
        <span className="spacer" />
        <button className="btn sm" onClick={refresh}>Ping again</button>
        {notShared.length > 0 && (
          <button className="btn sm primary" disabled={sharing} onClick={share}>{sharing ? <Spinner /> : null} Add {notShared.length} to community list</button>
        )}
      </div>
      {confirmed.length > 0 ? (
        <table className="tbl">
          <thead><tr><th>Region</th><th>Server</th><th>Owner and location</th><th className="r">Game showed</th><th className="r">Live from your PC</th><th>Community list</th></tr></thead>
          <tbody>
            {confirmed.map((m) => (
              <tr key={m.server.ip}>
                <td className="nowrap">{REGION_NAME[m.server.regionId]}</td>
                <td className="mono small">{m.server.ip}</td>
                <td>{m.server.owner ?? 'Unknown owner'}<span className="sub">{placeOf(m.server)}</span></td>
                <td className="r num">{m.gameMs != null ? <>{Math.round(m.gameMs)} <span className="dim">ms</span></> : <span className="dim">–</span>}</td>
                <td className="r num">{m.liveMs != null ? <>{ms(m.liveMs)} <span className="dim">ms</span></> : <span className="dim">no reply</span>}</td>
                <td>{onList(m.server.ip) ? <Status level="good">On the list</Status> : <span className="dim">Not shared yet</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="small muted your-empty">None confirmed yet.</p>
      )}
      {unconfirmed > 0 && (
        <p className="small muted your-empty">
          {unconfirmed} more found but their region isn't confirmed, so they stay private.{' '}
          <button className="btn link small" onClick={() => nav('/servers?tab=find')}>Confirm in Find my server</button>
        </p>
      )}
    </section>
  );
}
