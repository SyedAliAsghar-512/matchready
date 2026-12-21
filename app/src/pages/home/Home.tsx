import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { motion } from 'motion/react';
import { ChevronRight, Clock, EthernetPort, Wifi, X } from 'lucide-react';
import type { CheckKind, StageId } from '../../lib/types';
import type { CommunityStats, HistoryItem } from '../../lib/extra-types';
import { api } from '../../lib/api';
import { backend } from '../../lib/backend';
import { checkLive } from '../../lib/live';
import { STAGE_LABEL, SERIES_LABEL, useApp, useCheck } from '../../lib/store';
import { REGION_NAME, ispById } from '../../lib/config';
import { KIND_META, VERDICT_TEXT, cls, hourLabel, ms, pct, timeAgo, verdictLevel } from '../../lib/format';
import { LiveChart, MiniScore } from '../../components/charts';
import { IC, Note, PageHead, Segmented, Status } from '../../components/ui';
import { Results } from './Results';
import './home.css';

export function Home() {
  const phase = useCheck((s) => s.phase);
  const report = useCheck((s) => s.report);
  if (phase === 'running') return <Running />;
  if (phase === 'done' && report) return <Results report={report} />;
  return <Idle />;
}

const KINDS: { value: CheckKind; label: string }[] = [
  { value: 'quick', label: 'Quick' },
  { value: 'full', label: 'Full' },
  { value: 'deep', label: 'Deep' },
];
const KIND_DESC: Record<CheckKind, string> = {
  quick: 'Cable, router, stability and the main game regions. Good right before a match.',
  full: 'Adds ping under load, the route to your region, NAT, DNS, IPv6 and Wi-Fi around you.',
  deep: 'Everything in Full, measured for longer and to all seven regions. Best for ISP evidence.',
};
const WHAT: Record<CheckKind, StageId[]> = {
  quick: ['link', 'router', 'stability', 'servers'],
  full: ['link', 'router', 'stability', 'servers', 'load', 'route', 'network', 'wifi'],
  deep: ['link', 'router', 'stability', 'servers', 'load', 'route', 'network', 'wifi'],
};

