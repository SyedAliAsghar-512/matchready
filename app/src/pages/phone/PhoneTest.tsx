import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { Check, EthernetPort, Play, Plus, Square, Trash2, Wifi } from 'lucide-react';
import type { PhoneSession, PhoneTestResult } from '../../lib/types';
import { api, errorMessage, events } from '../../lib/api';
import { phoneLive } from '../../lib/live';
import { toast, useApp } from '../../lib/store';
import { LEVEL_WORD, cls, ms, pct } from '../../lib/format';
import { LiveChart, Sparkline } from '../../components/charts';
import { QrBox } from '../../components/QrBox';
import { IC, Note, Segmented, Spinner, Status, Toggle } from '../../components/ui';
import { PhoneIllus } from '../../components/illus';

type Mode = 'test' | 'spike-hunter' | 'room';
const MODE_INFO: Record<Mode, { title: string; body: string }> = {
  test: { title: 'Quick phone test', body: 'About 60 seconds of pings between your phone and this PC, then the same under load.' },
  'spike-hunter': { title: 'Spike hunter', body: 'Pings 10 times a second for 3 minutes to catch spikes that repeat every few seconds — the signature of phone Wi-Fi scanning.' },
  room: { title: 'Room tester', body: 'Walk to each spot where you play, type its name on the phone and tap Test. Spots are ranked best to worst.' },
};
const GUIDES = [{ v: 30, label: '30 ms spike' }];

