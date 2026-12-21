import { useEffect, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { Activity, AppWindow, BatteryCharging, Building2, Globe2, Layers, Network as NetIcon, Route as RouteIcon, ShieldOff, Users } from 'lucide-react';
import type { AppNetUse, BusyInfo, Hop, RegionId, RouteTrace, RouterInfo } from '../lib/types';
import type { NetworkInfoBundle } from '../lib/extra-types';
import { api, events } from '../lib/api';
import { loadFound } from '../lib/found';
import { useApp } from '../lib/store';
import { REGIONS, REGION_NAME } from '../lib/config';
import { duration, maskIp, ms } from '../lib/format';
import { HopList } from '../components/HopList';
import { IC, KV, Note, PageHead, Spinner, Stagger, Status } from '../components/ui';
import './network.css';

export function NetworkPage() {
  const settings = useApp((s) => s.settings)!;
  const nav = useNavigate();
  const [region, setRegion] = useState<RegionId>(settings.gameRegion);
  const [hops, setHops] = useState<Hop[]>([]);
  const [route, setRoute] = useState<RouteTrace | null>(null);
  const [tracing, setTracing] = useState(false);
  const [info, setInfo] = useState<NetworkInfoBundle | null>(null);
  const [router, setRouter] = useState<RouterInfo | null>(null);
  const [busy, setBusy] = useState<BusyInfo | null>(null);
  const [apps, setApps] = useState<AppNetUse[] | null>(null);
  const hide = settings.hideIpsInReports;

  useEffect(() => {
    api.getNetworkInfo().then(setInfo).catch(() => undefined);
    api.getRouterInfo().then(setRouter).catch(() => undefined);
    api.getBusy().then(setBusy).catch(() => undefined);
    api.getPcApps().then(setApps).catch(() => setApps([]));
  }, []);

  const [traceTarget, setTraceTarget] = useState<{ ip: string; label: string; real: boolean } | null>(null);
  const trace = () => {
    setHops([]);
    setRoute(null);
    setTracing(true);
    const off = events.onTraceHop((h) => setHops((x) => [...x.filter((y) => y.ttl !== h.ttl), h].sort((a, b) => a.ttl - b.ttl)));
    // Prefer the real game server this player found for the region (confirmed first, nearest first).
    // only servers whose region the player confirmed against the game's own list
    const own = loadFound()
      .filter((f) => f.regionId === region && !f.guessed)
      .sort((a, b) => (a.rttMs ?? 9999) - (b.rttMs ?? 9999))[0];
    setTraceTarget(own ? { ip: own.ip, label: `game server ${own.ip}${own.city ? `, ${own.city}` : own.country === 'PK' ? ', Pakistan' : ''}`, real: true } : null);
    const target = own?.ip ?? REGIONS.find((r) => r.id === region)?.targets[0].host ?? '1.1.1.1';
    api.traceRoute(target).then((r) => {
      setRoute(r);
      setHops(r.hops);
    }).finally(() => {
      off();
      setTracing(false);
    });
  };
  useEffect(trace, [region]); // eslint-disable-line react-hooks/exhaustive-deps

  const problem = route?.hops.find((h) => h.ttl === route.problemHop);
  const nat = info?.nat;
  const uptime = router?.uptimeSec ?? null;
  const recentRestart = uptime != null && uptime < 1800;
  const heavyApps = (apps ?? []).filter((a) => a.note);

  return (
    <div className="page">
      <PageHead title="Network" sub="Everything between this PC and the game server, in plain words." />

      <section className="card">
        <div className="card-head">
          <h3><RouteIcon {...IC} className="dim" /> Route to {REGION_NAME[region]}{traceTarget ? <span className="dim small"> · {traceTarget.label} (found by you)</span> : <span className="dim small"> · cloud data center (estimate)</span>}</h3>
          <div className="row">
            <select className="select" style={{ width: 180, height: 30 }} value={region} onChange={(e) => setRegion(e.target.value as RegionId)} aria-label="Region to trace">
              {REGIONS.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </select>
            <button className="btn sm" onClick={trace} disabled={tracing}>{tracing ? <><Spinner /> Tracing</> : 'Trace again'}</button>
          </div>
        </div>
        {route && (
          <div className="route-summary">
            {problem ? (
              <Status level="okay">Delay starts at hop {problem.ttl}: {problem.label}{problem.city ? ` (${problem.city})` : ''}</Status>
            ) : <Status level="good">No hop adds unusual delay</Status>}
            {route.detour && <span className="muted">The route goes via <strong className="t1">{route.detour.via}</strong>, about <span className="num">{route.detour.extraMs}</span> ms more than a direct path.</span>}
          </div>
        )}
        {hops.length > 0 ? <HopList hops={hops} hideIps={hide} /> : <p className="muted row gap-8"><Spinner /> Finding each hop on the way…</p>}
        {route?.detour && (
          <div className="row mt-12">
            <button className="btn sm" onClick={() => nav('/reports?request=route-detour')}>Ask {info?.isp.brand ?? 'your ISP'} to fix the route</button>
            <span className="dim small">A detour is your ISP's routing choice; only they can change it.</span>
          </div>
        )}
      </section>

      <div className="net-grid section">
        <Stagger i={0} className="card">
          <h3><Layers {...IC} className="dim" /> NAT and CGNAT</h3>
          {nat ? (
            <>
              <div className="mt-12"><KV rows={[
                ['CGNAT', <Status level="info">{nat.cgnat === 'yes' ? 'Yes' : nat.cgnat === 'likely' ? 'Likely' : nat.cgnat === 'no' ? 'No' : 'Unknown'}</Status>],
                ['NAT type', nat.natType[0].toUpperCase() + nat.natType.slice(1)],
                ['Double NAT', nat.doubleNat ? 'Yes' : 'No'],
                ['UPnP', nat.upnp ? 'On' : 'Off'],
                ['Router WAN IP', <span className="mono small">{maskIp(nat.wanIp, hide)}</span>],
                ['Public IP', <span className="mono small">{maskIp(nat.publicIp, hide)}</span>],
              ]} /></div>
              <p className="muted small mt-12">{nat.cgnat === 'yes' || nat.cgnat === 'likely' ? 'Your ISP shares one public address between many homes. This does not raise PUBG MOBILE ping — the game connects out to its servers, which CGNAT handles fine.' : 'You have your own public address.'}</p>
            </>
          ) : <Spinner />}
        </Stagger>

        <Stagger i={1} className="card">
          <h3><Building2 {...IC} className="dim" /> Your ISP</h3>
          {info ? (
            <>
              <div className="mt-12"><KV rows={[
                ['Provider', info.isp.brand],
                ['Network', info.isp.asn ? `AS${info.isp.asn}` : '–'],
                ['Type', info.isp.mobile ? 'Mobile (4G/5G)' : 'Fixed line'],
                ['City', info.isp.city ?? '–'],
                ...info.isp.contacts.map((c) => [c.kind === 'phone' ? 'Helpline' : c.kind[0].toUpperCase() + c.kind.slice(1), <span>{c.value}{!c.verified && <span className="dim small"> (unverified)</span>}</span>] as [string, ReactNode]),
              ]} /></div>
              <p className="dim small mt-12 ellipsis" title={info.isp.asName ?? ''}>{info.isp.asName}</p>
            </>
          ) : <Spinner />}
        </Stagger>

        <Stagger i={2} className="card">
          <h3><Globe2 {...IC} className="dim" /> DNS</h3>
          {info ? (
            <>
              <div className="mt-12"><KV rows={info.dns.map((d) => [d.label, <span className="num">{ms(d.medianMs)} ms</span>])} /></div>
              <p className="muted small mt-12">DNS only turns names into addresses before a connection starts. Switching DNS can speed up login a little; it cannot change your match ping.</p>
            </>
          ) : <Spinner />}
        </Stagger>

        <Stagger i={3} className="card">
          <h3><NetIcon {...IC} className="dim" /> IPv6 and MTU</h3>
          {info ? (
            <div className="mt-12"><KV rows={[
              ['IPv6', <Status level={info.ipv6.status === 'broken' ? 'okay' : 'info'}>{info.ipv6.status === 'working' ? 'Working' : info.ipv6.status === 'not-provided' ? 'Not provided by ISP' : 'Broken'}</Status>],
              ['Path MTU', <span className="num">{info.mtu.pathMtu ?? '–'} bytes</span>],
              ['MTU', <Status level={info.mtu.ok ? 'good' : 'okay'}>{info.mtu.ok ? 'Fine' : 'Low'}</Status>],
            ]} /><p className="muted small mt-12">{info.mtu.note} PUBG MOBILE plays fine on IPv4.</p></div>
          ) : <Spinner />}
        </Stagger>

        <Stagger i={4} className="card">
          <h3><ShieldOff {...IC} className="dim" /> VPN</h3>
          {info ? (
            info.vpn.active
              ? <><p className="mt-12"><Status level="okay">{info.vpn.name ?? 'A VPN'} is on</Status></p><p className="muted small mt-8">Game traffic goes through the VPN server first{info.vpn.addedMsEstimate ? `, adding about ${info.vpn.addedMsEstimate} ms` : ''}. Turn it off before you play.</p></>
              : <><p className="mt-12"><Status level="good">No VPN active</Status></p><p className="muted small mt-8">Game traffic goes straight to your ISP.</p></>
          ) : <Spinner />}
        </Stagger>

        <Stagger i={5} className="card">
          <h3><Users {...IC} className="dim" /> Busy network</h3>
          {busy ? (
            <>
              <p className="mt-12"><Status level={busy.busy ? 'okay' : 'good'}>{busy.busy ? 'Someone is downloading' : 'Quiet right now'}</Status></p>
              <div className="mt-8"><KV rows={[['Other devices, down', <span className="num">{busy.downMbps ?? '–'} Mbps</span>], ['Other devices, up', <span className="num">{busy.upMbps ?? '–'} Mbps</span>]]} /></div>
              <p className="muted small mt-8">{busy.method === 'upnp-counters' ? 'Read from your router\'s traffic counters.' : busy.method === 'router-ping' ? 'Estimated from how your router\'s ping rises.' : 'Your router does not share traffic counters.'}</p>
            </>
          ) : <Spinner />}
        </Stagger>

        <Stagger i={6} className="card net-wide">
          <h3><AppWindow {...IC} className="dim" /> Apps using internet on this PC</h3>
          {apps == null ? <Spinner /> : apps.length === 0 ? <p className="muted mt-8">Nothing heavy is running.</p> : (
            <table className="tbl dense mt-8">
              <tbody>
                {apps.map((a) => (
                  <tr key={a.name}>
                    <td style={{ fontWeight: 500 }}>{a.name}</td>
                    <td className="num dim">{a.connections} connections</td>
                    <td>{a.note ? <span className="c-okay">{a.note}</span> : <span className="dim">Idle</span>}</td>
                    <td className="small muted">{a.settingsHint ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {heavyApps.length > 0 && <p className="dim small mt-8">Pause them in their own settings before a match. MatchReady never closes other apps.</p>}
        </Stagger>

        <Stagger i={7} className="card">
          <h3><BatteryCharging {...IC} className="dim" /> Power and router uptime</h3>
          {router ? (
            <>
              <p className="mt-12">{uptime == null ? <Status level="info">Router does not report uptime</Status> : recentRestart ? <Status level="okay">Restarted {Math.round(uptime / 60)} min ago</Status> : <Status level="good">On for {duration(uptime)}</Status>}</p>
              <p className="muted small mt-8">{recentRestart ? 'A recent restart often means a power cut. Every restart takes a few minutes to settle.' : 'No sign of a recent power cut.'} A small UPS for the ONT and router keeps you online through load-shedding.</p>
              <button className="btn sm mt-12" onClick={() => nav('/fix?fix=ups-power')}><Activity size={14} strokeWidth={1.5} /> UPS guide</button>
            </>
          ) : <Spinner />}
        </Stagger>
      </div>
      {nat?.doubleNat && <Note kind="info">Two routers are doing NAT. It rarely affects ping, but can break voice chat. See the Fix Center for how to set bridge mode.</Note>}
    </div>
  );
}
