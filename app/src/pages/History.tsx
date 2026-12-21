import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { ArrowDownRight, ArrowUpRight, Trash2 } from 'lucide-react';
import type { CheckReport } from '../lib/types';
import type { CommunityStats, HistoryItem } from '../lib/extra-types';
import { api } from '../lib/api';
import { backend } from '../lib/backend';
import { useApp, useCheck, toast } from '../lib/store';
import { REGION_NAME, ispById } from '../lib/config';
import { KIND_META, VERDICT_TEXT, dateShort, dateTime, hourLabel, ms, pct, verdictLevel } from '../lib/format';
import { Heatmap, LineChart, MiniScore } from '../components/charts';
import { Empty, PageHead, Status } from '../components/ui';
import { confirmDialog } from '../lib/platform';
import './history.css';

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const dow = (d: Date) => (d.getDay() + 6) % 7;

export function HistoryPage() {
  const nav = useNavigate();
  const settings = useApp((s) => s.settings)!;
  const [items, setItems] = useState<HistoryItem[] | null>(null);
  const [stats, setStats] = useState<CommunityStats | null>(null);
  const [a, setA] = useState('');
  const [b, setB] = useState('');
  const [ra, setRa] = useState<CheckReport | null>(null);
  const [rb, setRb] = useState<CheckReport | null>(null);
  const isp = ispById(settings.ispOverride);

  useEffect(() => {
    api.historyList(200).then((l) => {
      setItems(l);
      const full = l.filter((x) => x.kind !== 'quick');
      if (full.length >= 2) {
        setA(full[full.length - 1].id);
        setB(full[0].id);
      }
    }).catch(() => setItems([]));
    backend.stats({ city: settings.city, region: settings.gameRegion }).then(setStats).catch(() => undefined);
  }, [settings.city, settings.gameRegion]);
  useEffect(() => { if (a) api.historyGet(a).then(setRa).catch(() => setRa(null)); }, [a]);
  useEffect(() => { if (b) api.historyGet(b).then(setRb).catch(() => setRb(null)); }, [b]);

  const week = useMemo(() => {
    if (!items) return null;
    const now = Date.now();
    const thisW = items.filter((i) => now - new Date(i.startedAt).getTime() < 7 * 86400_000);
    const lastW = items.filter((i) => { const d = now - new Date(i.startedAt).getTime(); return d >= 7 * 86400_000 && d < 14 * 86400_000; });
    const avg = (xs: HistoryItem[]) => (xs.length ? Math.round(xs.reduce((s, x) => s + x.score, 0) / xs.length) : null);
    const byHour = new Map<number, number[]>();
    for (const i of thisW) {
      const h = new Date(i.startedAt).getHours();
      byHour.set(h, [...(byHour.get(h) ?? []), i.score]);
    }
    const hours = [...byHour.entries()].map(([h, s]) => ({ h, v: s.reduce((x, y) => x + y, 0) / s.length }));
    hours.sort((x, y) => y.v - x.v);
    return {
      count: thisW.length, avg: avg(thisW), prev: avg(lastW),
      best: hours[0]?.h ?? null, worst: hours[hours.length - 1]?.h ?? null,
      ready: thisW.filter((i) => i.verdict === 'ready').length,
    };
  }, [items]);

  const heat = useMemo(() => {
    const cells: (number[] | null)[][] = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => null));
    for (const i of items ?? []) {
      const d = new Date(i.startedAt);
      const c = cells[dow(d)][d.getHours()];
      cells[dow(d)][d.getHours()] = c ? [...c, i.score] : [i.score];
    }
    return cells.map((r) => r.map((c) => (c ? c.reduce((x, y) => x + y, 0) / c.length : null)));
  }, [items]);

  if (!items) return <div className="page"><PageHead title="History" /></div>;
  if (!items.length) {
    return (
      <div className="page">
        <PageHead title="History" />
        <Empty title="No checks yet" action={<button className="btn primary" onClick={() => { void useCheck.getState().start('full'); nav('/'); }}>Run a Full check</button>}>Every check you run is saved here on this computer, so you can see when your connection is at its best.</Empty>
      </div>
    );
  }
  const sorted = [...items].sort((x, y) => x.startedAt.localeCompare(y.startedAt));
  const delta = week?.avg != null && week.prev != null ? week.avg - week.prev : null;
  const community = stats?.regions.find((r) => r.regionId === settings.gameRegion);

  return (
    <div className="page">
      <PageHead title="History" sub="Your checks over time, and the hours your connection is at its best." />

      {week && (
        <section className="card week">
          <div>
            <span className="label">This week</span>
            <div className="row gap-12 mt-8" style={{ alignItems: 'baseline' }}>
              <span className="big-num num" style={{ fontSize: 36 }}>{week.avg ?? '–'}</span>
              <span className="muted">average score</span>
              {delta != null && <span className={`row gap-4 small ${delta >= 0 ? 'c-good' : 'c-bad'}`}>{delta >= 0 ? <ArrowUpRight size={14} /> : <ArrowDownRight size={14} />}{Math.abs(delta)} vs last week</span>}
            </div>
          </div>
          <div className="week-facts">
            <div><span className="label">Checks</span><span className="num">{week.count}</span></div>
            <div><span className="label">Ready to play</span><span className="num">{week.ready} of {week.count}</span></div>
            <div><span className="label">Best time</span><span>{week.best != null ? `around ${hourLabel(week.best)}` : '–'}</span></div>
            <div><span className="label">Worst time</span><span>{week.worst != null ? `around ${hourLabel(week.worst)}` : '–'}</span></div>
          </div>
        </section>
      )}

      <div className="hist-grid section">
        <section className="card">
          <div className="card-head"><h3>Match readiness over time</h3><span className="dim small">{items.length} checks</span></div>
          <LineChart
            series={[{ id: 's', label: 'Score', points: sorted.map((i) => ({ x: new Date(i.startedAt).getTime(), y: i.score })) }]}
            guides={[{ y: 80, label: 'Ready', color: 'var(--good)' }, { y: 50, label: 'Playable', color: 'var(--okay)' }]}
            xFormat={(x) => dateShort(new Date(x))}
            yUnit="" yMaxHint={100} height={210} ariaLabel="Score over time"
          />
        </section>
        <section className="card">
          <div className="card-head"><h3>{isp?.brand ?? 'Your ISP'} players, by hour</h3><span className="dim small">{REGION_NAME[settings.gameRegion]}</span></div>
          {community ? (
            <LineChart
              series={[{ id: 'c', label: 'Median', points: community.byHour.map((v, h) => ({ x: h, y: v })) }]}
              xFormat={(x) => hourLabel(Math.round(x))} height={210} ariaLabel="Community median ping by hour"
            />
          ) : <p className="muted">Turn on anonymous sharing to see this.</p>}
        </section>
      </div>

      <section className="section card">
        <div className="card-head"><h3>Best time to play</h3><span className="dim small">Your average score by hour and day</span></div>
        <Heatmap cells={heat} rows={DAYS} format={(v) => `score ${Math.round(v)}`} ariaLabel="Average score by weekday and hour" />
      </section>

      <section className="section card">
        <div className="card-head"><h3>Before and after</h3><span className="dim small">Compare any two checks, e.g. before and after a router change</span></div>
        <div className="row gap-12">
          <select className="select" value={a} onChange={(e) => setA(e.target.value)} aria-label="Before">{items.map((i) => <option key={i.id} value={i.id}>Before: {dateTime(i.startedAt)} · {KIND_META[i.kind].label} · {i.score}</option>)}</select>
          <select className="select" value={b} onChange={(e) => setB(e.target.value)} aria-label="After">{items.map((i) => <option key={i.id} value={i.id}>After: {dateTime(i.startedAt)} · {KIND_META[i.kind].label} · {i.score}</option>)}</select>
        </div>
        {ra && rb && <Compare a={ra} b={rb} region={settings.gameRegion} />}
      </section>

      <section className="section">
        <span className="label section-label">All checks</span>
        <div className="card flush">
          <table className="tbl">
            <thead><tr><th>When</th><th>Type</th><th>Score</th><th>Verdict</th><th>ISP</th><th /></tr></thead>
            <tbody>
              {items.slice(0, 60).map((i) => (
                <tr key={i.id} className="click" tabIndex={0} onClick={() => api.historyGet(i.id).then((r) => { useCheck.getState().show(r); nav('/'); })}>
                  <td>{dateTime(i.startedAt)}</td>
                  <td className="muted">{KIND_META[i.kind].label}</td>
                  <td><MiniScore score={i.score} size={28} /></td>
                  <td><Status level={verdictLevel(i.verdict)}>{VERDICT_TEXT[i.verdict]}</Status></td>
                  <td className="muted">{i.ispBrand}</td>
                  <td className="r">
                    <button className="btn ghost sm icon" aria-label="Delete check" onClick={async (e) => {
                      e.stopPropagation();
                      if (!(await confirmDialog('Delete this check from history?'))) return;
                      await api.historyDelete(i.id);
                      setItems((l) => (l ?? []).filter((x) => x.id !== i.id));
                      toast('Check deleted', 'info');
                    }}><Trash2 size={14} strokeWidth={1.5} /></button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function Compare({ a, b, region }: { a: CheckReport; b: CheckReport; region: string }) {
  const pick = (r: CheckReport) => r.regions.find((x) => x.regionId === region) ?? r.regions[0];
  const rows: { label: string; va: number | null; vb: number | null; unit: string; lowerBetter: boolean; fmt?: (v: number | null) => string }[] = [
    { label: 'Score', va: a.score, vb: b.score, unit: '', lowerBetter: false, fmt: (v) => String(v ?? '–') },
    { label: `Ping to ${pick(a)?.name ?? 'region'}`, va: pick(a)?.estimate?.medianMs ?? null, vb: pick(b)?.estimate?.medianMs ?? null, unit: 'ms', lowerBetter: true },
    { label: 'Jitter', va: a.internet?.jitterMs ?? null, vb: b.internet?.jitterMs ?? null, unit: 'ms', lowerBetter: true },
    { label: 'Packet loss', va: a.internet?.lossPct ?? null, vb: b.internet?.lossPct ?? null, unit: '%', lowerBetter: true, fmt: pct },
    { label: 'Ping added under load', va: a.bufferbloat?.download.addedMs ?? null, vb: b.bufferbloat?.download.addedMs ?? null, unit: 'ms', lowerBetter: true },
    { label: 'Router', va: a.router?.medianMs ?? null, vb: b.router?.medianMs ?? null, unit: 'ms', lowerBetter: true },
  ];
  return (
    <table className="tbl mt-16">
      <thead><tr><th /><th className="r">Before</th><th className="r">After</th><th className="r">Change</th></tr></thead>
      <tbody>{rows.map((r) => {
        const d = r.va != null && r.vb != null ? r.vb - r.va : null;
        const better = d == null || Math.abs(d) < 0.5 ? null : r.lowerBetter ? d < 0 : d > 0;
        const f = r.fmt ?? ((v: number | null) => ms(v));
        return (
          <tr key={r.label}>
            <td>{r.label}</td>
            <td className="r num">{f(r.va)}{r.unit && <span className="dim"> {r.unit}</span>}</td>
            <td className="r num">{f(r.vb)}{r.unit && <span className="dim"> {r.unit}</span>}</td>
            <td className={`r num ${better == null ? 'dim' : better ? 'c-good' : 'c-bad'}`}>{d == null ? '–' : `${d > 0 ? '+' : ''}${r.unit === '%' ? pct(d) : r.unit ? ms(d) : Math.round(d)}${r.unit ? ` ${r.unit}` : ''}`}</td>
          </tr>
        );
      })}</tbody>
    </table>
  );
}
