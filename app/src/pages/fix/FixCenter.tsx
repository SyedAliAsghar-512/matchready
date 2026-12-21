import { useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { ArrowRight, BadgeCheck, Clock, ExternalLink } from 'lucide-react';
import type { Zone } from '../../lib/types';
import { FIXES, GEAR, MYTHS, fixById, type Fix } from '../../lib/content';
import { ZONE_LABEL, cls } from '../../lib/format';
import { openUrl } from '../../lib/platform';
import { Drawer, Empty, IC, PageHead, Stagger, Tabs } from '../../components/ui';
import { RestartGuide } from './RestartGuide';
import { BoosterTest, LineChecks, MbpsAdvisor } from './Tools';
import './fix.css';

type Tab = 'fixes' | 'restart' | 'myths' | 'gear' | 'booster' | 'mbps' | 'line';
const ZONES: Zone[] = ['phone', 'wifi', 'pc', 'router', 'isp', 'international', 'server'];
const LEVEL_TAG = { easy: 'good', medium: 'okay', advanced: 'bad' } as const;

const TOOL_FOR: Record<string, { label: string; tab?: Tab; path?: string }> = {
  'restart-router': { label: 'Open guided restart', tab: 'restart' },
  'booster-test': { label: 'Run booster test', tab: 'booster' },
  'more-mbps': { label: 'Open the Mbps advisor', tab: 'mbps' },
  'fibre-signal': { label: 'Check fibre signal', tab: 'line' },
  'dsl-line': { label: 'Check DSL line', tab: 'line' },
  gear: { label: 'See the gear guide', tab: 'gear' },
  'phone-brand-setup': { label: 'Open phone setup guides', path: '/phone?tab=brands' },
  'router-guide': { label: 'Open your router guide', path: '/phone?tab=router' },
  'phone-scanning': { label: 'Open phone setup guides', path: '/phone?tab=brands' },
  'change-channel': { label: 'Open your router guide', path: '/phone?tab=router' },
  'isp-report': { label: 'Make ISP report', path: '/reports' },
  'isp-report-routing': { label: 'Make ISP report', path: '/reports' },
  'isp-report-speed': { label: 'Make ISP report', path: '/reports' },
  'choose-region': { label: 'Compare regions', path: '/servers' },
};

export function FixCenter() {
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab) || 'fixes';
  const open = params.get('fix');
  const setTab = (t: Tab) => setParams({ tab: t });
  return (
    <div className="page">
      <PageHead title="Fix Center" sub="Step-by-step fixes, each tied to something MatchReady can measure, so you can check it worked." />
      <Tabs<Tab>
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'fixes', label: 'Fixes' }, { id: 'restart', label: 'Restart modem' }, { id: 'myths', label: 'Myths' }, { id: 'gear', label: 'Gear' },
          { id: 'booster', label: 'Booster test' }, { id: 'mbps', label: 'More Mbps?' }, { id: 'line', label: 'Line checks' },
        ]}
      />
      {tab === 'fixes' && <FixList onOpen={(id) => setParams({ tab: 'fixes', fix: id })} />}
      {tab === 'restart' && <RestartGuide />}
      {tab === 'myths' && <Myths />}
      {tab === 'gear' && <Gear />}
      {tab === 'booster' && <BoosterTest />}
      {tab === 'mbps' && <MbpsAdvisor />}
      {tab === 'line' && <LineChecks />}
      <FixDrawer id={open} onClose={() => setParams({ tab })} onTab={setTab} />
    </div>
  );
}

function zoneOf(f: Fix): Zone | 'other' {
  const z = f.appliesTo.find((a) => (ZONES as string[]).includes(a));
  return (z as Zone) ?? 'other';
}

