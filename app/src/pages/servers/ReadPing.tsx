import { useEffect, useRef, useState } from 'react';
import { ImageUp, Keyboard, MonitorSmartphone, QrCode, Check } from 'lucide-react';
import type { GamePingReading, PhoneSession, RegionId, RegionPing } from '../../lib/types';
import { api, errorMessage, events } from '../../lib/api';
import { toast } from '../../lib/store';
import { ALL_REGIONS, REGION_NAME } from '../../lib/config';
import { cls, ms } from '../../lib/format';
import { NEAR_SERVER_NOTE, regionPlace, withinKm } from '../../lib/regions';
import { QrBox } from '../../components/QrBox';
import { IC, Note, Spinner } from '../../components/ui';

type Source = 'file' | 'phone' | 'screen' | 'manual';

export function ReadPing() {
  const [source, setSource] = useState<Source>('file');
  const [reading, setReading] = useState<GamePingReading | null>(null);
  const [busy, setBusy] = useState(false);
  const [estimates, setEstimates] = useState<RegionPing[]>([]);
  useEffect(() => {
    api.regionPings(ALL_REGIONS).then(setEstimates).catch(() => undefined);
  }, []);

  const run = async (p: Promise<GamePingReading>) => {
    setBusy(true);
    try {
      setReading(await p);
    } catch (e) {
      toast(`Could not read that: ${errorMessage(e)}. Try manual entry.`, 'bad');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack s-16">
      <p className="muted" style={{ maxWidth: 720 }}>
        The ping the game shows in its server list is the real number. Save it here and MatchReady will line up its own estimates with it
        (calibration), so "Live from your PC" matches what you see in the game.
      </p>
      <p className="dim small" style={{ marginTop: -8 }}>{NEAR_SERVER_NOTE}</p>
      <div className="read-sources" role="tablist">
        {([
          ['file', ImageUp, 'Drop a screenshot'],
          ['phone', QrCode, 'Upload from phone'],
          ['screen', MonitorSmartphone, 'Read from screen'],
          ['manual', Keyboard, 'Type it in'],
        ] as const).map(([id, I, label]) => (
          <button key={id} role="tab" aria-selected={source === id} className={cls('read-src', source === id && 'sel')} onClick={() => { setSource(id); setReading(null); }}>
            <I {...IC} /> {label}
          </button>
        ))}
      </div>
      {!reading && (
        <div className="card">
          {source === 'file' && <DropZone busy={busy} onFile={(b64) => run(api.ocrImage({ base64: b64 }))} />}
          {source === 'phone' && <PhoneUpload onReading={setReading} />}
          {source === 'screen' && (
            <div className="stack s-12" style={{ maxWidth: 560 }}>
              <h3>Read from screen (emulator)</h3>
              <p className="muted">Open the server list in Gameloop or BlueStacks so the region pings are visible, then press Read. Text is read on this PC; nothing is uploaded.</p>
              <div><button className="btn primary" disabled={busy} onClick={() => run(api.readScreen())}>{busy ? <Spinner /> : null} Read now</button></div>
            </div>
          )}
          {source === 'manual' && (
            <ConfirmTable
              reading={{ source: 'manual', at: new Date().toISOString(), regions: ALL_REGIONS.map((r) => ({ regionId: r, ms: null, rawLabel: REGION_NAME[r] })), rawText: null }}
              estimates={estimates}
              onDone={() => setReading(null)}
            />
          )}
        </div>
      )}
      {reading && <div className="card"><ConfirmTable reading={reading} estimates={estimates} onDone={() => setReading(null)} /></div>}
      <Note kind="warn">Only look at the server list. Don't switch region unless you mean it — the game can lock the region for days.</Note>
    </div>
  );
}

function DropZone({ onFile, busy }: { onFile: (b64: string) => void; busy: boolean }) {
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const read = (f: File | undefined) => {
    if (!f) return;
    const r = new FileReader();
    r.onload = () => onFile(String(r.result).split(',')[1] ?? '');
    r.readAsDataURL(f);
  };
  return (
    <div
      className={cls('dropzone', over && 'over')}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); read(e.dataTransfer.files[0]); }}
      onClick={() => input.current?.click()}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => e.key === 'Enter' && input.current?.click()}
    >
      {busy ? <><Spinner size={18} /><span className="muted">Reading the numbers…</span></> : (
        <>
          <ImageUp size={22} strokeWidth={1.5} className="dim" />
          <strong>Drop a screenshot of the in-game server list</strong>
          <span className="muted small">PNG or JPG. Crop is not needed. Text is read on this PC.</span>
        </>
      )}
      <input ref={input} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => read(e.target.files?.[0])} />
    </div>
  );
}