function Idle() {
  const kind = useCheck((s) => s.kind);
  const setKind = useCheck((s) => s.setKind);
  const start = useCheck((s) => s.start);
  const error = useCheck((s) => s.error);
  const settings = useApp((s) => s.settings)!;
  const env = useApp((s) => s.env);
  const nav = useNavigate();
  const [last, setLast] = useState<HistoryItem | null>(null);
  const [stats, setStats] = useState<CommunityStats | null>(null);
  const isp = ispById(settings.ispOverride);

  useEffect(() => {
    setKind(settings.defaultCheck);
    api.historyList(1).then((l) => setLast(l[0] ?? null)).catch(() => undefined);
    backend.stats({ city: settings.city, region: settings.gameRegion }).then(setStats).catch(() => undefined);
  }, [settings.defaultCheck, settings.city, settings.gameRegion, setKind]);

  const regionStat = stats?.regions.find((r) => r.regionId === settings.gameRegion);
  const meta = KIND_META[kind];
  const wired = env?.link.kind === 'ethernet';

  return (
    <div className="page">
      <PageHead title="Pre-match check" sub="Find out if your connection is ready before you queue, and where the problem is if it isn't." />
      {error && <Note kind="bad">The last check stopped: {error}</Note>}
      <div className="home-grid">
        <section className="card home-start">
          <div className="row between">
            <Segmented label="Check length" value={kind} options={KINDS} onChange={setKind} />
            <span className="dim small num"><Clock size={13} strokeWidth={1.5} style={{ display: 'inline', verticalAlign: '-2px' }} /> {meta.time} · {meta.data}</span>
          </div>
          <p className="muted home-kind-desc">{KIND_DESC[kind]}</p>
          <div className="home-button-wrap">
            <StartButton onClick={() => start(kind)} />
          </div>
          <div className="home-what">
            {WHAT[kind].map((s) => (
              <span key={s} className="tag">{STAGE_LABEL[s]}</span>
            ))}
          </div>
          {!wired && (
            <Note kind="warn" icon={<Wifi {...IC} />}>
              This PC is on Wi-Fi. Results will include Wi-Fi delay. Plug in Ethernet for a clean reading of your ISP.
            </Note>
          )}
        </section>

        <aside className="stack s-16">
          <section className="card">
            <span className="label">Right now</span>
            <dl className="kv mt-12">
              <dt>Connection</dt>
              <dd className="row gap-4" style={{ justifyContent: 'flex-end' }}>
                {wired ? <EthernetPort size={14} strokeWidth={1.5} className="c-good" /> : <Wifi size={14} strokeWidth={1.5} className="c-okay" />}
                {wired ? `Ethernet, ${env?.link.speedMbps && env.link.speedMbps >= 1000 ? '1 Gbps' : `${env?.link.speedMbps} Mbps`}` : 'Wi-Fi'}
              </dd>
              <dt>ISP</dt><dd>{isp?.brand ?? 'Unknown'}{settings.city ? ` · ${settings.city}` : ''}</dd>
              <dt>Your region</dt><dd>{REGION_NAME[settings.gameRegion]}</dd>
            </dl>
          </section>
          {regionStat && (
            <section className="card">
              <span className="label">{isp?.brand ?? 'Your ISP'} players{settings.city ? ` in ${settings.city}` : ''}</span>
              <div className="row mt-12" style={{ alignItems: 'baseline' }}>
                <span className="big-num num" style={{ fontSize: 28 }}>{regionStat.last30MinMedianMs ?? regionStat.medianMs}</span>
                <span className="unit" style={{ fontSize: 13 }}>ms</span>
                <span className="dim small" style={{ marginLeft: 6 }}>to {REGION_NAME[settings.gameRegion]}, last 30 min</span>
              </div>
              {stats?.bestTimeTonight && (
                <p className="muted small mt-8">
                  Best time tonight: <strong style={{ color: 'var(--text-1)' }}>around {hourLabel(stats.bestTimeTonight.hour)}</strong> ({stats.bestTimeTonight.medianMs} ms median).
                </p>
              )}
              <p className="dim small mt-4">From {regionStat.samples.toLocaleString()} anonymous checks.</p>
            </section>
          )}
          {last && (
            <button className="card click home-last" onClick={() => api.historyGet(last.id).then((r) => useCheck.getState().show(r))}>
              <MiniScore score={last.score} size={40} />
              <span className="stack s-4" style={{ flex: 1, minWidth: 0, textAlign: 'left' }}>
                <span className="label">Last check</span>
                <Status level={verdictLevel(last.verdict)}>{VERDICT_TEXT[last.verdict]}</Status>
                <span className="dim small">{KIND_META[last.kind].label} · {timeAgo(last.startedAt)}</span>
              </span>
              <ChevronRight {...IC} className="dim" />
            </button>
          )}
          <button className="btn ghost" style={{ justifyContent: 'flex-start' }} onClick={() => nav('/history')}>See all checks <ChevronRight {...IC} /></button>
        </aside>
      </div>
    </div>
  );
}

function StartButton({ onClick }: { onClick: () => void }) {
  return (
    <div className="start-wrap">
      <span className="sonar idle" aria-hidden />
      <button className="start-btn" onClick={onClick} aria-label="Start check">
        <span className="start-label">Start</span>
      </button>
    </div>
  );
}

