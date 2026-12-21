import { useEffect, useState } from 'react';
import { api, events, isTauri } from '../lib/api';
import { pingLevel } from '../lib/format';
import { Sparkline } from '../components/charts';
import './widget.css';

/** Always-on-top mini window (~220×64): ping number, status dot and a sparkline. */
export function Widget() {
  const [vals, setVals] = useState<(number | null)[]>([]);
  useEffect(() => {
    const off = events.onMonitorSample((s) => setVals((v) => [...v.slice(-39), s.rttMs]));
    let id: string | null = null;
    // Browser preview only: start a demo monitor so the widget has data.
    if (!isTauri) void api.monitorStart('203.0.113.24', 'Riyadh').then((r) => (id = r.monitorId));
    return () => {
      off();
      if (id) void api.monitorStop(id);
    };
  }, []);
  const last = [...vals].reverse().find((v) => v != null) ?? null;
  const lost = vals.length > 0 && vals[vals.length - 1] == null;
  const lv = lost ? 'bad' : pingLevel(last);
  return (
    <div className="widget" data-tauri-drag-region>
      <span className={`dot ${lv}`} data-tauri-drag-region />
      <span className="widget-num num" data-tauri-drag-region>{lost ? 'lost' : last ?? '–'}</span>
      {!lost && <span className="unit" data-tauri-drag-region>ms</span>}
      <span className="spacer" data-tauri-drag-region />
      <Sparkline values={vals} width={92} height={26} color={`var(--${lv === 'info' ? 'accent' : lv === 'good' ? 'accent' : lv})`} />
    </div>
  );
}