function PhoneUpload({ onReading }: { onReading: (r: GamePingReading) => void }) {
  const [session, setSession] = useState<PhoneSession | null>(null);
  const [joined, setJoined] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    api.phoneSessionStart('upload-screenshot').then((s) => alive && setSession(s)).catch((e) => toast(errorMessage(e), 'bad'));
    const a = events.onPhoneJoined((d) => setJoined(d.device));
    const b = events.onPhoneScreenshot((r) => onReading(r));
    const c = events.onPhoneError((e) => toast(`Could not read that screenshot: ${e.message}`, 'bad'));
    return () => {
      alive = false;
      a();
      b();
      c();
      void api.phoneSessionStop();
    };
  }, [onReading]);
  return (
    <div className="stack s-16">
      <h3>Send the screenshot from your phone</h3>
      {session ? <QrBox url={session.url} svg={session.qrSvg} caption="Scan with the phone's camera. Phone and PC must be on the same network." /> : <Spinner />}
      <p className="small muted row gap-8">{joined ? <><Check size={14} className="c-good" /> {joined} connected — pick the screenshot on the phone.</> : <><Spinner /> Waiting for the phone…</>}</p>
    </div>
  );
}

function ConfirmTable({ reading, estimates, onDone }: { reading: GamePingReading; estimates: RegionPing[]; onDone: () => void }) {
  const [vals, setVals] = useState<Record<string, string>>(() =>
    Object.fromEntries(reading.regions.map((r) => [r.regionId, r.ms == null ? '' : String(r.ms)])),
  );
  const [saving, setSaving] = useState(false);
  // The game can show anything from 1 ms (server next door) to 999 ms. No other minimum.
  const valid = (v: string) => v === '' || (/^\d{1,3}$/.test(v) && Number(v) >= 1 && Number(v) <= 999);
  const allValid = reading.regions.every((r) => valid(vals[r.regionId] ?? ''));
  const save = async () => {
    setSaving(true);
    try {
      const regions = reading.regions.map((r) => ({ ...r, ms: vals[r.regionId] ? Number(vals[r.regionId]) : null }));
      await api.saveGameReading({ ...reading, regions, at: new Date().toISOString() });
      toast('Saved. Region estimates are now calibrated to your game readings.', 'good');
      onDone();
    } catch (e) {
      toast(errorMessage(e), 'bad');
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="stack s-12">
      <div className="row between">
        <h3>{reading.source === 'manual' ? 'Type what the game shows' : 'Check the numbers we read'}</h3>
        {reading.source !== 'manual' && <span className="dim small">Fix anything that was misread.</span>}
      </div>
      <table className="tbl">
        <thead><tr><th>Region</th><th style={{ width: 160 }}>Game shows</th><th className="r">Our estimate</th><th className="r">Difference</th></tr></thead>
        <tbody>
          {reading.regions.map((r) => {
            const rp = estimates.find((e) => e.regionId === r.regionId);
            const est = rp?.estimate?.medianMs ?? null;
            const g = vals[r.regionId] ? Number(vals[r.regionId]) : null;
            const bad = !valid(vals[r.regionId] ?? '');
            const closer = g != null && !bad && rp?.physicsMinMs != null && g < rp.physicsMinMs;
            return (
              <tr key={r.regionId}>
                <td>{REGION_NAME[r.regionId as RegionId]}{r.rawLabel && r.rawLabel !== REGION_NAME[r.regionId as RegionId] && <span className="sub">read as "{r.rawLabel}"</span>}</td>
                <td>
                  <div className="row gap-4">
                    <input className={cls('input num', bad && 'invalid')} style={{ height: 30, width: 90 }} inputMode="numeric" maxLength={3} value={vals[r.regionId]} placeholder="–"
                      onChange={(e) => setVals({ ...vals, [r.regionId]: e.target.value.replace(/[^0-9]/g, '').slice(0, 3) })} aria-label={`Game ping for ${REGION_NAME[r.regionId as RegionId]}`} aria-invalid={bad} />
                    <span className="dim">ms</span>
                  </div>
                  {bad && <span className="sub c-bad">Enter 1 to 999</span>}
                  {closer && <span className="sub c-info">{withinKm(g!)} — closer than {regionPlace(rp!).assumedCity}</span>}
                </td>
                <td className="r num">{ms(est)} <span className="dim">ms</span></td>
                <td className="r num">{g != null && est != null ? `${g - est > 0 ? '+' : ''}${Math.round(g - est)} ms` : '–'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button className="btn ghost" onClick={onDone}>Cancel</button>
        <button className="btn primary" disabled={saving || !allValid} onClick={save}>Save reading</button>
      </div>
    </div>
  );
}