function Running() {
  const progress = useCheck((s) => s.progress);
  const stages = useCheck((s) => s.stages);
  const kind = useCheck((s) => s.kind);
  const cancel = useCheck((s) => s.cancel);
  const startedAt = useCheck((s) => s.startedAt);
  const currentIdx = progress ? stages.indexOf(progress.stage) : 0;
  const pctDone = progress?.pct ?? 0;
  const [live, setLive] = useState({ v: null as number | null, series: '', median: null as number | null, loss: 0, jitter: null as number | null });
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    const t = setInterval(() => {
      const last = checkLive.last();
      const series = last?.series ?? '';
      const pts = checkLive.points.filter((p) => p.series === series);
      const vals = pts.map((p) => p.v).filter((v): v is number => v != null);
      const sorted = [...vals].sort((a, b) => a - b);
      let j = 0;
      for (let i = 1; i < vals.length; i++) j += Math.abs(vals[i] - vals[i - 1]);
      setLive({
        v: last?.v ?? null,
        series,
        median: sorted.length ? sorted[sorted.length >> 1] : null,
        loss: pts.length ? ((pts.length - vals.length) / pts.length) * 100 : 0,
        jitter: vals.length > 1 ? j / (vals.length - 1) : null,
      });
      setElapsed(Math.round((Date.now() - startedAt) / 1000));
    }, 250);
    return () => clearInterval(t);
  }, [startedAt]);

  return (
    <div className="page">
      <PageHead title={`${KIND_META[kind].label} check running`} sub="Keep this window open and avoid big downloads until it finishes." />
      <div className="run-grid">
        <section className="card run-left">
          <div className="run-ring-wrap">
            <span className="sonar anim" aria-hidden />
            <span className="sonar anim second" aria-hidden />
            <ProgressRing pct={pctDone} />
          </div>
          <div className="row" style={{ justifyContent: 'center' }}>
            <span className="dim small num">{elapsed} s</span>
            <button className="btn sm" onClick={() => cancel()}><X size={14} strokeWidth={1.5} /> Cancel</button>
          </div>
          <ol className="stage-list" aria-live="polite">
            {stages.map((s, i) => {
              const state = i < currentIdx ? 'done' : i === currentIdx ? 'active' : 'pending';
              return (
                <li key={s} className={cls('stage', state)}>
                  <span className="stage-mark" aria-hidden>
                    {state === 'done' ? (
                      <svg width="16" height="16" viewBox="0 0 16 16">
                        <circle cx="8" cy="8" r="7" fill="var(--good-dim)" />
                        <path d="M4.8 8.2l2.2 2.2 4.2-4.6" className="draw-mark" fill="none" stroke="var(--good)" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    ) : state === 'active' ? <span className="stage-dot pulse anim" /> : <span className="stage-dot idle" />}
                  </span>
                  <span>{STAGE_LABEL[s]}</span>
                </li>
              );
            })}
          </ol>
        </section>
        <section className="card run-right">
          <div className="row between">
            <div>
              <span className="label">{SERIES_LABEL[live.series] ?? 'Starting'}</span>
              <p className="run-msg" aria-live="polite">{progress?.message ?? 'Starting…'}</p>
            </div>
            <div className="run-now">
              <span className="big-num num">{live.v == null ? '–' : ms(live.v)}</span>
              <span className="unit" style={{ fontSize: 14 }}>ms</span>
            </div>
          </div>
          <LiveChart buffer={checkLive} windowMs={10000} height={260} minY={5} seriesLabels={SERIES_LABEL} ariaLabel="Live ping during the check" />
          <div className="stats-row run-stats">
            <div className="stat"><span className="label">Median</span><span className="v md num">{ms(live.median)}<span className="unit">ms</span></span></div>
            <div className="stat"><span className="label">Jitter</span><span className="v md num">{ms(live.jitter)}<span className="unit">ms</span></span></div>
            <div className="stat"><span className="label">Lost</span><span className="v md num">{pct(live.loss)}<span className="unit">%</span></span></div>
            <div className="stat"><span className="label">Progress</span><span className="v md num">{pctDone}<span className="unit">%</span></span></div>
          </div>
        </section>
      </div>
    </div>
  );
}

function ProgressRing({ pct: p }: { pct: number }) {
  const size = 168;
  const r = 80;
  const c = 2 * Math.PI * r;
  return (
    <motion.div className="progress-ring" initial={{ scale: 0.96, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={{ duration: 0.26 }}>
      <svg width={size} height={size} style={{ transform: 'rotate(-90deg)' }}>
        <circle cx={84} cy={84} r={r} fill="var(--bg-2)" stroke="var(--bg-4)" strokeWidth={4} />
        <circle cx={84} cy={84} r={r} fill="none" stroke="var(--accent)" strokeWidth={4} strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c * (1 - p / 100)} style={{ transition: 'stroke-dashoffset 300ms var(--ease-out)' }} />
      </svg>
      <div className="progress-ring-text">
        <span className="big-num num" style={{ fontSize: 36 }}>{p}<span className="unit" style={{ fontSize: 16 }}>%</span></span>
      </div>
    </motion.div>
  );
}