export function PhoneTest() {
  const nav = useNavigate();
  const settings = useApp((s) => s.settings)!;
  const update = useApp((s) => s.update);
  const [mode, setMode] = useState<Mode>('spike-hunter');
  const [session, setSession] = useState<PhoneSession | null>(null);
  const [device, setDevice] = useState<string | null>(null);
  const [results, setResults] = useState<PhoneTestResult[]>([]);
  const [live, setLive] = useState<number | null>(null);
  const offs = useRef<(() => void)[]>([]);
  const ethernet = settings.phoneConnection === 'ethernet';

  const stop = () => {
    offs.current.forEach((f) => f());
    offs.current = [];
    void api.phoneSessionStop();
    setSession(null);
  };
  useEffect(() => () => {
    offs.current.forEach((f) => f());
    void api.phoneSessionStop();
  }, []);

  const start = async () => {
    phoneLive.clear();
    setResults([]);
    setDevice(null);
    try {
      const s = await api.phoneSessionStart(mode);
      setSession(s);
      offs.current = [
        events.onPhoneJoined((d) => setDevice(d.device)),
        events.onPhoneSample((x) => {
          phoneLive.push(x.rttMs, x.series);
          setLive(x.rttMs);
        }),
        events.onPhoneDone((r) => {
          setResults((rs) => [...rs.filter((x) => x.room !== r.room), r]);
          if (mode !== 'room') stop();
        }),
      ];
    } catch (e) {
      toast(`Could not start the phone test: ${errorMessage(e)}`, 'bad');
    }
  };

  const single = mode !== 'room' ? results[0] : null;
  const rooms = [...results].filter((r) => r.room).sort((a, b) => (a.toPc.medianMs ?? 99) - (b.toPc.medianMs ?? 99));

  return (
    <div className="stack s-16">
      <div className="card phone-setup">
        <div className="stack s-12" style={{ flex: 1 }}>
          <Segmented<Mode> label="Phone test mode" value={mode} onChange={(m) => { if (!session) setMode(m); }}
            options={[{ value: 'test', label: 'Quick test' }, { value: 'spike-hunter', label: 'Spike hunter' }, { value: 'room', label: 'Room tester' }]} />
          <div>
            <h3>{MODE_INFO[mode].title}</h3>
            <p className="muted mt-4" style={{ maxWidth: 520 }}>{MODE_INFO[mode].body}</p>
          </div>
          <label className="row gap-12">
            <Toggle checked={ethernet} onChange={(v) => update({ phoneConnection: v ? 'ethernet' : 'wifi' })} label="Phone uses Ethernet" />
            <span className="row gap-8">{ethernet ? <EthernetPort {...IC} /> : <Wifi {...IC} />} My phone uses an Ethernet adapter</span>
          </label>
          {ethernet && <p className="dim small">Wi-Fi advice is skipped. The test checks the cable path through your PC instead.</p>}
        </div>
        <div className="phone-actions">
          {session ? (
            <button className="btn" onClick={stop}><Square size={14} strokeWidth={1.5} /> Stop</button>
          ) : (
            <button className="btn primary" onClick={start}><Play size={14} strokeWidth={1.5} /> Start phone test</button>
          )}
        </div>
      </div>

      {session && (
        <div className="grid-phone">
          <div className="card">
            <span className="label">1 · Open on your phone</span>
            <div className="mt-12"><QrBox url={session.url} svg={session.qrSvg} caption="Scan with the camera app. Phone and PC must be on the same home network." size={150} /></div>
            <p className={cls('small mt-16 row gap-8', device ? 'c-good' : 'muted')}>
              {device ? <><Check size={14} strokeWidth={2} /> {device} connected</> : <><Spinner /> Waiting for the phone… link expires {new Date(session.expiresAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</>}
            </p>
          </div>
          <div className="card">
            <div className="row between">
              <span className="label">2 · Live, phone to PC</span>
              <span className="num" style={{ fontWeight: 600 }}>{live == null ? '–' : ms(live)}<span className="unit">ms</span></span>
            </div>
            {device ? <LiveChart buffer={phoneLive} windowMs={mode === 'spike-hunter' ? 20000 : 12000} height={190} minY={40} guides={GUIDES} ariaLabel="Live ping between phone and PC" />
              : <div className="phone-wait"><PhoneIllus width={46} /><span className="muted small">The chart starts when the phone opens the page.</span></div>}
          </div>
        </div>
      )}

      {single && <PhoneResult r={single} mode={mode} onFix={(id) => nav(`/fix?fix=${id}`)} />}

      {mode === 'room' && (rooms.length > 0 || session) && (
        <div className="card">
          <div className="card-head"><h3>Spots, best to worst</h3><span className="dim small">{rooms.length} tested</span></div>
          {rooms.length === 0 ? <p className="muted">No spots yet. Type a spot name on the phone and tap Test.</p> : (
            <table className="tbl">
              <thead><tr><th>#</th><th>Spot</th><th className="r">Median</th><th className="r">Spikes (p95)</th><th className="r">Loss</th><th>Trend</th><th>Verdict</th></tr></thead>
              <tbody>{rooms.map((r, i) => (
                <tr key={r.room}>
                  <td className="num dim">{i + 1}</td>
                  <td style={{ fontWeight: 500 }}>{r.room}{i === 0 && <span className="tag good" style={{ marginLeft: 8 }}>Best spot</span>}</td>
                  <td className="r num">{ms(r.toPc.medianMs)} <span className="dim">ms</span></td>
                  <td className="r num">{ms(r.toPc.p95Ms)} <span className="dim">ms</span></td>
                  <td className="r num">{pct(r.toPc.lossPct)}%</td>
                  <td><Sparkline values={r.toPc.samples.slice(-60)} width={100} height={20} /></td>
                  <td><Status level={r.verdict} /></td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </div>
      )}
      {!session && !results.length && <RoomNames hidden={mode !== 'room'} />}
    </div>
  );
}

function RoomNames({ hidden }: { hidden: boolean }) {
  const [names, setNames] = useState(['Desk', 'Bedroom', 'Roof']);
  const [v, setV] = useState('');
  if (hidden) return null;
  return (
    <div className="card">
      <h3>Spots you play from</h3>
      <p className="muted small mt-4">These names show up on the phone as quick buttons. You can also type new ones there.</p>
      <div className="row wrap mt-12">
        {names.map((n) => (
          <span key={n} className="tag" style={{ height: 26, paddingRight: 4 }}>{n}
            <button className="btn ghost sm icon" style={{ width: 20, height: 20 }} aria-label={`Remove ${n}`} onClick={() => setNames(names.filter((x) => x !== n))}><Trash2 size={12} strokeWidth={1.5} /></button>
          </span>
        ))}
        <input className="input" style={{ width: 160, height: 28 }} value={v} placeholder="Add a spot" onChange={(e) => setV(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && v.trim()) { setNames([...names, v.trim()]); setV(''); } }} />
        <button className="btn sm" disabled={!v.trim()} onClick={() => { setNames([...names, v.trim()]); setV(''); }}><Plus size={14} strokeWidth={1.5} /> Add</button>
      </div>
    </div>
  );
}

function PhoneResult({ r, mode, onFix }: { r: PhoneTestResult; mode: Mode; onFix: (id: string) => void }) {
  const s = r.spikeHunter ?? r.toPc;
  const periodic = s.periodicSpike;
  return (
    <div className="card">
      <div className="card-head">
        <h3>{r.device ?? 'Phone'} · {r.connection === 'ethernet' ? 'Ethernet' : 'Wi-Fi'}</h3>
        <Status level={r.verdict}>{r.verdict === 'good' ? 'Phone link is clean' : r.verdict === 'okay' ? 'Phone link adds some delay' : 'Phone link is causing spikes'}</Status>
      </div>
      <div className="stats-row">
        <div className="stat"><span className="label">Phone to PC</span><span className="v md num">{ms(s.medianMs)}<span className="unit">ms</span></span><span className="s">median</span></div>
        <div className="stat"><span className="label">Worst 5%</span><span className="v md num">{ms(s.p95Ms)}<span className="unit">ms</span></span></div>
        <div className="stat"><span className="label">Jitter</span><span className="v md num">{ms(s.jitterMs)}<span className="unit">ms</span></span></div>
        <div className="stat"><span className="label">Added by Wi-Fi</span><span className="v md num">{ms(r.addedByWifiMs)}<span className="unit">ms</span></span><span className="s">vs a wired baseline</span></div>
        {r.underLoad && <div className="stat"><span className="label">Under load</span><span className="v md num">{ms(r.underLoad.medianMs)}<span className="unit">ms</span></span><span className="s">{pct(r.underLoad.lossPct)}% lost</span></div>}
      </div>
      <div className="mt-16"><Sparkline values={s.samples} width={900} height={60} fill fluid ariaLabel="Phone ping over the test" /></div>
      {periodic && (
        <Note kind="bad">
          <strong>Spikes repeat every {periodic.periodSec} seconds ({periodic.count} times).</strong> That rhythm is your phone scanning for other Wi-Fi networks in the background. It is the most common cause of "random" lag on a good connection.
          <div className="mt-8"><button className="btn sm" onClick={() => onFix('phone-scanning')}>Turn off Wi-Fi scanning</button></div>
        </Note>
      )}
      {!periodic && r.verdict === 'good' && <Note kind="good">No repeating spikes. {mode === 'spike-hunter' ? 'Your phone is not scanning in the background.' : 'The phone side is not the problem.'}</Note>}
      <p className="dim small mt-8">Verdict: {LEVEL_WORD[r.verdict]}. Phone tests measure the home network only; they don't use mobile data.</p>
    </div>
  );
}