function FixList({ onOpen }: { onOpen: (id: string) => void }) {
  const groups = useMemo(() => {
    const m = new Map<Zone | 'other', Fix[]>();
    for (const f of FIXES) {
      const z = zoneOf(f);
      if (!m.has(z)) m.set(z, []);
      m.get(z)!.push(f);
    }
    return [...ZONES, 'other' as const].filter((z) => m.has(z)).map((z) => ({ zone: z, fixes: m.get(z)! }));
  }, []);
  if (!FIXES.length) return <Empty title="Fix guides are not installed">They ship with the next content update. Your check results still explain each problem.</Empty>;
  let n = 0;
  return (
    <div className="stack s-32">
      {groups.map((g) => (
        <section key={g.zone}>
          <div className="row gap-8" style={{ marginBottom: 12 }}>
            <span className="label">{g.zone === 'other' ? 'Tools and extras' : ZONE_LABEL[g.zone]}</span>
            <span className="dim small num">{g.fixes.length}</span>
          </div>
          <div className="fix-grid">
            {g.fixes.map((f) => (
              <Stagger key={f.id} i={n++ % 12}>
                <button className="card click fix-card" onClick={() => onOpen(f.id)}>
                  <span className="fix-title">{f.title}</span>
                  <span className="fix-sum muted">{f.summary}</span>
                  <span className="row gap-8 fix-meta">
                    <span className={cls('tag', LEVEL_TAG[f.level])}>{f.level[0].toUpperCase() + f.level.slice(1)}</span>
                    <span className="dim small row gap-4"><Clock size={12} strokeWidth={1.5} />{f.time}</span>
                    {f.proven && <span className="dim small row gap-4"><BadgeCheck size={12} strokeWidth={1.5} />Measurable</span>}
                  </span>
                </button>
              </Stagger>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function FixDrawer({ id, onClose, onTab }: { id: string | null; onClose: () => void; onTab: (t: Tab) => void }) {
  const nav = useNavigate();
  const f = fixById(id);
  const tool = id ? TOOL_FOR[id] : undefined;
  return (
    <Drawer open={!!id} onClose={onClose} title={f?.title ?? 'Fix'}>
      {!f ? <p className="muted">This guide is not installed yet.</p> : (
        <div className="stack s-20">
          <div className="row gap-8 wrap">
            <span className={cls('tag', LEVEL_TAG[f.level])}>{f.level[0].toUpperCase() + f.level.slice(1)}</span>
            <span className="tag">{f.time}</span>
            {f.appliesTo.map((a) => <span key={a} className="tag">{ZONE_LABEL[a as Zone] ?? a}</span>)}
            {f.proven && <span className="tag good"><BadgeCheck size={12} strokeWidth={1.75} /> You can measure the result</span>}
          </div>
          <p className="lead">{f.summary}</p>
          <ol className="steps">
            {f.steps.map((s, i) => <li key={i}><span>{s.text}{s.note && <span className="step-note">{s.note}</span>}</span></li>)}
          </ol>
          <div className="row wrap">
            {tool && <button className="btn primary" onClick={() => { if (tool.tab) { onTab(tool.tab); } else if (tool.path) nav(tool.path); }}>{tool.label} <ArrowRight {...IC} /></button>}
            <button className="btn" onClick={() => nav('/')}>Run a check to confirm</button>
          </div>
          {f.related && f.related.length > 0 && (
            <div>
              <span className="label">Related</span>
              <div className="row wrap mt-8">
                {f.related.map((r) => fixById(r)).filter(Boolean).map((r) => (
                  <button key={r!.id} className="chip" onClick={() => nav(`/fix?fix=${r!.id}`)}>{r!.title}</button>
                ))}
              </div>
            </div>
          )}
          {f.sources && f.sources.length > 0 && (
            <div>
              <span className="label">Sources</span>
              <ul className="stack s-4 mt-8" style={{ listStyle: 'none' }}>
                {f.sources.map((s) => <li key={s.url}><a className="small row gap-4" onClick={() => openUrl(s.url)}>{s.title} <ExternalLink size={12} strokeWidth={1.5} /></a></li>)}
              </ul>
            </div>
          )}
        </div>
      )}
    </Drawer>
  );
}

const VERDICT = { myth: { cls: 'bad', word: 'Myth' }, partly: { cls: 'okay', word: 'Partly true' }, true: { cls: 'good', word: 'True' } } as const;

function Myths() {
  if (!MYTHS.length) return <Empty title="Myths are not installed">They ship with the next content update.</Empty>;
  return (
    <div className="myth-grid">
      {MYTHS.map((m, i) => (
        <Stagger key={m.id} i={i} className="card myth">
          <span className={cls('tag', VERDICT[m.verdict].cls)}>{VERDICT[m.verdict].word}</span>
          <h3 className="mt-12">"{m.claim}"</h3>
          <p className="muted mt-8">{m.explanation}</p>
          {m.source && (
            typeof m.source === 'string'
              ? <p className="dim small mt-8">Source: {m.source}</p>
              : <a className="small row gap-4 mt-8" onClick={() => openUrl((m.source as { url: string }).url)}>{(m.source as { title: string }).title} <ExternalLink size={12} strokeWidth={1.5} /></a>
          )}
        </Stagger>
      ))}
    </div>
  );
}

function Gear() {
  if (!GEAR.length) {
    return (
      <Empty title="Gear guide is not installed yet">
        It ships with the next content update. The short version: a Cat 6 cable, a USB-C Ethernet adapter for your phone, and a small UPS for the ONT and router fix most home problems. No affiliate links, ever.
      </Empty>
    );
  }
  const items = [...GEAR].sort((a, b) => Number(a.priority) - Number(b.priority));
  return (
    <div className="stack s-12">
      <p className="muted">In order of how much each one helps. We don't earn anything from these; there are no affiliate links.</p>
      <div className="panel">
        {items.map((g, i) => (
          <div key={g.id} className="panel-row gear-row">
            <span className="num dim">{i + 1}</span>
            <div style={{ flex: 1 }}>
              <strong>{g.name}</strong>
              <p className="muted small mt-4">{g.why}</p>
              <p className="small mt-4"><span className="dim">What to buy: </span>{g.whatToBuy}</p>
            </div>
            {g.priceHintPkr != null && <span className="tag num">Rs {typeof g.priceHintPkr === 'number' ? g.priceHintPkr.toLocaleString() : g.priceHintPkr}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}
