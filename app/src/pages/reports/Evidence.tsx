import { useSearchParams } from 'react-router';
import { Minus } from 'lucide-react';
import { SLOTS, evidenceDay, useEvidence } from '../../lib/evidence';
import { useApp } from '../../lib/store';
import { cls, dateShort, scoreLevel } from '../../lib/format';
import { Note, Status, Toggle } from '../../components/ui';

export function Evidence() {
  const [, setParams] = useSearchParams();
  const { active, startedAt, done, start, stop } = useEvidence();
  const autostart = useApp((s) => !!s.settings?.startWithComputer);
  const update = useApp((s) => s.update);
  const today = evidenceDay(startedAt);
  const count = done.length;
  const avgBy = (slot: number) => {
    const xs = done.filter((d) => d.slot === slot).map((d) => d.score);
    return xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null;
  };
  return (
    <div className="evidence">
      <div className="stack s-16">
        <section className="card">
          <div className="card-head">
            <div>
              <h3>Evidence mode</h3>
              <p className="muted small mt-4">A Quick check three times a day for 7 days — morning, evening and night — so your report shows the problem is real and repeats.</p>
            </div>
            {active ? <button className="btn" onClick={stop}>Stop</button> : <button className="btn primary" onClick={start}>Start 7 days</button>}
          </div>
          {active && startedAt && (
            <>
              <div className="row gap-12 mt-8">
                <div className="bar" style={{ flex: 1 }}><i style={{ width: `${(count / 21) * 100}%` }} /></div>
                <span className="num small">{count} of 21</span>
              </div>
              <div className="ev-grid mt-16" role="table" aria-label="Evidence checks by day">
                <span />
                {Array.from({ length: 7 }, (_, d) => {
                  const date = new Date(new Date(startedAt).getTime() + d * 86400_000);
                  return <span key={d} className={cls('ev-day small', d === today && 'today')}>{d === today ? 'Today' : dateShort(date)}</span>;
                })}
                {SLOTS.map((s, si) => (
                  <div key={s.label} style={{ display: 'contents' }}>
                    <span className="ev-slot small muted">{s.label}<span className="dim"> {s.from > 12 ? s.from - 12 : s.from}{s.from >= 12 ? ' PM' : ' AM'}</span></span>
                    {Array.from({ length: 7 }, (_, d) => {
                      const hit = done.find((x) => x.day === d && x.slot === si);
                      const past = d < today || (d === today && new Date().getHours() >= s.to);
                      return (
                        <span key={d} className={cls('ev-cell', hit && scoreLevel(hit.score), !hit && past && 'missed', !hit && !past && 'future')} title={hit ? `Score ${hit.score}` : past ? 'Missed (app was closed)' : 'Upcoming'}>
                          {hit ? <span className="num">{hit.score}</span> : past ? <Minus size={12} strokeWidth={1.5} /> : null}
                        </span>
                      );
                    })}
                  </div>
                ))}
              </div>
              <div className="row gap-24 mt-16 small">
                {SLOTS.map((s, i) => <span key={s.label} className="muted">{s.label} average <strong className="num" style={{ color: 'var(--text-1)' }}>{avgBy(i) ?? '–'}</strong></span>)}
              </div>
            </>
          )}
        </section>
        {active && count >= 6 && (
          <Note kind="good">
            <strong>You already have enough for a strong report.</strong> Night checks average {avgBy(2) ?? '–'} against {avgBy(0) ?? '–'} in the morning.
            <div className="mt-8"><button className="btn sm" onClick={() => setParams({ tab: 'build' })}>Make the report now</button></div>
          </Note>
        )}
      </div>
      <aside className="card stack s-12">
        <h3>Keep it running</h3>
        <p className="muted small">Checks only run while MatchReady is open (in the tray is fine). Missed slots are skipped, not faked.</p>
        <label className="row between"><span>Start with my computer</span><Toggle checked={autostart} onChange={(v) => update({ startWithComputer: v })} label="Start with my computer" /></label>
        <div className="stack s-4 small">
          <Status level="good">Each check uses under 1 MB</Status>
          <span className="dim">Quick checks skip the load test, so evidence mode is safe on capped plans.</span>
        </div>
      </aside>
    </div>
  );
}
