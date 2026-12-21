// "What ping does the game show?" — asked after a check and after Find my server.
// Saves a manual game reading (region + ms). That calibrates the estimates and, after a
// capture, is attached to the servers just found so the community list carries real in-game ping.
import { useState } from 'react';
import { Check } from 'lucide-react';
import type { RegionId } from '../lib/types';
import { api, errorMessage } from '../lib/api';
import { REGION_NAME } from '../lib/config';
import { toast, useApp } from '../lib/store';
import { cls } from '../lib/format';

const ORDER: RegionId[] = ['me', 'asia', 'eu', 'krjp', 'na', 'sa', 'af'];

export function GamePingAsk({
  defaultRegion,
  title = 'What ping does the game show?',
  hint = "In PUBG MOBILE open Settings › Basic › Server (just look, don't switch) and type the number shown next to your server.",
  measuredMs,
}: {
  defaultRegion?: RegionId;
  title?: string;
  hint?: string;
  /** Our own number for the same region, to show the difference after saving. */
  measuredMs?: number | null;
}) {
  const settings = useApp((s) => s.settings);
  const [region, setRegion] = useState<RegionId>(defaultRegion ?? settings?.gameRegion ?? 'me');
  const [val, setVal] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<{ region: RegionId; ms: number } | null>(null);
  // The game can show anything from 1 ms (server next door) to 999 ms.
  const valid = /^\d{1,3}$/.test(val) && Number(val) >= 1 && Number(val) <= 999;

  const save = async () => {
    if (!valid) return;
    setBusy(true);
    try {
      const msVal = Number(val);
      await api.saveGameReading({
        source: 'manual',
        at: new Date().toISOString(),
        regions: [{ regionId: region, ms: msVal, rawLabel: REGION_NAME[region] }],
        rawText: null,
      });
      setSaved({ region, ms: msVal });
      setVal('');
      toast(`Saved: ${REGION_NAME[region]} ${msVal} ms in the game.`, 'good');
    } catch (e) {
      toast(errorMessage(e), 'bad');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card gp-ask" aria-label={title}>
      <div className="gp-ask-text">
        <h3>{title}</h3>
        <p className="small muted">{hint}</p>
      </div>
      <form
        className="gp-ask-row"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <label className="gp-field">
          <span className="label">Server</span>
          <select className="input" value={region} onChange={(e) => setRegion(e.target.value as RegionId)} aria-label="Game server region">
            {ORDER.map((r) => (
              <option key={r} value={r}>{REGION_NAME[r]}</option>
            ))}
          </select>
        </label>
        <label className="gp-field">
          <span className="label">Ping in the game</span>
          <span className="row gap-4">
            <input
              className={cls('input num', val !== '' && !valid && 'invalid')}
              style={{ width: 88 }}
              inputMode="numeric"
              maxLength={3}
              placeholder="e.g. 14"
              value={val}
              onChange={(e) => setVal(e.target.value.replace(/[^0-9]/g, '').slice(0, 3))}
              aria-label="Ping shown in the game, in milliseconds"
              aria-invalid={val !== '' && !valid}
            />
            <span className="dim">ms</span>
          </span>
        </label>
        <button className="btn primary" type="submit" disabled={!valid || busy}>Save</button>
      </form>
      {saved && (
        <p className="small row gap-8 gp-ask-done">
          <Check size={14} className="c-good" />
          {REGION_NAME[saved.region]}: {saved.ms} ms in the game
          {measuredMs != null && saved.region === (defaultRegion ?? saved.region) && (
            <span className="dim">· we measured {Math.round(measuredMs)} ms ({saved.ms - measuredMs > 0 ? '+' : ''}{Math.round(saved.ms - measuredMs)} ms)</span>
          )}
        </p>
      )}
    </section>
  );
}
