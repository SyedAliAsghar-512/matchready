import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { Play, Radio } from 'lucide-react';
import type { BufferbloatResult } from '../lib/types';
import type { SpeedResult } from '../lib/extra-types';
import { api, errorMessage } from '../lib/api';
import { STREAMING, type StreamTier } from '../lib/config';
import { toast, useApp } from '../lib/store';
import { cls, mbps, ms } from '../lib/format';
import { Note, PageHead, Segmented, Spinner, Status } from '../components/ui';
import './streaming.css';

function useElapsed(running: boolean, total: number) {
  const [p, setP] = useState(0);
  const t0 = useRef(0);
  useEffect(() => {
    if (!running) return;
    t0.current = Date.now();
    setP(0);
    const t = setInterval(() => {
      const e = (Date.now() - t0.current) / 1000;
      setP(Math.min(97, (1 - Math.exp(-e / (total / 2.2))) * 100));
    }, 200);
    return () => clearInterval(t);
  }, [running, total]);
  return p;
}

export function Streaming() {
  const nav = useNavigate();
  const dataSaver = useApp((s) => !!s.settings?.dataSaver);
  const [platformId, setPlatformId] = useState(STREAMING.platforms[0].id);
  const [secs, setSecs] = useState<'30' | '60'>('30');
  const [upload, setUpload] = useState<SpeedResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [combo, setCombo] = useState<BufferbloatResult | null>(null);
  const [comboRunning, setComboRunning] = useState(false);
  const p1 = useElapsed(testing, Number(secs));
  const p2 = useElapsed(comboRunning, 20);
  const platform = STREAMING.platforms.find((p) => p.id === platformId)!;

  const bitrate = upload ? { lo: upload.minMbps * STREAMING.headroom.min, hi: upload.minMbps * STREAMING.headroom.max } : null;
  const tiers = [...platform.tiers].sort((a, b) => a.minMbps - b.minMbps);
  const best: StreamTier | null = bitrate ? [...tiers].reverse().find((t) => t.minMbps <= bitrate.hi) ?? null : null;
  const added = combo?.upload.addedMs ?? null;

  const runUpload = async () => {
    setTesting(true);
    setUpload(null);
    setCombo(null);
    try {
      setUpload(await api.speedTest(Number(secs), 'up'));
    } catch (e) {
      toast(`Upload test failed: ${errorMessage(e)}`, 'bad');
    } finally {
      setTesting(false);
    }
  };
  const runCombo = async () => {
    setComboRunning(true);
    try {
      setCombo(await api.runBufferbloat(dataSaver));
    } catch (e) {
      toast(errorMessage(e), 'bad');
    } finally {
      setComboRunning(false);
    }
  };

  return (
    <div className="page">
      <PageHead title="Streaming" sub="Find the stream quality your upload can hold for a whole match, without making your own ping worse." />
      <section className="card">
        <span className="label">Platform</span>
        <div className="platforms mt-12">
          {STREAMING.platforms.map((p) => (
            <button key={p.id} className={cls('platform', p.id === platformId && 'sel')} onClick={() => setPlatformId(p.id)}>
              <Radio size={16} strokeWidth={1.5} />
              <span>{p.name}</span>
              <span className="dim small num">{p.tiers[p.tiers.length - 1].label}</span>
            </button>
          ))}
        </div>
        {platform.rules && <p className="dim small mt-12">{platform.rules.join(' ')}</p>}
      </section>

      <div className="stream-steps section">
        <section className="card">
          <div className="card-head"><h3>1 · Sustained upload</h3><Segmented size="sm" label="Test length" value={secs} onChange={setSecs} options={[{ value: '30', label: '30 s' }, { value: '60', label: '60 s' }]} /></div>
          <p className="muted">Streams need upload that holds steady, not a 3-second burst. We upload for {secs} seconds and keep the lowest stretch.</p>
          {testing ? (
            <div className="stack s-8 mt-16"><div className="bar"><i style={{ width: `${p1}%` }} /></div><span className="small muted row gap-8"><Spinner /> Uploading to our test server…</span></div>
          ) : (
            <button className="btn primary mt-16" onClick={runUpload}><Play size={14} strokeWidth={1.5} /> {upload ? 'Test again' : 'Start upload test'}</button>
          )}
          {upload && (
            <div className="stats-row mt-16">
              <div className="stat"><span className="label">Lowest held</span><span className="v md num">{mbps(upload.minMbps)}<span className="unit">Mbps</span></span></div>
              <div className="stat"><span className="label">Typical</span><span className="v md num">{mbps(upload.medianMbps)}<span className="unit">Mbps</span></span></div>
            </div>
          )}
        </section>

        <section className={cls('card', !upload && 'is-disabled')}>
          <h3>2 · Recommended settings for {platform.name}</h3>
          {upload && bitrate ? (
            <>
              <div className="rec mt-12">
                <div><span className="label">Bitrate</span><span className="big-num num rec-v">{mbps(bitrate.lo)}–{mbps(bitrate.hi)}<span className="unit">Mbps</span></span></div>
                <div><span className="label">Quality</span><span className="big-num rec-v">{best?.label ?? 'Too low'}</span></div>
              </div>
              <p className="muted small mt-12">{STREAMING.headroom.note} {best ? `${platform.name} suggests ${best.recMbps} Mbps for ${best.label}.` : `${platform.name} needs at least ${tiers[0].minMbps} Mbps for ${tiers[0].label}.`}</p>
              <table className="tbl dense mt-12">
                <tbody>{tiers.map((t) => (
                  <tr key={t.label}><td>{t.label}</td><td className="r num">{t.minMbps}–{t.recMbps} Mbps</td><td><Status level={bitrate.hi >= t.recMbps ? 'good' : bitrate.hi >= t.minMbps ? 'okay' : 'bad'}>{bitrate.hi >= t.recMbps ? 'Comfortable' : bitrate.hi >= t.minMbps ? 'Tight' : 'Not enough'}</Status></td></tr>
                ))}</tbody>
              </table>
            </>
          ) : <p className="muted mt-8">Run the upload test first.</p>}
        </section>

        <section className={cls('card', !upload && 'is-disabled')}>
          <h3>3 · Game while streaming</h3>
          <p className="muted mt-8">Uploads at your stream bitrate while pinging, to see how much your game ping rises when you go live.</p>
          {comboRunning ? (
            <div className="stack s-8 mt-16"><div className="bar"><i style={{ width: `${p2}%` }} /></div><span className="small muted row gap-8"><Spinner /> Streaming test data and watching ping…</span></div>
          ) : (
            <button className="btn mt-16" disabled={!upload} onClick={runCombo}>Run game + stream test</button>
          )}
          {combo && added != null && (
            <>
              <div className="rec mt-16">
                <div><span className="label">Ping while live</span><span className="big-num num rec-v">+{ms(added)}<span className="unit">ms</span></span></div>
                <div><span className="label">Verdict</span><Status level={added > STREAMING.maxAddedLatencyMs ? 'bad' : added > 15 ? 'okay' : 'good'}>{added > STREAMING.maxAddedLatencyMs ? 'Will lag your matches' : added > 15 ? 'Noticeable' : 'Fine'}</Status></div>
              </div>
              {added > STREAMING.maxAddedLatencyMs && (
                <Note kind="warn">
                  <strong>Streaming adds {ms(added)} ms to your ping.</strong> Lower the bitrate by 20%, or turn on SQM / QoS on your router so the stream can't fill the line.
                  <div className="mt-8"><button className="btn sm" onClick={() => nav('/fix?fix=streaming-qos')}>Set up QoS</button></div>
                </Note>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
