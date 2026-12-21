import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { ArrowLeft, ArrowRight, Check, FileUp, Lock, Play, ShieldCheck, Smartphone, Square, Undo2 } from 'lucide-react';
import type { CaptureResult, ConnectionSetup, GamePingReading, PhoneSession, RegionId, Settings } from '../../lib/types';
import type { CaptureInterface, CaptureMode, CaptureReceived, CaptureStatus, SharingResult } from '../../lib/extra-types';
import { api, errorMessage, events, isTauri } from '../../lib/api';
import { pickCaptureFile } from '../../lib/platform';
import { useApp, toast } from '../../lib/store';
import { useMonitor } from '../../lib/monitor';
import { REGION_NAME } from '../../lib/config';
import { cls, ms } from '../../lib/format';
import { PhoneCaptureIllus, SetupDiagram } from '../../components/illus';
import { QrBox } from '../../components/QrBox';
import { GamePingAsk } from '../../components/GamePingAsk';
import { saveFound } from '../../lib/found';
import { Choice, IC, Note, Spinner, Status } from '../../components/ui';

type Setup = Exclude<ConnectionSetup, 'none'>;
type PcSetup = Exclude<Setup, 'phone-capture'>;

const SETUPS: { id: Setup; title: string; sub: string }[] = [
  { id: 'wired-through-pc', title: 'Wired through PC', sub: 'Phone → USB-C Ethernet adapter → cable → your PC\'s second Ethernet port. Steadiest ping and the exact server.' },
  { id: 'phone-capture', title: 'Android, no cable (PCAPdroid)', sub: 'Records on the phone, then sends the file here. Works on Mac and Windows.' },
  { id: 'emulator', title: 'Emulator on this PC', sub: 'Gameloop or BlueStacks on this PC. Nothing to plug in, no sharing needed.' },
  { id: 'usb-mirror', title: 'iPhone USB to Mac', sub: 'iPhone on a USB cable to this Mac. The Mac reads the phone\'s traffic timing.' },
  { id: 'hotspot', title: 'PC hotspot', sub: 'Phone joins a hotspot from your PC. Works anywhere, but adds Wi-Fi delay.' },
];

/** What each setup needs, for the "What works with each device" table. */
const MATRIX_COLS: { id: Setup; label: string }[] = [
  { id: 'wired-through-pc', label: 'Cable via PC' },
  { id: 'phone-capture', label: 'PCAPdroid' },
  { id: 'emulator', label: 'Emulator' },
  { id: 'usb-mirror', label: 'USB to Mac' },
  { id: 'hotspot', label: 'PC hotspot' },
];
const MATRIX_ROWS: { label: string; devices: Settings['device'][]; cells: Partial<Record<Setup, string>> }[] = [
  { label: 'Android', devices: ['android'], cells: { 'wired-through-pc': 'Yes', 'phone-capture': 'Yes, no cable', hotspot: 'Windows' } },
  { label: 'iPhone, iPad', devices: ['iphone', 'ipad'], cells: { 'wired-through-pc': 'Yes', 'usb-mirror': 'Mac only', hotspot: 'Windows' } },
  { label: 'Emulator', devices: ['emulator'], cells: { emulator: 'Direct' } },
];

