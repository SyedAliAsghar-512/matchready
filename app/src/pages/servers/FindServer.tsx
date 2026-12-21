import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { ArrowLeft, ArrowRight, Lock, Play, ShieldCheck, Square, Undo2 } from 'lucide-react';
import type { CaptureResult, ConnectionSetup } from '../../lib/types';
import type { CaptureInterface, CaptureStatus, SharingResult } from '../../lib/extra-types';
import { api, errorMessage, events } from '../../lib/api';
import { useApp, toast } from '../../lib/store';
import { useMonitor } from '../../lib/monitor';
import { REGION_NAME } from '../../lib/config';
import { cls, ms } from '../../lib/format';
import { SetupDiagram } from '../../components/illus';
import { Choice, IC, Note, Spinner, Status } from '../../components/ui';

type Setup = Exclude<ConnectionSetup, 'none'>;
const SETUPS: { id: Setup; title: string; sub: string; tag?: string }[] = [
  { id: 'wired-through-pc', title: 'Wired through PC', sub: 'Phone → USB-C Ethernet adapter → cable → your PC\'s second Ethernet port. Steadiest ping and the exact server.', tag: 'Recommended' },
  { id: 'emulator', title: 'Emulator on this PC', sub: 'Gameloop or BlueStacks on this PC. Nothing to plug in, no sharing needed.' },
  { id: 'usb-mirror', title: 'iPhone USB to Mac', sub: 'iPhone on a USB cable to this Mac. The Mac reads the phone\'s traffic timing.' },
  { id: 'hotspot', title: 'PC hotspot', sub: 'Phone joins a hotspot from your PC. Works anywhere, but adds Wi-Fi delay.', tag: 'Fallback' },
];

const PREP: Record<Setup, string[]> = {
  'wired-through-pc': [
    'Plug a USB-C (or Lightning) Ethernet adapter into your phone.',
    'Run a cable from the adapter to a free Ethernet port on this PC (a USB Ethernet adapter on the PC works too).',
    'Keep the PC itself connected to the router by cable or Wi-Fi.',
    'Turn on sharing below so the phone gets internet through the PC.',
    'On the phone, turn Wi-Fi and mobile data off so the game must use the cable.',
  ],
  emulator: ['Open Gameloop or BlueStacks on this PC.', 'Sign in and get to the lobby.', 'Nothing else — the capture runs on the same PC.'],
  'usb-mirror': ['Connect the iPhone to this Mac with a cable and tap Trust on the phone.', 'Keep the iPhone on your normal Wi-Fi.', 'The Mac creates a mirror interface (rvi0) for timing only.'],
  hotspot: ['Turn on Mobile Hotspot (Windows) or Internet Sharing over Wi-Fi (Mac).', 'Connect the phone to that hotspot.', 'Expect a few extra ms — it is Wi-Fi.'],
};

