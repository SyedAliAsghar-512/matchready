import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { MapPin, RefreshCw, WifiOff } from 'lucide-react';
import type { Level, WifiScan } from '../../lib/types';
import { api, errorMessage } from '../../lib/api';
import { toast } from '../../lib/store';
import { ChannelChart, Gauge } from '../../components/charts';
import { Empty, IC, KV, Note, Segmented, Spinner, Status } from '../../components/ui';

const rssiLevel = (r: number): Level => (r >= -60 ? 'good' : r >= -70 ? 'okay' : 'bad');

export function WifiAnalyzer() {
  const nav = useNavigate();
  const [scan, setScan] = useState<WifiScan | null>(null);
  const [band, setBand] = useState<'2.4' | '5'>('2.4');
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);

  const load = () => {
    setBusy(true);
    api.getWifi().then((s) => {
      setScan(s);
      if (s.info?.band === '5') setBand('5');
    }).catch((e) => toast(errorMessage(e), 'bad')).finally(() => setBusy(false));
  };
  useEffect(load, []);

  if (!scan) return <p className="row gap-8 muted"><Spinner /> Scanning Wi-Fi around you…</p>;
  if (!scan.info) {
    return (
      <Empty title="This PC has no Wi-Fi radio" icon={<WifiOff size={18} strokeWidth={1.5} className="dim" />}>
        That's fine — a wired PC is the best setup. To check your phone's Wi-Fi, use the Phone test tab.
      </Empty>
    );
  }
  const i = scan.info;
  const ch = scan.channel;
  const best = ch?.bestChannels.find((b) => b.band === band)?.channel ?? null;
  return (
    <div className="stack s-16">
      {!i.locationAllowed && (
        <div className="note info wifi-loc">
          <MapPin {...IC} />
          <div style={{ flex: 1 }}>
            <strong>Network names are hidden.</strong> Your OS only shows Wi-Fi names to apps with location access. The scan below still works; it just can't name the networks.
          </div>
          <button className="btn sm" disabled={asking} onClick={async () => {
            setAsking(true);
            const r = await api.requestLocation().catch(() => ({ granted: false }));
            setAsking(false);
            if (r.granted) load();
            else toast('Location was not allowed. Names stay hidden; everything else works.', 'info');
          }}>{asking ? 'Asking…' : 'Allow location'}</button>
        </div>
      )}
      <div className="wifi-grid">
        <div className="card">
          <div className="card-head">
            <h3>{i.ssid ?? 'Your network'}</h3>
            <button className="btn ghost sm icon" aria-label="Scan again" onClick={load}><RefreshCw size={14} strokeWidth={1.5} className={busy ? 'spin' : undefined} /></button>
          </div>
          <div className="wifi-gauge">
            <Gauge value={i.rssiDbm ?? -90} min={-90} max={-30} level={rssiLevel(i.rssiDbm ?? -90)} label="Signal" unit="dBm" />
            <Status level={rssiLevel(i.rssiDbm ?? -90)}>{(i.rssiDbm ?? -90) >= -60 ? 'Strong signal' : (i.rssiDbm ?? -90) >= -70 ? 'Fair signal' : 'Weak signal'}</Status>
          </div>
          <div className="mt-16">
            <KV rows={[
              ['Noise', `${i.noiseDbm ?? '–'} dBm`],
              ['Signal-to-noise', <span className={i.snrDb != null && i.snrDb < 20 ? 'c-okay' : undefined}>{i.snrDb ?? '–'} dB</span>],
              ['Band · channel', `${i.band} GHz · ${i.channel}`],
              ['Width', `${i.widthMhz} MHz`],
              ['Link rate', `${i.txRateMbps} Mbps`],
              ['Security', i.security ?? '–'],
              ['Standard', i.phyMode ?? '–'],
            ]} />
          </div>
        </div>
        <div className="card">
          <div className="card-head">
            <h3>Channels around you</h3>
            <Segmented size="sm" label="Band" value={band} onChange={setBand} options={[{ value: '2.4', label: '2.4 GHz' }, { value: '5', label: '5 GHz' }]} />
          </div>
          <ChannelChart neighbors={scan.neighbors} band={band} best={best} height={260} />
          {ch && (
            <div className="wifi-facts">
              <div><span className="label">Same channel</span><span className="num">{ch.sameChannel} strong</span></div>
              <div><span className="label">Overlapping</span><span className="num">{ch.overlapping}</span></div>
              <div><span className="label">Congestion</span><Status level={ch.level}>{ch.congestionScore}/100</Status></div>
              <div><span className="label">Best channels</span><span className="num">{ch.bestChannels.map((b) => `${b.channel} (${b.band})`).join(', ')}</span></div>
            </div>
          )}
        </div>
      </div>
      {ch && <Note kind={ch.level === 'good' ? 'good' : 'warn'}>{ch.note}</Note>}
      {ch?.bestChannels.some((b) => b.band === '5') && i.band === '2.4' && (
        <Note kind="info">
          <strong>Use the 5 GHz network for gaming.</strong> It is faster and much less crowded. Walls cut it more, so stay within one room of the router.
          <div className="mt-8 row"><button className="btn sm" onClick={() => nav('/fix?fix=use-5ghz')}>How to switch</button><button className="btn sm" onClick={() => nav('/fix?fix=change-channel')}>Change the router channel</button></div>
        </Note>
      )}
      {ch?.dfs && <Note kind="warn"><strong>You are on a DFS channel.</strong> If the router detects radar it must leave the channel for a minute — that looks like a sudden disconnect mid-match.</Note>}
      {ch?.weakSecurity && <Note kind="warn"><strong>Weak security ({i.security}).</strong> WEP and TKIP cap Wi-Fi at about 54 Mbps and are easy to break. Switch the router to WPA2-AES or WPA3.</Note>}
    </div>
  );
}
