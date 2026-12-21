import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { ArrowLeft, ArrowRight, Pause, Play, TriangleAlert } from 'lucide-react';
import { RESTART } from '../../lib/content';
import { cls } from '../../lib/format';
import { CountdownRing } from '../../components/charts';
import { OntIllustration, type Led } from '../../components/illus';
import { IC } from '../../components/ui';

type Leds = Partial<Record<'POWER' | 'PON' | 'LOS' | 'LAN' | 'WLAN', Led>>;
const NORMAL: Leds = { POWER: 'on', PON: 'on', LAN: 'on', WLAN: 'blink' };

function ledsFor(key: string, counting: boolean): { main: Leds; fault?: Leds } {
  const k = key.toLowerCase();
  if (k.includes('los') || k.includes('light')) return { main: { POWER: 'on', PON: 'on', LAN: 'on', WLAN: 'on' }, fault: { POWER: 'on', PON: 'off', LOS: 'red-blink', LAN: 'on', WLAN: 'on' } };
  if (k.includes('off') || k.includes('unplug') || k.includes('power-down')) return { main: {} };
  if (k.includes('pon') || k.includes('ont-on') || k.includes('wait')) return { main: counting ? { POWER: 'on', PON: 'blink' } : { POWER: 'on', PON: 'on' } };
  if (k.includes('router')) return { main: { POWER: 'on', PON: 'on', LAN: counting ? 'blink' : 'on', WLAN: 'blink' } };
  return { main: NORMAL };
}

/** Guided modem restart: countdown ring + ONT illustration with blinking LEDs. */
export function RestartGuide() {
  const nav = useNavigate();
  const steps = RESTART.steps;
  const [i, setI] = useState(0);
  const [left, setLeft] = useState<number | null>(null);
  const [running, setRunning] = useState(false);
  const [allWarn, setAllWarn] = useState(false);
  const step = steps[i];
  const total = step.seconds ?? 0;

  useEffect(() => {
    setLeft(step.seconds ?? null);
    setRunning(false);
  }, [i, step.seconds]);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setLeft((l) => {
      if (l == null || l <= 1) {
        setRunning(false);
        return 0;
      }
      return l - 1;
    }), 1000);
    return () => clearInterval(t);
  }, [running]);

  const leds = ledsFor(`${step.id} ${step.illustration} ${step.title}`, running);
  const done = left === 0;

  return (
    <div className="restart">
      <div className="restart-warn">
        <TriangleAlert {...IC} className="c-okay" />
        <div className="stack s-4">
          {RESTART.warnings.slice(0, allWarn ? undefined : 2).map((w, n) => <span key={w} className={n === 0 ? 't1' : undefined}>{w}</span>)}
          {RESTART.warnings.length > 2 && <button className="btn link small" style={{ alignSelf: 'flex-start' }} onClick={() => setAllWarn((v) => !v)}>{allWarn ? 'Show less' : `${RESTART.warnings.length - 2} more safety notes`}</button>}
        </div>
      </div>
      <div className="restart-main card">
        <ol className="restart-steps">
          {steps.map((s, n) => (
            <li key={s.id} className={cls(n === i && 'cur', n < i && 'done')}>
              <button onClick={() => setI(n)}><span className="num">{n + 1}</span>{s.title}</button>
            </li>
          ))}
        </ol>
        <div className="restart-stage">
          <div className="restart-art">
            {leds.fault ? (
              <div className="row gap-24">
                <figure className="stack s-8" style={{ alignItems: 'center' }}><OntIllustration leds={leds.main} width={230} label="Normal: LOS off" /></figure>
                <figure className="stack s-8" style={{ alignItems: 'center' }}><OntIllustration leds={leds.fault} width={230} label="Fibre fault: LOS red" /></figure>
              </div>
            ) : <OntIllustration leds={leds.main} width={320} />}
          </div>
          <div className="restart-text">
            <span className="label">Step {i + 1} of {steps.length}</span>
            <h2 className="mt-4">{step.title}</h2>
            <p className="muted mt-8">{step.body}</p>
            {step.seconds != null && (
              <div className="row gap-16 mt-16">
                <CountdownRing total={total} left={left ?? total} size={96}>
                  <span className="num" style={{ fontSize: 22, fontWeight: 600 }}>{left ?? total}<span className="unit">s</span></span>
                </CountdownRing>
                <div className="stack s-8" style={{ alignItems: 'flex-start' }}>
                  {done ? <span className="st good">Time is up. Go to the next step.</span> : (
                    <button className="btn" onClick={() => setRunning((r) => !r)}>{running ? <><Pause size={14} strokeWidth={1.5} /> Pause</> : <><Play size={14} strokeWidth={1.5} /> Start timer</>}</button>
                  )}
                  <span className="dim small">Wait the full time — a quick off/on often doesn't reset the line.</span>
                </div>
              </div>
            )}
            <div className="row mt-24">
              <button className="btn ghost" disabled={i === 0} onClick={() => setI(i - 1)}><ArrowLeft {...IC} /> Back</button>
              {i < steps.length - 1 ? (
                <button className="btn primary" onClick={() => setI(i + 1)}>Next <ArrowRight {...IC} /></button>
              ) : (
                <button className="btn primary" onClick={() => nav('/')}>Run a check now <ArrowRight {...IC} /></button>
              )}
            </div>
          </div>
        </div>
      </div>
      {RESTART.ledGuide.length > 0 && (
        <section className="section">
          <span className="label section-label">What the lights mean</span>
          <div className="card flush">
            <table className="tbl">
              <thead><tr><th>Light</th><th>Normal</th><th>Problem</th><th>What to do</th></tr></thead>
              <tbody>{RESTART.ledGuide.map((l) => (
                <tr key={l.led}><td style={{ fontWeight: 600 }}>{l.led}</td><td className="muted">{l.normal}</td><td className="c-bad">{l.problem}</td><td className="muted">{l.action}</td></tr>
              ))}</tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