export function FindServer() {
  const env = useApp((s) => s.env);
  const isMac = env?.os === 'macos';
  const [step, setStep] = useState(0);
  const [setup, setSetup] = useState<Setup>('wired-through-pc');
  const [sharing, setSharing] = useState<SharingResult | null>(null);
  const [sharingBusy, setSharingBusy] = useState(false);
  const [macDone, setMacDone] = useState(false);
  const [ifaces, setIfaces] = useState<CaptureInterface[]>([]);
  const [iface, setIface] = useState('');
  const [mode, setMode] = useState<'match' | 'server-list'>('match');
  const [captureId, setCaptureId] = useState<string | null>(null);
  const [status, setStatus] = useState<CaptureStatus | null>(null);
  const [result, setResult] = useState<CaptureResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);

  useEffect(() => {
    if (step !== 2) return;
    api.captureInterfaces().then((l) => {
      setIfaces(l);
      const pref = setup === 'usb-mirror' ? l.find((x) => x.kind === 'usb') : setup === 'emulator' ? l.find((x) => x.kind === 'wifi' || x.kind === 'ethernet') : l.find((x) => x.suggested);
      setIface((pref ?? l[0])?.name ?? '');
    }).catch((e) => setError(errorMessage(e)));
  }, [step, setup]);

  useEffect(() => events.onCaptureStatus((s) => s.captureId === captureId && setStatus(s)), [captureId]);

  const needsSharing = setup === 'wired-through-pc' || setup === 'hotspot';
  const sharingReady = !needsSharing || sharing?.ok || macDone;

  const turnOnSharing = async () => {
    setSharingBusy(true);
    try {
      const r = await api.sharingStart('en0', ifaces.find((x) => x.suggested)?.name ?? 'en7');
      setSharing(r);
      if (r.ok) toast('Sharing is on. It will be turned off automatically when you finish.', 'good');
    } catch (e) {
      toast(errorMessage(e), 'bad');
    } finally {
      setSharingBusy(false);
    }
  };
  const undoSharing = async () => {
    if (!sharing) return;
    await api.sharingStop(sharing.undoToken).catch(() => undefined);
    setSharing(null);
    setMacDone(false);
    toast('Sharing turned off. Your settings are back to how they were.', 'good');
  };
  const startCapture = async () => {
    setError(null);
    setResult(null);
    setStatus(null);
    try {
      const r = await api.captureStart(mode, iface, setup);
      setCaptureId(r.captureId);
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  const stopCapture = async () => {
    if (!captureId) return;
    setStopping(true);
    try {
      setResult(await api.captureStop(captureId));
      setCaptureId(null);
      setStep(3);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setStopping(false);
    }
  };

  return (
    <div className="find">
      <ol className="find-steps">
        {['Choose setup', 'Prepare', 'Capture', 'Result'].map((s, i) => (
          <li key={s} className={cls(i === step && 'cur', i < step && 'done')}><span className="num">{i + 1}</span>{s}</li>
        ))}
      </ol>

      {step === 0 && (
        <div className="find-body">
          <div className="choices" role="radiogroup" aria-label="Setup">
            {SETUPS.filter((s) => s.id !== 'usb-mirror' || isMac).map((s) => (
              <Choice key={s.id} checked={setup === s.id} onClick={() => setSetup(s.id)} title={<span className="row gap-8">{s.title}{s.tag && <span className={cls('tag', s.tag === 'Recommended' ? 'accent' : '')}>{s.tag}</span>}</span>} sub={s.sub} />
            ))}
          </div>
          <div className="card find-diagram"><SetupDiagram kind={setup} /></div>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button className="btn primary" onClick={() => setStep(1)}>Continue <ArrowRight {...IC} /></button>
          </div>
        </div>
      )}

      {step === 1 && (
        <div className="find-body">
          <div className="grid-2">
            <div className="card">
              <h3>Set it up</h3>
              <ol className="steps mt-12">{PREP[setup].map((s) => <li key={s}>{s}</li>)}</ol>
            </div>
            <div className="card">
              <h3 className="row gap-8"><Lock {...IC} className="dim" /> Why it asks for admin</h3>
              <p className="muted mt-8">Seeing which server the game talks to needs packet capture, which every OS keeps behind an administrator password.</p>
              <ul className="find-promise mt-12">
                <li><ShieldCheck size={14} strokeWidth={1.5} className="c-good" /> Reads addresses and timing only, never game data</li>
                <li><ShieldCheck size={14} strokeWidth={1.5} className="c-good" /> Never sends anything to the game server</li>
                <li><ShieldCheck size={14} strokeWidth={1.5} className="c-good" /> Nothing is saved except the server address and timing</li>
              </ul>
            </div>
          </div>
          {needsSharing && (
            <div className="card">
              <div className="card-head">
                <h3>Share this PC's internet with the phone</h3>
                {sharing?.ok && <Status level="good">Sharing is on</Status>}
              </div>
              {!sharing && (
                <>
                  <p className="muted">{isMac ? 'macOS needs you to switch this on yourself. We will show the exact steps.' : 'One click turns on Internet Connection Sharing for the phone port. It is undone automatically when you finish.'}</p>
                  <button className="btn mt-12" disabled={sharingBusy} onClick={turnOnSharing}>{sharingBusy ? <Spinner /> : null}{isMac ? 'Show me how' : 'Turn on sharing'}</button>
                </>
              )}
              {sharing && !sharing.ok && sharing.steps && (
                <>
                  <ol className="steps mt-4">{sharing.steps.map((s) => <li key={s}>{s}</li>)}</ol>
                  <label className="check mt-16"><input type="checkbox" checked={macDone} onChange={(e) => setMacDone(e.target.checked)} /> I turned on Internet Sharing</label>
                </>
              )}
              {sharing?.ok && <button className="btn sm mt-8" onClick={undoSharing}><Undo2 size={14} strokeWidth={1.5} /> Turn sharing off</button>}
            </div>
          )}
          <div className="row between">
            <button className="btn ghost" onClick={() => setStep(0)}><ArrowLeft {...IC} /> Back</button>
            <button className="btn primary" disabled={!sharingReady} onClick={() => setStep(2)}>Continue <ArrowRight {...IC} /></button>
          </div>
        </div>
      )}

      {step === 2 && (
        <div className="find-body">
          <div className="card">
            <div className="grid-2">
              <div className="stack s-12">
                <span className="label">What to find</span>
                <div className="choices" role="radiogroup" aria-label="Capture mode">
                  <Choice checked={mode === 'match'} onClick={() => setMode('match')} title="My match server" sub="Play one TDM match. The server is the steady two-way stream that lasts the whole match." />
                  <Choice checked={mode === 'server-list'} onClick={() => setMode('server-list')} title="Read server list" sub="Open the in-game server list, close it, open it again. Each region's test server shows up with the game's own ping." />
                </div>
              </div>
              <div className="stack s-12">
                <span className="label">Listen on</span>
                <select className="select" value={iface} onChange={(e) => setIface(e.target.value)} disabled={!!captureId} aria-label="Network interface">
                  {ifaces.map((i) => <option key={i.name} value={i.name}>{i.displayName}{i.suggested ? ' (suggested)' : ''}</option>)}
                </select>
                <Note kind="info">{mode === 'match' ? 'Start capture, then start a TDM match on the phone. Stop when the match ends.' : 'Start capture, then in the game open Settings → server list, close it, and open it once more.'}</Note>
              </div>
            </div>
          </div>
          {captureId ? (
            <div className="card capture-live">
              <span className="dot good pulse anim" />
              <div style={{ flex: 1 }}>
                <strong>Capturing</strong>
                <p className="muted small num">{status ? `${status.seconds} s · ${status.packets.toLocaleString()} packets · ${status.flows} flows` : 'Waiting for traffic…'}</p>
              </div>
              <button className="btn" onClick={stopCapture} disabled={stopping}>{stopping ? <Spinner /> : <Square size={14} strokeWidth={1.5} />} Stop and analyse</button>
            </div>
          ) : (
            <div className="row between">
              <button className="btn ghost" onClick={() => setStep(1)}><ArrowLeft {...IC} /> Back</button>
              <button className="btn primary" disabled={!iface} onClick={startCapture}><Play size={14} strokeWidth={1.5} /> Start capture</button>
            </div>
          )}
          {error && <Note kind="bad">{error} Only this feature is affected — everything else works without admin.</Note>}
        </div>
      )}

      {step === 3 && result && <CaptureResultView result={result} onAgain={() => { setResult(null); setStep(2); }} onUndo={sharing?.ok ? undoSharing : undefined} />}
    </div>
  );
}

function CaptureResultView({ result, onAgain, onUndo }: { result: CaptureResult; onAgain: () => void; onUndo?: () => void }) {
  const nav = useNavigate();
  const startMon = useMonitor((s) => s.start);
  const m = result.matchServer;
  const game = result.flows.find((f) => f.remoteIp === m?.ip);
  return (
    <div className="find-body">
      {result.mode === 'match' && m && (
        <div className="card find-hit">
          <div>
            <span className="label">Your match server</span>
            <div className="row gap-12 mt-8" style={{ alignItems: 'baseline' }}>
              <span className="big-num mono" style={{ fontSize: 26 }}>{m.ip}</span>
              <Status level={m.confidence === 'high' ? 'good' : 'okay'}>{m.confidence === 'high' ? 'High confidence' : 'Medium confidence'}</Status>
            </div>
            <p className="muted mt-8">{m.owner} · {m.city}, {m.country} · {REGION_NAME[m.regionId]} · {m.verified ? `also reported by ${m.reports} players` : 'new to the community list'}</p>
          </div>
          <div className="stats-row">
            <div className="stat"><span className="label">Game ping</span><span className="v md num">{ms(game?.rttMs)}<span className="unit">ms</span></span></div>
            <div className="stat"><span className="label">Jitter</span><span className="v md num">{ms(game?.jitterMs)}<span className="unit">ms</span></span></div>
            <div className="stat"><span className="label">Loss bursts</span><span className="v md num">{game?.lossBursts ?? 0}</span></div>
            <div className="stat"><span className="label">Packets/s</span><span className="v md num">{game?.ppsIn ?? '–'}</span></div>
          </div>
          <div className="row">
            <button className="btn primary" onClick={() => { void startMon({ ip: m.ip, label: `${m.city} · match server`, detail: m.owner ?? '' }); nav('/monitor'); }}>Monitor this server</button>
            <button className="btn" onClick={() => nav(`/servers/${m.ip}`)}>Server details</button>
            <button className="btn" onClick={() => nav('/reports')}>Use in ISP report</button>
          </div>
        </div>
      )}
      {result.mode === 'server-list' && (
        <div className="card flush">
          <table className="tbl">
            <thead><tr><th>Region</th><th>Test server</th><th>Owner and city</th><th className="r">Game's own ping</th><th>Confidence</th><th>Clues</th></tr></thead>
            <tbody>
              {result.regionServers.map((r) => (
                <tr key={r.regionId}>
                  <td>{REGION_NAME[r.regionId]}</td>
                  <td className="mono small">{r.server.ip}</td>
                  <td>{r.server.owner}<span className="sub">{r.server.city}</span></td>
                  <td className="r num">{ms(r.rttMs)} <span className="dim">ms</span></td>
                  <td><Status level={r.confidence === 'high' ? 'good' : r.confidence === 'medium' ? 'okay' : 'info'}>{r.confidence[0].toUpperCase() + r.confidence.slice(1)}</Status></td>
                  <td className="small muted" style={{ maxWidth: 280 }}>{r.clues.join(' · ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {result.notes.map((n) => <Note key={n} kind="info">{n}</Note>)}
      <details className="card">
        <summary className="muted" style={{ cursor: 'pointer' }}>All flows seen ({result.flows.length})</summary>
        <table className="tbl dense mt-12">
          <thead><tr><th>Remote</th><th>Proto</th><th className="r">In / out</th><th className="r">pps</th><th className="r">RTT</th><th className="r">Score</th></tr></thead>
          <tbody>{result.flows.map((f) => (
            <tr key={`${f.remoteIp}:${f.remotePort}`}><td className="mono small">{f.remoteIp}:{f.remotePort}</td><td>{f.protocol.toUpperCase()}</td><td className="r num">{f.packetsIn} / {f.packetsOut}</td><td className="r num">{f.ppsIn}</td><td className="r num">{ms(f.rttMs)}</td><td className="r num">{f.score.toFixed(2)}</td></tr>
          ))}</tbody>
        </table>
      </details>
      <div className="row">
        <button className="btn" onClick={onAgain}>Capture again</button>
        {onUndo && <button className="btn ghost" onClick={onUndo}><Undo2 size={14} strokeWidth={1.5} /> Turn sharing off</button>}
      </div>
    </div>
  );
}
