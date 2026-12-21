import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { Play } from 'lucide-react';
import type { CheckReport } from '../../lib/types';
import { api } from '../../lib/api';
import { toast, useApp, useCheck } from '../../lib/store';
import { cls, ms, pct } from '../../lib/format';
import { Field, Note, Spinner, Status } from '../../components/ui';

// ---------------------------------------------------------------- booster A/B test
export function BoosterTest() {
  const settings = useApp((s) => s.settings)!;
  const phase = useCheck((s) => s.phase);
  const pctDone = useCheck((s) => s.progress?.pct ?? 0);
  const [stage, setStage] = useState<'intro' | 'a' | 'between' | 'b' | 'done'>('intro');
  const [a, setA] = useState<CheckReport | null>(null);
  const [b, setB] = useState<CheckReport | null>(null);
  const [name, setName] = useState('');
  const stageRef = useRef(stage);
  stageRef.current = stage;

  useEffect(() => useCheck.subscribe((s, prev) => {
    if (prev.phase !== 'running' || s.phase !== 'done' || !s.report) return;
    if (stageRef.current === 'a') {
      setA(s.report);
      setStage('between');
    } else if (stageRef.current === 'b') {
      setB(s.report);
      setStage('done');
    }
  }), []);

  const run = (which: 'a' | 'b') => {
    setStage(which);
    stageRef.current = which;
    void useCheck.getState().start('quick');
  };
  const pick = (r: CheckReport | null) => r?.regions.find((x) => x.regionId === settings.gameRegion) ?? r?.regions[0];
  const rows: [string, (r: CheckReport) => number | null, string][] = [
    ['Ping to your region', (r) => pick(r)?.estimate?.medianMs ?? null, 'ms'],
    ['Jitter', (r) => r.internet?.jitterMs ?? null, 'ms'],
    ['Packet loss', (r) => r.internet?.lossPct ?? null, '%'],
    ['Score', (r) => r.score, ''],
  ];
  const diff = a && b ? (pick(b)?.estimate?.medianMs ?? 0) - (pick(a)?.estimate?.medianMs ?? 0) : 0;

  return (
    <div className="grid-2" style={{ alignItems: 'start' }}>
      <div className="stack s-12">
        <h3>Does your booster actually help?</h3>
        <p className="muted">"Game boosters", RAM cleaners and ping-reducer apps claim to lower ping. This runs the same Quick check with the app off and then on, back to back, so you can see the real difference.</p>
        <Field label="Booster app name (optional)"><input className="input" value={name} placeholder="e.g. Game Turbo, GFX tool, ping booster" onChange={(e) => setName(e.target.value)} /></Field>
        <ol className="steps mt-8">
          <li className={cls(stage !== 'intro' && 'dim')}>Turn {name || 'the booster'} <strong>off</strong>, then run check A.</li>
          <li className={cls(stage !== 'between' && stage !== 'b' && 'dim')}>Turn {name || 'the booster'} <strong>on</strong>, then run check B.</li>
          <li className={cls(stage !== 'done' && 'dim')}>Compare.</li>
        </ol>
      </div>
      <div className="card">
        {stage === 'intro' && <button className="btn primary" onClick={() => run('a')}><Play size={14} strokeWidth={1.5} /> Run check A (booster off)</button>}
        {(stage === 'a' || stage === 'b') && phase === 'running' && (
          <div className="stack s-8"><span className="row gap-8"><Spinner /> Running check {stage.toUpperCase()}…</span><div className="bar"><i style={{ width: `${pctDone}%` }} /></div></div>
        )}
        {stage === 'between' && <div className="stack s-12"><Status level="good">Check A done</Status><p className="muted">Now turn {name || 'the booster'} on and wait 10 seconds.</p><div><button className="btn primary" onClick={() => run('b')}><Play size={14} strokeWidth={1.5} /> Run check B (booster on)</button></div></div>}
        {stage === 'done' && a && b && (
          <div className="stack s-12">
            <table className="tbl dense">
              <thead><tr><th /><th className="r">Off (A)</th><th className="r">On (B)</th><th className="r">Change</th></tr></thead>
              <tbody>{rows.map(([label, get, unit]) => {
                const va = get(a);
                const vb = get(b);
                const d = va != null && vb != null ? vb - va : null;
                return <tr key={label}><td>{label}</td><td className="r num">{unit === '%' ? pct(va) : ms(va)}{unit}</td><td className="r num">{unit === '%' ? pct(vb) : ms(vb)}{unit}</td><td className="r num">{d == null ? '–' : `${d > 0 ? '+' : ''}${unit === '' ? Math.round(d) : ms(d)}${unit}`}</td></tr>;
              })}</tbody>
            </table>
            <Note kind={Math.abs(diff) <= 3 ? 'info' : diff < 0 ? 'good' : 'warn'}>
              {Math.abs(diff) <= 3 ? <><strong>No real difference.</strong> Within ±3 ms is normal variation. The booster is not lowering your ping.</> : diff < 0 ? <><strong>{ms(-diff)} ms lower with it on.</strong> Run it twice more at the same time of day before you trust it.</> : <><strong>{ms(diff)} ms higher with it on.</strong> It is making things worse — uninstall it.</>}
            </Note>
            <div><button className="btn" onClick={() => { setA(null); setB(null); setStage('intro'); }}>Test again</button></div>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- do I need more Mbps?
export function MbpsAdvisor() {
  const settings = useApp((s) => s.settings)!;
  const update = useApp((s) => s.update);
  const [pkg, setPkg] = useState(String(settings.packageMbps ?? 20));
  const [hd, setHd] = useState(1);
  const [uhd, setUhd] = useState(0);
  const [dl, setDl] = useState(false);
  const [stream, setStream] = useState(false);
  const [measured, setMeasured] = useState<number | null>(null);
  useEffect(() => {
    const r = useCheck.getState().report;
    if (r?.bufferbloat?.download.mbps) setMeasured(r.bufferbloat.download.mbps);
    else api.historyList(10).then(async (l) => {
      const full = l.find((x) => x.kind !== 'quick');
      if (full) setMeasured((await api.historyGet(full.id)).bufferbloat?.download.mbps ?? null);
    }).catch(() => undefined);
  }, []);
  const need = Math.ceil((1 + hd * 5 + uhd * 20 + (dl ? 25 : 0) + (stream ? 3 : 0)) * 1.3);
  const have = Number(pkg) || 0;
  const enough = have >= need;
  return (
    <div className="grid-2" style={{ alignItems: 'start' }}>
      <div className="card stack s-16">
        <h3>What happens at home while you play?</h3>
        <Field label="Your package (Mbps)"><input className="input num" inputMode="numeric" value={pkg} onChange={(e) => setPkg(e.target.value.replace(/[^0-9]/g, ''))} onBlur={() => update({ packageMbps: Number(pkg) || null })} /></Field>
        <Counter label="Others watching HD video at the same time" v={hd} set={setHd} max={6} />
        <Counter label="4K video streams" v={uhd} set={setUhd} max={3} />
        <label className="check"><input type="checkbox" checked={dl} onChange={(e) => setDl(e.target.checked)} /> Big downloads or game updates happen while I play</label>
        <label className="check"><input type="checkbox" checked={stream} onChange={(e) => setStream(e.target.checked)} /> I stream my matches</label>
      </div>
      <div className="stack s-12">
        <div className="card">
          <div className="stats-row" style={{ border: 0, background: 'none' }}>
            <div className="stat"><span className="label">The game needs</span><span className="v num">&lt;1<span className="unit">Mbps</span></span></div>
            <div className="stat"><span className="label">Your home needs</span><span className="v num">{need}<span className="unit">Mbps</span></span></div>
            <div className="stat"><span className="label">You pay for</span><span className="v num">{have || '–'}<span className="unit">Mbps</span></span>{measured != null && <span className="s">measured {Math.round(measured)} Mbps</span>}</div>
          </div>
        </div>
        <Note kind={enough ? 'good' : 'warn'}>
          {enough
            ? <><strong>{have} Mbps is enough.</strong> A faster package will not lower your ping — ping comes from distance, the route and how your router handles load.</>
            : <><strong>You'd want about {need} Mbps</strong> for everything at once. But a bigger package only helps when the line is full; if ping jumps under load, fix bufferbloat first — it's free.</>}
        </Note>
        {measured != null && have > 0 && measured < have * 0.7 && <Note kind="warn">Your last test measured {Math.round(measured)} Mbps on a {have} Mbps package — below 70%. That's worth an ISP complaint.</Note>}
      </div>
    </div>
  );
}

function Counter({ label, v, set, max }: { label: string; v: number; set: (n: number) => void; max: number }) {
  return (
    <div className="row between">
      <span className="muted">{label}</span>
      <div className="row gap-4">
        <button className="btn sm icon" aria-label={`Fewer: ${label}`} onClick={() => set(Math.max(0, v - 1))}>−</button>
        <span className="num" style={{ width: 24, textAlign: 'center' }}>{v}</span>
        <button className="btn sm icon" aria-label={`More: ${label}`} onClick={() => set(Math.min(max, v + 1))}>+</button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- fibre + DSL line checks
export function LineChecks() {
  const nav = useNavigate();
  const saved = JSON.parse(localStorage.getItem('mr.lineStats') ?? '{}') as { fibreRxDbm?: number; dsl?: { snrDb: number; attenuationDb: number; crcErrors: number } };
  const [rx, setRx] = useState(saved.fibreRxDbm != null ? String(saved.fibreRxDbm) : '');
  const [snr, setSnr] = useState(saved.dsl ? String(saved.dsl.snrDb) : '');
  const [att, setAtt] = useState(saved.dsl ? String(saved.dsl.attenuationDb) : '');
  const [crc, setCrc] = useState(saved.dsl ? String(saved.dsl.crcErrors) : '');
  const rxN = rx ? -Math.abs(Number(rx)) : null;
  const rxLevel = rxN == null ? null : rxN < -27 ? 'bad' : rxN < -25 ? 'okay' : rxN > -8 ? 'okay' : 'good';
  const snrN = snr ? Number(snr) : null;
  const dslLevel = snrN == null ? null : snrN < 6 || Number(crc) > 500 ? 'bad' : snrN < 10 || Number(att) > 60 ? 'okay' : 'good';
  const save = (patch: object) => {
    localStorage.setItem('mr.lineStats', JSON.stringify({ ...saved, ...patch }));
    toast('Saved. It will be added to your next ISP report.', 'good', { label: 'Open reports', run: () => nav('/reports') });
  };
  const pos = rxN == null ? 0 : Math.min(100, Math.max(0, ((-rxN - 8) / 24) * 100));
  return (
    <div className="grid-2" style={{ alignItems: 'start' }}>
      <section className="card stack s-16">
        <div><h3>Fibre signal (ONT Rx power)</h3><p className="muted mt-4">Open your ONT's page (often 192.168.100.1), then Status → Optical information, and type the Rx / receive power.</p></div>
        <Field label="Rx optical power (dBm)" hint="A negative number, like −19.5"><input className="input num" value={rx} placeholder="-19.5" onChange={(e) => setRx(e.target.value.replace(/[^0-9.\-]/g, ''))} /></Field>
        <div className="rx-scale" aria-hidden>
          <div className="rx-band good" style={{ width: '70.8%' }}>Good −8 to −25</div>
          <div className="rx-band okay" style={{ width: '8.3%' }} />
          <div className="rx-band bad" style={{ width: '20.9%' }}>Bad</div>
          {rxN != null && <i style={{ left: `${pos}%` }} />}
        </div>
        {rxLevel && <Status level={rxLevel}>{rxLevel === 'good' ? 'Fibre signal is healthy' : rxLevel === 'okay' ? (rxN! > -8 ? 'Signal is unusually strong — check the reading' : 'Weak: dirty connector or a tight bend') : 'Too weak: ask your ISP to check the fibre'}</Status>}
        <div><button className="btn" disabled={rxN == null} onClick={() => save({ fibreRxDbm: rxN })}>Add to ISP report</button></div>
      </section>
      <section className="card stack s-16">
        <div><h3>DSL line (PTCL copper)</h3><p className="muted mt-4">Router page → Status → DSL / Line info. Copy the downstream numbers.</p></div>
        <div className="grid-3">
          <Field label="SNR margin (dB)"><input className="input num" value={snr} onChange={(e) => setSnr(e.target.value.replace(/[^0-9.]/g, ''))} placeholder="9.2" /></Field>
          <Field label="Attenuation (dB)"><input className="input num" value={att} onChange={(e) => setAtt(e.target.value.replace(/[^0-9.]/g, ''))} placeholder="38" /></Field>
          <Field label="CRC errors"><input className="input num" value={crc} onChange={(e) => setCrc(e.target.value.replace(/[^0-9]/g, ''))} placeholder="120" /></Field>
        </div>
        {dslLevel && <Status level={dslLevel}>{dslLevel === 'good' ? 'Line looks stable' : dslLevel === 'okay' ? 'Line is marginal — drops are likely at night' : 'Line is bad — ask for a line check'}</Status>}
        <p className="dim small">SNR margin under 6 dB or thousands of CRC errors mean the copper line itself is the problem. Over 60 dB attenuation means you are far from the exchange.</p>
        <div><button className="btn" disabled={snrN == null} onClick={() => save({ dsl: { snrDb: Number(snr), attenuationDb: Number(att) || 0, crcErrors: Number(crc) || 0 } })}>Add to ISP report</button></div>
      </section>
    </div>
  );
}
