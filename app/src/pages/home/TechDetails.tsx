import { useState } from 'react';
import { Copy } from 'lucide-react';
import type { CheckReport, LatencyStats } from '../../lib/types';
import { bytes, maskIp, ms, pct } from '../../lib/format';
import { copyText } from '../../lib/platform';
import { toast, useApp } from '../../lib/store';
import { Drawer, KV, Tabs } from '../../components/ui';
import { Sparkline } from '../../components/charts';

type Tab = 'latency' | 'regions' | 'load' | 'route' | 'network' | 'wifi';

function StatsTable({ rows }: { rows: (LatencyStats | null | undefined)[] }) {
  const list = rows.filter((r): r is LatencyStats => !!r);
  return (
    <div className="card flush" style={{ overflow: 'auto' }}>
      <table className="tbl dense">
        <thead>
          <tr><th>Target</th><th>Method</th><th className="r">Sent</th><th className="r">Lost</th><th className="r">Min</th><th className="r">Median</th><th className="r">p95</th><th className="r">Max</th><th className="r">Jitter</th><th className="r">Spikes</th><th>Samples</th></tr>
        </thead>
        <tbody>
          {list.map((s, i) => (
            <tr key={i}>
              <td>{s.label}<span className="sub mono">{s.target}</span></td>
              <td className="dim">{s.method.toUpperCase()}</td>
              <td className="r num">{s.sent}</td>
              <td className="r num">{pct(s.lossPct)}%</td>
              <td className="r num">{ms(s.minMs)}</td>
              <td className="r num">{ms(s.medianMs)}</td>
              <td className="r num">{ms(s.p95Ms)}</td>
              <td className="r num">{ms(s.maxMs)}</td>
              <td className="r num">{ms(s.jitterMs)}</td>
              <td className="r num">{s.spikeCount}{s.periodicSpike ? ` · every ${s.periodicSpike.periodSec}s` : ''}</td>
              <td><Sparkline values={s.samples.slice(-120)} width={90} height={18} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function TechDetails({ open, onClose, report }: { open: boolean; onClose: () => void; report: CheckReport }) {
  const [tab, setTab] = useState<Tab>('latency');
  const hide = useApp((s) => !!s.settings?.hideIpsInReports);
  const r = report;
  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="Technical details"
      actions={
        <button className="btn sm" onClick={() => copyText(JSON.stringify(r, null, 2)).then(() => toast('Raw results copied as JSON', 'good'))}>
          <Copy size={14} strokeWidth={1.5} /> Copy JSON
        </button>
      }
    >
      <Tabs<Tab>
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'latency', label: 'Latency' }, { id: 'regions', label: 'Regions' }, { id: 'load', label: 'Load' },
          { id: 'route', label: 'Route' }, { id: 'network', label: 'Network' }, { id: 'wifi', label: 'Wi-Fi' },
        ]}
      />
      {tab === 'latency' && (
        <div className="stack s-16">
          <div className="card">
            <KV rows={[
              ['Link', `${r.link.displayName} (${r.link.interfaceName})`],
              ['Speed / duplex', `${r.link.speedMbps ?? '–'} Mbps · ${r.link.duplex ?? '–'}`],
              ['Errors in / out', `${r.link.errorsIn ?? '–'} / ${r.link.errorsOut ?? '–'}`],
              ['Local IP / gateway', `${maskIp(r.link.localIp, hide)} → ${r.link.gateway ?? '–'}`],
              ['Check id', <span className="mono dim">{r.id}</span>],
              ['App / OS', `${r.appVersion} · ${r.os}`],
            ]} />
          </div>
          <StatsTable rows={[r.router, r.firstHop, r.internet]} />
        </div>
      )}
      {tab === 'regions' && (
        <div className="stack s-16">
          <StatsTable rows={r.regions.flatMap((x) => x.perTarget)} />
          {r.servers.length > 0 && <StatsTable rows={r.servers.map((s) => s.stats)} />}
        </div>
      )}
      {tab === 'load' && (r.bufferbloat ? (
        <div className="stack s-16">
          <div className="card">
            <KV rows={[
              ['Grade', r.bufferbloat.grade],
              ['Where it happens', r.bufferbloat.where === 'home' ? 'Your router (its own ping rises)' : r.bufferbloat.where === 'isp' ? 'After your router (ISP)' : r.bufferbloat.where],
              ['Download', `${r.bufferbloat.download.mbps ?? '–'} Mbps · +${ms(r.bufferbloat.download.addedMs)} ms (router +${ms(r.bufferbloat.download.routerAddedMs)} ms)`],
              ['Upload', `${r.bufferbloat.upload.mbps ?? '–'} Mbps · +${ms(r.bufferbloat.upload.addedMs)} ms (router +${ms(r.bufferbloat.upload.routerAddedMs)} ms)`],
              ['Data used', bytes(r.bufferbloat.bytesUsed)],
            ]} />
          </div>
          <StatsTable rows={[r.bufferbloat.idle, r.bufferbloat.download.loaded, r.bufferbloat.upload.loaded]} />
        </div>
      ) : <p className="muted">Load test not run in a {r.kind} check.</p>)}
      {tab === 'route' && (r.route ? (
        <div className="card flush">
          <table className="tbl dense">
            <thead><tr><th>Hop</th><th>Address</th><th>Owner</th><th>Place</th><th className="r">Median</th><th className="r">Loss</th><th>Note</th></tr></thead>
            <tbody>
              {r.route.hops.map((h) => (
                <tr key={h.ttl}>
                  <td className="num">{h.ttl}</td>
                  <td className="mono small">{h.ip ? maskIp(h.ip, hide && h.ttl <= 2) : '*'}{h.host && <span className="sub">{h.host}</span>}</td>
                  <td>{h.asnName ?? '–'}{h.asn && <span className="sub">AS{h.asn}</span>}</td>
                  <td className="muted">{[h.city, h.country].filter(Boolean).join(', ') || '–'}</td>
                  <td className="r num">{ms(h.stats.medianMs)}</td>
                  <td className="r num">{pct(h.stats.lossPct)}%</td>
                  <td className="small">{h.delayStartsHere ? <span className="c-bad">Delay starts here</span> : !h.lossCarriesForward && h.stats.lossPct > 0 ? <span className="dim">Harmless (ignores pings)</span> : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <p className="muted">Route not traced in a {r.kind} check.</p>)}
      {tab === 'network' && (
        <div className="grid-2">
          <div className="card"><span className="label">NAT</span><div className="mt-12"><KV rows={r.nat ? [
            ['NAT type', r.nat.natType], ['Mapping', r.nat.mapping], ['CGNAT', r.nat.cgnat], ['Double NAT', String(r.nat.doubleNat ?? 'unknown')],
            ['UPnP', r.nat.upnp ? 'on' : 'off'], ['WAN IP', maskIp(r.nat.wanIp, hide)], ['Public IP', maskIp(r.nat.publicIp, hide)],
          ] : [['NAT', 'not checked']]} /></div></div>
          <div className="card"><span className="label">ISP and router</span><div className="mt-12"><KV rows={[
            ['ISP', r.isp?.brand ?? '–'], ['AS', r.isp?.asn ? `AS${r.isp.asn}` : '–'], ['Router', r.routerInfo?.model ? `${r.routerInfo.manufacturer} ${r.routerInfo.model}` : '–'],
            ['Router uptime', r.routerInfo?.uptimeSec != null ? `${Math.floor(r.routerInfo.uptimeSec / 86400)} d ${Math.floor((r.routerInfo.uptimeSec % 86400) / 3600)} h` : '–'],
            ['Busy network', r.busy ? `${r.busy.downMbps ?? '–'} Mbps down by others` : '–'],
            ['VPN', r.vpn?.active ? r.vpn.name ?? 'active' : 'none'],
          ]} /></div></div>
          <div className="card"><span className="label">DNS</span><div className="mt-12"><KV rows={(r.dns ?? []).map((d) => [d.label, `${ms(d.medianMs)} ms`])} /></div></div>
          <div className="card"><span className="label">IPv6 and MTU</span><div className="mt-12"><KV rows={[
            ['IPv6', r.ipv6?.status ?? '–'], ['Path MTU', r.mtu?.pathMtu ?? '–'], ['MTU note', r.mtu?.note ?? '–'],
          ]} /></div></div>
        </div>
      )}
      {tab === 'wifi' && (r.wifi?.info ? (
        <div className="stack s-16">
          <div className="card"><KV rows={[
            ['Network', r.wifi.info.ssid ?? 'Hidden (no location permission)'], ['Signal / noise', `${r.wifi.info.rssiDbm} / ${r.wifi.info.noiseDbm} dBm`],
            ['SNR', `${r.wifi.info.snrDb} dB`], ['Band / channel / width', `${r.wifi.info.band} GHz · ${r.wifi.info.channel} · ${r.wifi.info.widthMhz} MHz`],
            ['Rate', `${r.wifi.info.txRateMbps} Mbps`], ['Security', r.wifi.info.security ?? '–'], ['Mode', r.wifi.info.phyMode ?? '–'],
          ]} /></div>
          <div className="card flush">
            <table className="tbl dense">
              <thead><tr><th>Network</th><th className="r">Signal</th><th className="r">Channel</th><th>Band</th><th className="r">Width</th><th>Security</th></tr></thead>
              <tbody>{r.wifi.neighbors.map((n, i) => (
                <tr key={i}><td>{n.ssid ?? 'Hidden name'}{n.isCurrent && <span className="tag accent" style={{ marginLeft: 6 }}>Yours</span>}</td><td className="r num">{n.rssiDbm} dBm</td><td className="r num">{n.channel}</td><td>{n.band} GHz</td><td className="r num">{n.widthMhz}</td><td className="muted">{n.security}</td></tr>
              ))}</tbody>
            </table>
          </div>
        </div>
      ) : <p className="muted">Wi-Fi was not scanned in this check.</p>)}
      <p className="dim small mt-16">All numbers are measured on this computer. Region pings are estimates unless marked as game server measurements.</p>
    </Drawer>
  );
}
