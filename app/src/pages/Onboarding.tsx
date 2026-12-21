import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { AnimatePresence, motion } from 'motion/react';
import { Check, EthernetPort, Lock, MapPin, Search, ShieldCheck, Wifi, ArrowLeft, ArrowRight, Smartphone, Monitor, Router, Building2, Globe, Server } from 'lucide-react';
import type { RegionId, Settings } from '../lib/types';
import type { WhoAmI } from '../lib/extra-types';
import { useApp, useCheck } from '../lib/store';
import { api } from '../lib/api';
import { backend } from '../lib/backend';
import { CITIES, ISPS, REGIONS, physicsMinMs } from '../lib/config';
import { cls } from '../lib/format';
import { CablePlug } from '../components/illus';
import { Choice, IC, Note, Spinner, Toggle } from '../components/ui';
import { Logo } from '../components/shell/Shell';
import './onboarding.css';

const STEPS = ['Welcome', 'Plug in Ethernet', 'Your ISP', 'Your city', 'Your game', 'Sharing', 'Permissions', 'First check'];

export function Onboarding() {
  const [step, setStep] = useState(0);
  const [dir, setDir] = useState(1);
  const settings = useApp((s) => s.settings)!;
  const update = useApp((s) => s.update);
  const go = (n: number) => {
    setDir(n > step ? 1 : -1);
    setStep(Math.max(0, Math.min(STEPS.length - 1, n)));
  };
  const next = () => go(step + 1);
  const back = () => go(step - 1);

  return (
    <div className="onb">
      <aside className="onb-rail">
        <div className="row gap-8" style={{ marginBottom: 28 }}>
          <Logo size={18} />
          <span style={{ fontWeight: 600 }}>MatchReady setup</span>
        </div>
        <ol className="onb-steps">
          {STEPS.map((s, i) => (
            <li key={s} className={cls(i === step && 'cur', i < step && 'done')}>
              <span className="onb-num num">{i < step ? <Check size={12} strokeWidth={2} /> : i + 1}</span>
              <span>{s}</span>
            </li>
          ))}
        </ol>
        <div className="spacer" />
        <p className="dim small">Made by Syed Ali Asghar (Fast Ali). Free, and everything is measured on this computer.</p>
      </aside>
      <section className="onb-main">
        <AnimatePresence mode="wait" initial={false} custom={dir}>
          <motion.div
            key={step}
            custom={dir}
            initial={{ opacity: 0, x: dir * 16 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: dir * -16 }}
            transition={{ duration: 0.2, ease: [0.2, 0.8, 0.2, 1] }}
            className="onb-step"
          >
            <span className="label">Step {step + 1} of {STEPS.length}</span>
            {step === 0 && <Welcome next={next} />}
            {step === 1 && <Ethernet next={next} back={back} />}
            {step === 2 && <IspStep next={next} back={back} settings={settings} update={update} />}
            {step === 3 && <CityStep next={next} back={back} settings={settings} update={update} />}
            {step === 4 && <GameStep next={next} back={back} settings={settings} update={update} />}
            {step === 5 && <SharingStep next={next} back={back} settings={settings} update={update} />}
            {step === 6 && <PermissionsStep next={next} back={back} />}
            {step === 7 && <FirstCheck back={back} settings={settings} update={update} />}
          </motion.div>
        </AnimatePresence>
      </section>
    </div>
  );
}

type StepProps = { next: () => void; back: () => void; settings: Settings; update: (p: Partial<Settings>) => Promise<void> };

function Footer({ back, next, nextLabel = 'Continue', disabled, extra }: { back?: () => void; next?: () => void; nextLabel?: string; disabled?: boolean; extra?: ReactNode }) {
  return (
    <div className="onb-foot">
      {back && (
        <button className="btn ghost" onClick={back}>
          <ArrowLeft {...IC} /> Back
        </button>
      )}
      <span className="spacer" />
      {extra}
      {next && (
        <button className="btn primary" onClick={next} disabled={disabled}>
          {nextLabel} <ArrowRight {...IC} />
        </button>
      )}
    </div>
  );
}

function Welcome({ next }: { next: () => void }) {
  return (
    <>
      <h1 className="onb-title">Check your connection before you drop in</h1>
      <p className="lead">
        MatchReady tests your home internet the way PUBG MOBILE uses it, shows exactly where a problem starts — phone Wi-Fi, PC,
        router, your ISP or the route abroad — and turns it into a fix or a report your ISP can act on.
      </p>
      <ChainPreview />
      <ul className="onb-list">
        <li><strong>Measures only.</strong> It never changes your router, PC settings or the game.</li>
        <li><strong>Private.</strong> Tests run on this computer. Sharing anonymous results is your choice.</li>
        <li><strong>About 3 minutes.</strong> Seven quick questions, then your first Full check.</li>
      </ul>
      <p className="dim small" style={{ marginTop: 20 }}>For PUBG MOBILE players. Not affiliated with KRAFTON, Level Infinite or Tencent.</p>
      <Footer next={next} nextLabel="Get started" />
    </>
  );
}