const PREP: Record<PcSetup, string[]> = {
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

const SETUP_LABEL: Record<ConnectionSetup, string> = {
  'wired-through-pc': 'Captured on this PC (phone on a cable)',
  hotspot: 'Captured on this PC (phone on the hotspot)',
  'usb-mirror': 'Captured from the iPhone over USB',
  emulator: 'Captured from the emulator on this PC',
  'phone-capture': 'Recorded on the phone (PCAPdroid)',
  none: 'Captured on this PC',
};

/** Best setup for this player: no cable on an Android phone → PCAPdroid; a cable → wired through PC. */
function recommendedSetup(device: Settings['device'] | undefined, wired: boolean, isMac: boolean): Setup {
  if (device === 'emulator') return 'emulator';
  if (wired) return 'wired-through-pc';
  if (device === 'android') return 'phone-capture';
  return isMac ? 'usb-mirror' : 'hotspot';
}

export function FindServer() {
  const env = useApp((s) => s.env);
  const device = useApp((s) => s.settings?.device);
  const isMac = env?.os === 'macos';
  const wired = env ? env.link.kind === 'ethernet' : true;
  const recommended = recommendedSetup(device, wired, isMac);
  const [step, setStep] = useState(0);
  const [picked, setPicked] = useState<Setup | null>(null);
  const setup = picked ?? recommended;
  const onPhone = setup === 'phone-capture';
  const [sharing, setSharing] = useState<SharingResult | null>(null);
  const [sharingBusy, setSharingBusy] = useState(false);
  const [macDone, setMacDone] = useState(false);
  const [ifaces, setIfaces] = useState<CaptureInterface[]>([]);
  const [iface, setIface] = useState('');
  const [mode, setMode] = useState<CaptureMode>('match');
  const [captureId, setCaptureId] = useState<string | null>(null);
  const [status, setStatus] = useState<CaptureStatus | null>(null);
  const [result, setResult] = useState<CaptureResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);

  useEffect(() => {
    if (step !== 2 || setup === 'phone-capture') return;
    api.captureInterfaces().then((l) => {
      setIfaces(l);
      const own = env?.link.interfaceName;
      const isMirror = (x: CaptureInterface) => x.kind === 'usb-mirror' || x.name.startsWith('rvi');
      const pref =
        setup === 'usb-mirror'
          ? l.find(isMirror)
          : setup === 'emulator'
            ? l.find((x) => x.name === own) ?? l.find((x) => x.kind === 'wifi' || x.kind === 'ethernet')
            : l.find((x) => x.suggested && x.name !== own) ?? l.find((x) => x.name !== own && x.kind !== 'wifi' && x.kind !== 'ethernet');
      // Never fall back to this computer's own internet adapter: it can't see the phone.
      setIface(pref?.name ?? (setup === 'emulator' ? l[0]?.name ?? '' : ''));
      if (setup === 'usb-mirror' && !pref) setError('No iPhone found on USB. Plug it in, unlock it, tap Trust, then go back and try again.');
    }).catch((e) => setError(errorMessage(e)));
  }, [step, setup]);

  useEffect(() => events.onCaptureStatus((s) => s.captureId === captureId && setStatus(s)), [captureId]);
  // Stop by itself as soon as the servers are found: no need to wait for the whole match.
  const autoStopped = useRef(false);
  useEffect(() => {
    if (!status?.ready || !captureId || stopping || autoStopped.current) return;
    autoStopped.current = true;
    toast('Found the game servers. Stopped the capture for you.', 'good');
    void stopCapture();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status?.ready, captureId, stopping]);
  useEffect(() => {
    if (captureId) autoStopped.current = false;
  }, [captureId]);

  const needsSharing = setup === 'wired-through-pc' || setup === 'hotspot';
  const sharingReady = !needsSharing || sharing?.ok || macDone;

  const turnOnSharing = async () => {
    setSharingBusy(true);
    try {
      const from = env?.link.interfaceName || 'en0';
      const to = ifaces.find((x) => x.suggested && x.name !== from)?.name ?? ifaces.find((x) => x.name !== from)?.name ?? '';
      const r = await api.sharingStart(from, to);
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
      const r = await api.captureStop(captureId);
      saveFound(r);
      setResult(r);
      setCaptureId(null);
      setStep(3);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setStopping(false);
    }
  };
  const gotPhoneResult = (r: CaptureResult) => {
    saveFound(r);
    setResult(r);
    setStep(3);
  };

  const stepNames = onPhone ? ['Choose setup', 'Record on the phone', 'Send the file', 'Result'] : ['Choose setup', 'Prepare', 'Capture', 'Result'];
  const hotspotSub = isMac && !wired
    ? 'Phone joins a hotspot from your PC. Needs Windows, or a Mac on Ethernet: a Mac can\'t share its Wi-Fi over Wi-Fi.'
    : undefined;

  return (
    <div className="find">
      <ol className="find-steps">
        {stepNames.map((s, i) => (
          <li key={s} className={cls(i === step && 'cur', i < step && 'done')}><span className="num">{i + 1}</span>{s}</li>
        ))}
      </ol>

      {step === 0 && (
        <div className="find-body">
          <div className="choices" role="radiogroup" aria-label="Setup">
            {SETUPS.filter((s) => s.id !== 'usb-mirror' || isMac).map((s) => {
              const tag = s.id === recommended ? 'Recommended' : s.id === 'hotspot' ? 'Fallback' : null;
              return (
                <Choice
                  key={s.id}
                  checked={setup === s.id}
                  onClick={() => setPicked(s.id)}
                  title={<span className="row gap-8">{s.title}{tag && <span className={cls('tag', tag === 'Recommended' && 'accent')}>{tag}</span>}</span>}
                  sub={s.id === 'hotspot' && hotspotSub ? hotspotSub : s.sub}
                />
              );
            })}
          </div>
          <div className="card find-diagram"><SetupDiagram kind={setup} /></div>
          <SupportMatrix device={device} setup={setup} />
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button className="btn primary" onClick={() => setStep(1)}>Continue <ArrowRight {...IC} /></button>
          </div>
        </div>
      )}

      {step === 1 && onPhone && <PhoneRecordSteps onBack={() => setStep(0)} onNext={() => setStep(2)} />}

      {step === 1 && !onPhone && (
        <div className="find-body">
          <div className="grid-2">
            <div className="card">
              <h3>Set it up</h3>
              <ol className="steps mt-12">{PREP[setup as PcSetup].map((s) => <li key={s}>{s}</li>)}</ol>
            </div>
            <div className="card">
              <h3 className="row gap-8"><Lock {...IC} className="dim" /> Why it asks for admin</h3>
              <p className="muted mt-8">Seeing which server the game talks to needs packet capture, which every OS keeps behind an administrator password.</p>
              <ul className="find-promise mt-12">
                <li><ShieldCheck size={14} strokeWidth={1.5} className="c-good" /> Reads addresses and timing only, never game data</li>
                <li><ShieldCheck size={14} strokeWidth={1.5} className="c-good" /> Never sends anything to the game server</li>
                <li><ShieldCheck size={14} strokeWidth={1.5} className="c-good" /> Nothing is saved except the server address and timing</li>
              </ul>
              {device === 'android' && (
                <div className="find-alt mt-16">
                  <span className="small dim">No cable or no admin password?</span>
                  <button className="btn link" onClick={() => { setPicked('phone-capture'); setStep(1); }}>Record on the phone with PCAPdroid <ArrowRight size={14} strokeWidth={1.5} /></button>
                </div>
              )}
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

      {step === 2 && onPhone && <PhoneSend onResult={gotPhoneResult} onBack={() => setStep(1)} />}

      {step === 2 && !onPhone && (
        <div className="find-body">
          <div className="card">
            <div className="grid-2">
              <div className="stack s-12">
                <span className="label">What to find</span>
                <ModeChoices mode={mode} onChange={setMode} disabled={!!captureId} />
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
              <span className="small dim">Stops by itself as soon as the game servers show up.</span>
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

      {step === 3 && result && (
        <CaptureResultView
          onUpdate={(r) => { saveFound(r); setResult(r); }}
          result={result}
          onAgain={() => { setResult(null); setStep(2); }}
          onUndo={sharing?.ok ? undoSharing : undefined}
        />
      )}
    </div>
  );
}

function ModeChoices({ mode, onChange, disabled, phone }: { mode: CaptureMode; onChange: (m: CaptureMode) => void; disabled?: boolean; phone?: boolean }) {
  const pick = (m: CaptureMode) => !disabled && onChange(m);
  return (
    <div className="choices" role="radiogroup" aria-label={phone ? 'What the file contains' : 'Capture mode'}>
      <Choice checked={mode === 'match'} onClick={() => pick('match')}
        title={phone ? 'A TDM match' : 'My match server'}
        sub={phone ? 'The server you played on, with its real ping.' : 'Play one TDM match. The server is the steady two-way stream that lasts the whole match.'} />
      <Choice checked={mode === 'server-list'} onClick={() => pick('server-list')}
        title={phone ? 'The server list, opened twice' : 'Read server list'}
        sub={phone ? 'Each region\'s test server, with the game\'s own ping.' : 'Open the in-game server list, close it, open it again. Each region\'s test server shows up with the game\'s own ping.'} />
    </div>
  );
}

/** Which setup works with which device. The player's own device row is highlighted. */
function SupportMatrix({ device, setup }: { device: Settings['device'] | undefined; setup: Setup }) {
  return (
    <div className="card flush">
      <div className="card-head matrix-head">
        <h3>What works with each device</h3>
        <span className="dim small">A Mac can run a hotspot only while it is on Ethernet.</span>
      </div>
      <table className="tbl dense matrix" aria-label="Which setup works with which device">
        <thead>
          <tr>
            <th>Device</th>
            {MATRIX_COLS.map((c) => <th key={c.id} className={cls(c.id === setup && 'cur')}>{c.label}</th>)}
          </tr>
        </thead>
        <tbody>
          {MATRIX_ROWS.map((r) => {
            const mine = !!device && r.devices.includes(device);
            return (
              <tr key={r.label} className={cls(mine && 'sel')}>
                <td>{r.label}{mine && <span className="dim small"> · yours</span>}</td>
                {MATRIX_COLS.map((c) => {
                  const v = r.cells[c.id];
                  return (
                    <td key={c.id}>
                      {v ? <span className="row gap-4"><Check size={14} strokeWidth={1.75} className="c-good" aria-hidden />{v}</span> : <span className="dim" aria-label="Not available">–</span>}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const Em = ({ children }: { children: ReactNode }) => <strong className="find-em">{children}</strong>;

/** Steps 1–4 happen on the phone; step 5 (sending the file) is the next screen. */
function PhoneRecordSteps({ onBack, onNext }: { onBack: () => void; onNext: () => void }) {
  return (
    <div className="find-body">
      <div className="grid-2 find-record">
        <div className="card">
          <h3 className="row gap-8"><Smartphone {...IC} className="dim" /> On the Android phone</h3>
          <ol className="steps mt-12">
            <li><span>Install <Em>PCAPdroid</Em> from Google Play. It's free and open source.<span className="step-note">No root needed. Pick the one by Emanuele Faranda.</span></span></li>
            <li><span>In PCAPdroid, open Settings › Traffic dump and choose <Em>PCAP file</Em>. On the main screen, set Target app → <Em>PUBG MOBILE</Em>.</span></li>
            <li><span>Tap <Em>Start</Em> and allow the VPN request. Open PUBG MOBILE and play one TDM match.<span className="step-note">For the server list instead: open the server list, wait 10 seconds, close it and open it once more.</span></span></li>
            <li><span>Tap <Em>Stop</Em> in PCAPdroid. It saves a .pcap file, usually in Downloads.</span></li>
            <li><span>Send it here: on the next screen, scan the QR code with the phone, or choose the file on this computer.</span></li>
          </ol>
        </div>
        <div className="stack s-16">
          <div className="card find-diagram"><PhoneCaptureIllus /></div>
          <div className="card">
            <h3 className="row gap-8"><ShieldCheck {...IC} className="c-good" /> No admin password needed</h3>
            <p className="muted mt-8">The phone does the recording. This computer only reads the file, so nothing here needs admin rights, a cable or sharing.</p>
            <ul className="find-promise mt-12">
              <li><ShieldCheck size={14} strokeWidth={1.5} className="c-good" /> Android's local VPN is used only to record</li>
              <li><ShieldCheck size={14} strokeWidth={1.5} className="c-good" /> Reads server addresses and timing, never game data</li>
              <li><ShieldCheck size={14} strokeWidth={1.5} className="c-good" /> The file is dropped after it is read</li>
            </ul>
          </div>
        </div>
      </div>
      <Note kind="info">
        PCAPdroid only records which servers the game talks to. It doesn't change your game traffic. Turn it off after the test.
        <span className="dim"> Names in PCAPdroid can differ slightly by version.</span>
      </Note>
      <div className="row between">
        <button className="btn ghost" onClick={onBack}><ArrowLeft {...IC} /> Back</button>
        <button className="btn primary" onClick={onNext}>I have the file <ArrowRight {...IC} /></button>
      </div>
    </div>
  );
}

const fileSize = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

/** Step 5: get the PCAPdroid file here, by QR upload from the phone or a file picker on this computer. */
function PhoneSend({ onResult, onBack }: { onResult: (r: CaptureResult) => void; onBack: () => void }) {
  const [session, setSession] = useState<PhoneSession | null>(null);
  const [phone, setPhone] = useState<string | null>(null);
  const [received, setReceived] = useState<CaptureReceived | null>(null);
  const [mode, setMode] = useState<CaptureMode>('match');
  const [analysing, setAnalysing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const done = useRef(onResult);
  done.current = onResult;

  useEffect(() => {
    let alive = true;
    api.phoneSessionStart('upload-capture')
      .then((s) => alive && setSession(s))
      .catch((e) => alive && setError(`The phone link could not start: ${errorMessage(e)} You can still choose the file on this computer.`));
    const offs = [
      events.onPhoneJoined((d) => setPhone(d.device)),
      events.onPhoneCaptureReceived((r) => { setError(null); setReceived(r); }),
      events.onPhoneCapture((r) => done.current(r)),
      events.onPhoneError((e) => { setReceived(null); setError(e.message); }),
    ];
    return () => {
      alive = false;
      offs.forEach((off) => off());
      void api.phoneSessionStop().catch(() => undefined);
    };
  }, []);

  const analyse = async (file: { path?: string; base64?: string }, name: string) => {
    setAnalysing(name);
    setError(null);
    try {
      done.current(await api.captureImport(file, mode));
    } catch (e) {
      setError(errorMessage(e));
      setAnalysing(null);
    }
  };
  const choose = async () => {
    if (!isTauri) {
      input.current?.click();
      return;
    }
    const path = await pickCaptureFile().catch(() => null);
    if (path) void analyse({ path }, path.split(/[\\/]/).pop() || 'recording');
  };
  const readFile = (f: File | undefined) => {
    if (!f) return;
    const r = new FileReader();
    r.onload = () => void analyse({ base64: String(r.result).split(',')[1] ?? '' }, f.name);
    r.onerror = () => setError('That file could not be read. Try choosing it again.');
    r.readAsDataURL(f);
  };

  return (
    <div className="find-body">
      <div className="card">
        <div className="grid-2 find-send">
          <div className="stack s-16">
            <h3>Send it from the phone</h3>
            {session
              ? <QrBox url={session.url} svg={session.qrSvg} caption="Scan with the phone's camera. Phone and computer must be on the same Wi-Fi." />
              : <span className="row gap-8 muted small"><Spinner /> Starting the phone link…</span>}
            <p className="small muted row gap-8 find-phone-state" aria-live="polite">
              {received
                ? <><Spinner /> Got the file ({fileSize(received.bytes)}). Finding the game server…</>
                : phone
                  ? <><Check size={14} strokeWidth={1.75} className="c-good" aria-hidden /> {phone} connected. On the phone, choose the .pcap file, say what it contains and tap Send.</>
                  : session ? <><Spinner /> Waiting for the phone…</> : null}
            </p>
          </div>
          <div className="stack s-12 find-send-local">
            <h3>Or choose it on this computer</h3>
            <p className="muted small">Already moved the file here, by USB, Google Drive or Quick Share? Say what it contains, then choose it.</p>
            <ModeChoices mode={mode} onChange={setMode} disabled={!!analysing} phone />
            <div className="row">
              <button className="btn primary" disabled={!!analysing} onClick={choose}>
                {analysing ? <Spinner /> : <FileUp size={14} strokeWidth={1.5} />} Choose .pcap file
              </button>
              {analysing && <span className="small muted ellipsis" aria-live="polite">Reading {analysing}…</span>}
            </div>
            <input
              ref={input}
              type="file"
              accept=".pcap,.pcapng,application/vnd.tcpdump.pcap"
              hidden
              data-testid="capture-file"
              onChange={(e) => { readFile(e.target.files?.[0]); e.target.value = ''; }}
            />
          </div>
        </div>
      </div>
      {error && <Note kind="bad">{error}</Note>}
      <div className="row between">
        <button className="btn ghost" onClick={onBack}><ArrowLeft {...IC} /> Back to the steps</button>
      </div>
    </div>
  );
}

function CaptureResultView({ result, onAgain, onUndo, onUpdate }: { result: CaptureResult; onAgain: () => void; onUndo?: () => void; onUpdate: (r: CaptureResult) => void }) {
  const nav = useNavigate();
  const startMon = useMonitor((s) => s.start);
  const m = result.matchServer;
  const game = result.flows.find((f) => f.remoteIp === m?.ip);
  const phone = result.setup === 'phone-capture';
  const mins = Math.floor(result.durationSec / 60);
  const length = result.durationSec > 0 ? (mins ? `${mins} min ${Math.round(result.durationSec % 60)} s` : `${Math.round(result.durationSec)} s`) : null;
  const empty = (result.mode === 'match' && !m) || (result.mode === 'server-list' && result.regionServers.length === 0);
  return (
    <div className="find-body">
      <p className="small dim row gap-8 find-source">
        {phone ? <Smartphone size={14} strokeWidth={1.5} aria-hidden /> : null}
        {SETUP_LABEL[result.setup]}{length ? ` · ${length} of traffic` : ''}
      </p>
      {result.mode === 'match' && m && (
        <div className="card find-hit">
          <div>
            <span className="label">Your match server</span>
            <div className="row gap-12 mt-8" style={{ alignItems: 'baseline' }}>
              <span className="big-num mono" style={{ fontSize: 26 }}>{m.ip}</span>
              <Status level={m.confidence === 'high' ? 'good' : 'okay'}>{m.confidence === 'high' ? 'High confidence' : 'Medium confidence'}</Status>
            </div>
            <p className="muted mt-8">
              Data center: {m.owner ?? 'Unknown owner'} · {[m.city, m.country].filter(Boolean).join(', ') || 'location unknown'} · {REGION_NAME[m.regionId]} · {m.verified ? `also reported by ${m.reports} players` : 'new to the community list'}
            </p>
          </div>
          <div className="stats-row">
            <div className="stat"><span className="label">Game ping</span><span className="v md num">{ms(game?.rttMs)}<span className="unit">ms</span></span><span className="s">{phone ? 'measured on the phone' : 'measured at this PC'}</span></div>
            <div className="stat"><span className="label">Jitter</span><span className="v md num">{ms(game?.jitterMs)}<span className="unit">ms</span></span></div>
            <div className="stat"><span className="label">Loss bursts</span><span className="v md num">{game?.lossBursts ?? 0}</span></div>
            <div className="stat"><span className="label">Packets/s</span><span className="v md num">{game?.ppsIn ?? '–'}</span></div>
          </div>
          <div className="row wrap">
            <button className="btn primary" onClick={() => { void startMon({ ip: m.ip, label: `${m.city ?? m.ip} · match server`, detail: m.owner ?? '' }); nav('/monitor'); }}>Monitor this server</button>
            <button className="btn" onClick={() => nav(`/servers/${m.ip}`)}>Server details</button>
            <button className="btn" onClick={() => nav('/reports')}>Use in ISP report</button>
            <button className="btn link find-read-link" title="Opens Read game ping" onClick={() => nav('/servers?tab=read')}>Compare with the game's ping <ArrowRight size={14} strokeWidth={1.5} /></button>
          </div>
        </div>
      )}
      {result.mode === 'server-list' && result.regionServers.length > 0 && (
        <div className="card flush">
          <table className="tbl find-regions">
            <thead><tr><th>Server</th><th>Owner and location</th><th className="r">Ping from this PC</th><th>Region in the game</th></tr></thead>
            <tbody>
              {[...result.regionServers]
                .sort((a, b) => Number(b.confidence === 'high') - Number(a.confidence === 'high') || (a.rttMs ?? 9999) - (b.rttMs ?? 9999))
                .map((r) => {
                  const confirmed = r.confidence === 'high';
                  const place = [r.server.city, r.server.country === 'PK' && !r.server.city ? 'Pakistan' : r.server.country].filter(Boolean).join(', ');
                  return (
                    <tr key={r.server.ip}>
                      <td className="mono small nowrap">{r.server.ip}</td>
                      <td className="nowrap">{r.server.owner ?? 'Unknown owner'}<span className="sub">{place || 'Location unknown'}</span></td>
                      <td className="r num nowrap">{r.rttMs != null ? <>{ms(r.rttMs)} <span className="dim">ms</span></> : <span className="dim">no reply</span>}</td>
                      <td>{confirmed ? <Status level="good">{REGION_NAME[r.regionId]} · confirmed</Status> : <span className="dim">? Not confirmed</span>}</td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>
      )}
      {result.mode === 'server-list' && result.regionServers.length > 0 && (
        <RegionConfirm result={result} onUpdate={onUpdate} />
      )}
      {empty && (
        <Note kind="warn">
          {result.mode === 'match'
            ? (phone ? 'No game server in this recording. Check that Target app was PUBG MOBILE and that you played a full match before tapping Stop.' : 'No game server showed up. Play a full TDM match while capturing, then stop.')
            : 'No region test servers showed up. Open the server list, wait 10 seconds, close it and open it once more while recording.'}
        </Note>
      )}
      {result.notes.length > 0 && (
        <div className="card tight find-notes">
          <span className="label">Notes</span>
          <ul className="mt-8">{result.notes.map((n) => <li key={n}>{n}</li>)}</ul>
        </div>
      )}
      {result.flows.length > 0 && (
        <details className="card">
          <summary className="muted" style={{ cursor: 'pointer' }}>All flows seen ({result.flows.length})</summary>
          <table className="tbl dense mt-12">
            <thead><tr><th>Remote</th><th>Proto</th><th className="r">In / out</th><th className="r">pps</th><th className="r">RTT</th><th className="r">Score</th></tr></thead>
            <tbody>{result.flows.map((f) => (
              <tr key={`${f.remoteIp}:${f.remotePort}`}><td className="mono small">{f.remoteIp}:{f.remotePort}</td><td>{f.protocol.toUpperCase()}</td><td className="r num">{f.packetsIn} / {f.packetsOut}</td><td className="r num">{f.ppsIn}</td><td className="r num">{ms(f.rttMs)}</td><td className="r num">{f.score.toFixed(2)}</td></tr>
            ))}</tbody>
          </table>
        </details>
      )}
      {result.mode === 'match' && <GamePingAsk
        defaultRegion={m?.regionId ?? result.regionServers[0]?.regionId}
        title="What ping did the game show?"
        hint={result.mode === 'match'
          ? "Type the ping you saw in the match (top-left corner) or in Settings › Basic › Server, and which server it was. It's saved with this server so the community list shows real in-game ping."
          : "Type the number the server list showed for the server you play on. It's saved with these servers and calibrates your estimates."}
        measuredMs={game?.rttMs ?? null}
      />}
      <div className="row">
        <button className="btn" onClick={onAgain}>{phone ? 'Send another file' : 'Capture again'}</button>
        {phone && <span className="small dim">Done testing? Tap Stop in PCAPdroid if it is still running.</span>}
        {onUndo && <button className="btn ghost" onClick={onUndo}><Undo2 size={14} strokeWidth={1.5} /> Turn sharing off</button>}
      </div>
    </div>
  );
}

const CONFIRM_ORDER: RegionId[] = ['me', 'asia', 'eu', 'krjp', 'na', 'sa', 'af'];

/** Ask what the game's own server list shows; pair each region with the closest-ping server. */
function RegionConfirm({ onUpdate }: { result: CaptureResult; onUpdate: (r: CaptureResult) => void }) {
  const [vals, setVals] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [missed, setMissed] = useState<RegionId[]>([]);
  const [matched, setMatched] = useState(0);
  const [shared, setShared] = useState<string | null>(null);
  const autoShare = useApp((s) => s.settings?.shareAnonymous ?? false);
  const shareNow = async () => {
    setBusy(true);
    try {
      const out = await api.shareMyServers();
      const ok = out.filter((o) => o.accepted).length;
      setShared(`${ok} of ${out.length} confirmed servers are on the community list.`);
    } catch (e) {
      toast(errorMessage(e), 'bad');
    } finally {
      setBusy(false);
    }
  };
  const valid = (v: string) => v === '' || (/^\d{1,3}$/.test(v) && Number(v) >= 1 && Number(v) <= 999);
  const filled = CONFIRM_ORDER.filter((r) => vals[r]);
  const ok = filled.length > 0 && CONFIRM_ORDER.every((r) => valid(vals[r] ?? ''));
  const save = async () => {
    setBusy(true);
    try {
      const reading: GamePingReading = {
        source: 'manual',
        at: new Date().toISOString(),
        regions: filled.map((r) => ({ regionId: r, ms: Number(vals[r]), rawLabel: REGION_NAME[r] })),
        rawText: null,
      };
      const updated = await api.confirmRegions(reading);
      const confirmed = new Set(updated.regionServers.filter((x) => x.confidence === 'high').map((x) => x.regionId));
      const notMatched = filled.filter((r) => !confirmed.has(r));
      setMissed(notMatched);
      setMatched(filled.length - notMatched.length);
      onUpdate(updated);
      toast(`${filled.length - notMatched.length} of ${filled.length} regions matched to a server.`, notMatched.length ? 'info' : 'good');
    } catch (e) {
      toast(errorMessage(e), 'bad');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card">
      <h3>What does the game's server list show?</h3>
      <p className="small muted mt-4">Open the server list in PUBG MOBILE (just look, don't switch) and type the ping next to each region. Leave a box empty if the game doesn't show it. Each region is matched to the found server whose ping is closest.</p>
      <div className="confirm-grid mt-12">
        {CONFIRM_ORDER.map((r) => {
          const v = vals[r] ?? '';
          return (
            <label key={r} className="confirm-cell">
              <span className="label">{REGION_NAME[r]}</span>
              <span className="row gap-4">
                <input className={cls('input num', !valid(v) && 'invalid')} style={{ width: 72 }} inputMode="numeric" maxLength={3} placeholder="–" value={v}
                  onChange={(e) => setVals({ ...vals, [r]: e.target.value.replace(/[^0-9]/g, '').slice(0, 3) })} aria-label={`Ping the game shows for ${REGION_NAME[r]}`} />
                <span className="dim">ms</span>
              </span>
            </label>
          );
        })}
      </div>
      <div className="row mt-12">
        <button className="btn primary" disabled={!ok || busy} onClick={save}>{busy ? <Spinner /> : null} Match to servers</button>
        {matched > 0 && !autoShare && !shared && (
          <button className="btn" disabled={busy} onClick={shareNow}>Add to community list</button>
        )}
        {matched > 0 && autoShare && <span className="small muted">Shared with the community list (Settings › Share anonymous results is on).</span>}
        {shared && <span className="small muted">{shared}</span>}
        {missed.length > 0 && <span className="small muted">No found server is close to {missed.map((r) => `${REGION_NAME[r]} ${vals[r]} ms`).join(', ')}. Capture again with the list open to catch it.</span>}
      </div>
    </section>
  );
}