const CHAIN = [
  { label: 'Phone', I: Smartphone }, { label: 'Wi-Fi', I: Wifi }, { label: 'PC', I: Monitor }, { label: 'Router', I: Router },
  { label: 'ISP', I: Building2 }, { label: 'Abroad', I: Globe }, { label: 'Server', I: Server },
];
/** The seven places a delay can start — the same chain the results map uses. */
function ChainPreview() {
  return (
    <div className="onb-chain" aria-label="Phone, Wi-Fi, PC, router, ISP, international link, game server">
      <span className="onb-chain-line" aria-hidden><i className="anim" /></span>
      {CHAIN.map(({ label, I }) => (
        <span key={label} className="onb-chain-node">
          <span className="onb-chain-icon"><I size={16} strokeWidth={1.5} /></span>
          <span className="dim small">{label}</span>
        </span>
      ))}
    </div>
  );
}

function Ethernet({ next, back }: { next: () => void; back: () => void }) {
  const env = useApp((s) => s.env);
  const refresh = useApp((s) => s.refreshEnv);
  const [skipped, setSkipped] = useState(false);
  const wired = env?.link.kind === 'ethernet';
  const nextRef = useRef(next);
  nextRef.current = next;
  useEffect(() => {
    if (wired) return;
    const t = setInterval(() => void refresh(), 1000);
    return () => clearInterval(t);
  }, [wired, refresh]);
  useEffect(() => {
    if (!wired) return;
    const t = setTimeout(() => nextRef.current(), 1500);
    return () => clearTimeout(t);
  }, [wired]);
  return (
    <>
      <h1 className="onb-title">Plug in an Ethernet cable</h1>
      <p className="lead">
        A cable from your PC to the router keeps Wi-Fi out of the measurement, so you see what your ISP is really giving you.
        Later you can wire your phone the same way through the PC.
      </p>
      <div className="onb-illus">
        <CablePlug plugged={wired} width={380} />
      </div>
      <div className="onb-link-status" aria-live="polite">
        {wired ? (
          <span className="st good"><Check size={14} strokeWidth={2} /> Cable detected{env?.link.speedMbps ? ` — ${env.link.speedMbps >= 1000 ? '1 Gbps' : `${env.link.speedMbps} Mbps`}` : ''}. Continuing…</span>
        ) : (
          <span className="row gap-8 muted"><Spinner /> Waiting for a wired connection. Right now you are on {env?.link.kind === 'wifi' ? 'Wi-Fi' : 'no network'}.</span>
        )}
      </div>
      {skipped && !wired && (
        <Note kind="warn">
          <strong>Results on Wi-Fi mix your Wi-Fi with your internet.</strong> A slow or spiky result might be the Wi-Fi, not your ISP. You can plug in any time and run the check again.
        </Note>
      )}
      <Footer
        back={back}
        next={skipped ? next : undefined}
        nextLabel="Continue on Wi-Fi"
        extra={!skipped && !wired ? <button className="btn ghost" onClick={() => setSkipped(true)}><Wifi {...IC} /> Skip — I'm on Wi-Fi</button> : undefined}
      />
    </>
  );
}

function IspStep({ next, back, settings, update }: StepProps) {
  const [who, setWho] = useState<WhoAmI | null>(null);
  const [failed, setFailed] = useState(false);
  const [picking, setPicking] = useState(false);
  const [choice, setChoice] = useState<string>(settings.ispOverride ?? '');
  useEffect(() => {
    backend.whoami().then((w) => {
      setWho(w);
      if (!settings.ispOverride && w.ispId) setChoice(w.ispId);
    }).catch(() => setFailed(true));
  }, [settings.ispOverride]);
  const detected = ISPS.find((i) => i.id === who?.ispId);
  return (
    <>
      <h1 className="onb-title">Your internet provider</h1>
      {!who && !failed && <p className="row gap-8 muted"><Spinner /> Looking up your ISP from your connection…</p>}
      {(detected || failed || who) && !picking && (
        <>
          <p className="lead">
            {detected ? <>Looks like you're on <strong style={{ color: 'var(--text-1)' }}>{detected.brand}</strong>{who?.mobile ? ' (mobile internet)' : ''}. Correct?</> : failed ? 'We could not detect your ISP. Pick it from the list.' : `We see ${who?.asName ?? 'an unknown network'}. Pick your ISP from the list.`}
          </p>
          {detected && <p className="dim small">Detected from your network's AS number{who?.asn ? ` (AS${who.asn})` : ''}. Your IP address is not stored.</p>}
        </>
      )}
      {(picking || failed || (who && !detected)) && (
        <div className="onb-grid-3">
          {ISPS.map((i) => (
            <button key={i.id} className={cls('onb-pick', choice === i.id && 'sel')} onClick={() => setChoice(i.id)}>
              {i.brand}
              {i.mobile && <span className="dim small"> 4G</span>}
            </button>
          ))}
          <button className={cls('onb-pick', choice === 'other' && 'sel')} onClick={() => setChoice('other')}>Other</button>
        </div>
      )}
      <Footer
        back={back}
        next={() => {
          void update({ ispOverride: choice && choice !== 'other' ? choice : null });
          next();
        }}
        nextLabel={detected && !picking ? 'Yes, that is right' : 'Continue'}
        disabled={!choice}
        extra={detected && !picking ? <button className="btn ghost" onClick={() => setPicking(true)}>No, pick my ISP</button> : undefined}
      />
    </>
  );
}

function CityStep({ next, back, settings, update }: StepProps) {
  const [q, setQ] = useState('');
  const [city, setCity] = useState<string | null>(settings.city ?? 'Lahore');
  const [other, setOther] = useState(settings.country !== 'PK');
  const list = useMemo(() => CITIES.filter((c) => c.name.toLowerCase().includes(q.toLowerCase())), [q]);
  return (
    <>
      <h1 className="onb-title">Which city are you in?</h1>
      <p className="lead">Used to work out the fastest possible ping to each server and to compare you with players on your ISP nearby. No GPS — you choose.</p>
      <div className="onb-search">
        <Search {...IC} className="dim" />
        <input className="input" placeholder="Search cities" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search cities" />
      </div>
      <div className="onb-grid-3 onb-cities">
        {list.map((c) => (
          <button key={c.name} className={cls('onb-pick', !other && city === c.name && 'sel')} onClick={() => { setCity(c.name); setOther(false); }}>
            <MapPin size={14} strokeWidth={1.5} className="dim" /> {c.name}
          </button>
        ))}
        <button className={cls('onb-pick', other && 'sel')} onClick={() => setOther(true)}>Other country</button>
      </div>
      <Footer
        back={back}
        next={() => {
          void update(other ? { city: null, country: 'XX' } : { city, country: 'PK' });
          next();
        }}
        disabled={!other && !city}
      />
    </>
  );
}

function GameStep({ next, back, settings, update }: StepProps) {
  const [region, setRegion] = useState<RegionId>(settings.gameRegion);
  const [device, setDevice] = useState<Settings['device']>(settings.device);
  const [conn, setConn] = useState<Settings['phoneConnection']>(settings.phoneConnection);
  return (
    <>
      <h1 className="onb-title">How do you play?</h1>
      <span className="label mt-8">Region you play on</span>
      <div className="choices onb-regions mt-8" role="radiogroup" aria-label="Game region">
        {REGIONS.map((r) => {
          const min = physicsMinMs(settings.city, r.id);
          return (
            <Choice key={r.id} checked={region === r.id} onClick={() => setRegion(r.id)} title={r.name}
              sub={`${r.likelyCity.replace(' (unconfirmed)', '')}${min != null ? ` · fastest possible ${min} ms` : ''}`} />
          );
        })}
      </div>
      <span className="label mt-24" style={{ display: 'block' }}>Device</span>
      <div className="chips mt-8" role="group" aria-label="Device">
        {([['android', 'Android'], ['iphone', 'iPhone'], ['ipad', 'iPad'], ['emulator', 'PC emulator']] as const).map(([v, l]) => (
          <button key={v} className="chip" aria-pressed={device === v} onClick={() => setDevice(v)}>{l}</button>
        ))}
      </div>
      {device !== 'emulator' && (
        <>
          <span className="label mt-24" style={{ display: 'block' }}>Phone connection</span>
          <div className="chips mt-8" role="group" aria-label="Phone connection">
            <button className="chip" aria-pressed={conn === 'wifi'} onClick={() => setConn('wifi')}><Wifi size={14} strokeWidth={1.5} /> Wi-Fi</button>
            <button className="chip" aria-pressed={conn === 'ethernet'} onClick={() => setConn('ethernet')}><EthernetPort size={14} strokeWidth={1.5} /> Ethernet adapter</button>
          </div>
          {conn === 'wifi' && <p className="dim small mt-8">A USB-C Ethernet adapter plugged into your PC gives the steadiest ping. We'll show you how later.</p>}
        </>
      )}
      <Footer back={back} next={() => { void update({ gameRegion: region, device, phoneConnection: conn }); next(); }} />
    </>
  );
}

function SharingStep({ next, back, settings, update }: StepProps) {
  const [on, setOn] = useState(settings.shareAnonymous);
  return (
    <>
      <h1 className="onb-title">Share anonymous results?</h1>
      <p className="lead">Share anonymous results to improve the server list and ISP rankings. It helps everyone on your ISP see when a problem is not just them.</p>
      <div className="card onb-share">
        <div className="row between">
          <div className="row gap-12"><ShieldCheck {...IC} className="c-accent" /><strong>Share anonymous results</strong></div>
          <Toggle checked={on} onChange={setOn} label="Share anonymous results" />
        </div>
        <div className="grid-2 mt-16">
          <div>
            <span className="label">What is shared</span>
            <ul className="onb-small-list">
              <li>Ping, jitter and loss to each region</li>
              <li>Your ISP and the city you chose</li>
              <li>Game server addresses you found</li>
              <li>A random install ID</li>
            </ul>
          </div>
          <div>
            <span className="label">Never shared</span>
            <ul className="onb-small-list">
              <li>Your IP address</li>
              <li>Your name or account ID</li>
              <li>Wi-Fi names, MAC addresses</li>
              <li>Anything about other devices</li>
            </ul>
          </div>
        </div>
      </div>
      <p className="dim small mt-12">You can change this any time in Settings → Privacy.</p>
      <Footer back={back} next={() => { void update({ shareAnonymous: on }); next(); }} />
    </>
  );
}

function PermissionsStep({ next, back }: { next: () => void; back: () => void }) {
  const [loc, setLoc] = useState<'idle' | 'asking' | 'granted' | 'denied'>('idle');
  return (
    <>
      <h1 className="onb-title">Permissions, explained</h1>
      <p className="lead">Nothing is needed to run a check. Two features ask for more, and only when you use them.</p>
      <div className="panel mt-8">
        <div className="panel-row">
          <MapPin {...IC} className="dim" />
          <div style={{ flex: 1 }}>
            <strong>Location — optional</strong>
            <p className="muted small">Your OS only shows Wi-Fi network names to apps with location access. We use it to name networks in the Wi-Fi scan. No GPS position is read or stored.</p>
          </div>
          {loc === 'granted' ? <span className="st good"><Check size={14} /> Allowed</span> : (
            <button className="btn sm" disabled={loc === 'asking'} onClick={async () => {
              setLoc('asking');
              const r = await api.requestLocation().catch(() => ({ granted: false }));
              setLoc(r.granted ? 'granted' : 'denied');
            }}>{loc === 'asking' ? 'Asking…' : loc === 'denied' ? 'Ask again' : 'Allow'}</button>
          )}
        </div>
        <div className="panel-row">
          <Lock {...IC} className="dim" />
          <div style={{ flex: 1 }}>
            <strong>Administrator — only for Find my server</strong>
            <p className="muted small">Reading which game server you are on needs packet capture. It reads timing only, never game data, and asks for your password at that moment.</p>
          </div>
          <span className="dim small">Asked later</span>
        </div>
      </div>
      {loc === 'denied' && <p className="dim small mt-8">That's fine. The Wi-Fi scan still works; network names will be hidden.</p>}
      <Footer back={back} next={next} />
    </>
  );
}

function FirstCheck({ back, settings, update }: Omit<StepProps, 'next'>) {
  const nav = useNavigate();
  const start = useCheck((s) => s.start);
  const env = useApp((s) => s.env);
  const isp = ISPS.find((i) => i.id === settings.ispOverride);
  const region = REGIONS.find((r) => r.id === settings.gameRegion);
  const go = async () => {
    await update({ onboarded: true, defaultCheck: 'full' });
    nav('/');
    void start('full');
  };
  return (
    <>
      <h1 className="onb-title">Run your first Full check</h1>
      <p className="lead">About 2 minutes. It checks the cable, your router, stability, game regions, ping under load, the route and your network. Stay off big downloads while it runs.</p>
      <div className="card mt-8">
        <dl className="kv">
          <dt>Connection</dt><dd>{env?.link.kind === 'ethernet' ? 'Ethernet' : 'Wi-Fi (less accurate)'}</dd>
          <dt>ISP</dt><dd>{isp?.brand ?? 'Not set'}</dd>
          <dt>City</dt><dd>{settings.city ?? 'Outside Pakistan'}</dd>
          <dt>Game region</dt><dd>{region?.name}</dd>
          <dt>Data used</dt><dd>about 60 MB</dd>
        </dl>
      </div>
      <Footer back={back} next={go} nextLabel="Start Full check" />
    </>
  );
}
