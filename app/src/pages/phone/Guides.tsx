import { useEffect, useState } from 'react';
import { ChevronRight, ExternalLink, Router as RouterIcon } from 'lucide-react';
import type { RouterInfo } from '../../lib/types';
import { api } from '../../lib/api';
import { useApp } from '../../lib/store';
import { PHONE_BRANDS, ROUTERS, type RouterGuide } from '../../lib/content';
import { openUrl } from '../../lib/platform';
import { cls, duration } from '../../lib/format';
import { ispById } from '../../lib/config';
import { Empty, IC, Spinner } from '../../components/ui';
import { RouterIllus } from '../../components/illus';

export function BrandGuides() {
  const settings = useApp((s) => s.settings)!;
  const update = useApp((s) => s.update);
  const initial = PHONE_BRANDS.find((b) => b.id === settings.phoneBrand)?.id
    ?? PHONE_BRANDS.find((b) => (settings.device === 'iphone' || settings.device === 'ipad' ? b.os === 'ios' : b.os === 'android'))?.id
    ?? PHONE_BRANDS[0]?.id;
  const [id, setId] = useState(initial);
  if (!PHONE_BRANDS.length) {
    return <Empty title="Phone guides are not installed">They ship with the next content update. Until then, the Phone test still finds Wi-Fi scanning spikes.</Empty>;
  }
  const brand = PHONE_BRANDS.find((b) => b.id === id) ?? PHONE_BRANDS[0];
  return (
    <div className="guide-layout">
      <nav className="guide-nav" aria-label="Phone brands">
        {PHONE_BRANDS.map((b) => (
          <button key={b.id} className={cls('guide-nav-item', b.id === brand.id && 'sel')} onClick={() => { setId(b.id); void update({ phoneBrand: b.id }); }}>
            {b.name.split(' (')[0]}
            <span className="dim small">{b.os === 'ios' ? 'iOS' : 'Android'}</span>
          </button>
        ))}
      </nav>
      <div className="stack s-12">
        <div>
          <h2>{brand.name}</h2>
          {brand.note && <p className="muted mt-4">{brand.note}</p>}
        </div>
        {brand.sections.map((s, i) => (
          <section key={s.title} className="card">
            <div className="row gap-8"><span className="dim num small">{i + 1}</span><h3>{s.title}</h3></div>
            <p className="muted mt-4">{s.why}</p>
            <div className="path mt-12">{s.path.split('>').map((p, n, a) => (
              <span key={n} className="row gap-4">{p.trim()}{n < a.length - 1 && <ChevronRight size={12} strokeWidth={1.5} className="dim" />}</span>
            ))}</div>
            <ol className="steps mt-12">{s.steps.map((t) => <li key={t}>{t}</li>)}</ol>
          </section>
        ))}
      </div>
    </div>
  );
}

function matchGuide(info: RouterInfo | null): RouterGuide | undefined {
  if (!info) return undefined;
  return ROUTERS.find((r) => r.id === info.guideId)
    ?? ROUTERS.find((r) => r.match.model?.some((m) => info.model?.toUpperCase().includes(m.toUpperCase())))
    ?? ROUTERS.find((r) => r.match.manufacturer && r.match.manufacturer === info.manufacturer && !r.match.model);
}

export function RouterGuidePanel() {
  const [info, setInfo] = useState<RouterInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [pick, setPick] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    api.getRouterInfo().then(setInfo).catch(() => setInfo(null)).finally(() => setLoading(false));
  }, []);
  if (loading) return <p className="row gap-8 muted"><Spinner /> Looking for your router…</p>;
  if (!ROUTERS.length) return <Empty title="Router guides are not installed">They ship with the next content update.</Empty>;
  const detected = matchGuide(info);
  const guide = ROUTERS.find((r) => r.id === pick) ?? detected ?? ROUTERS.find((r) => r.id === 'generic') ?? ROUTERS[0];
  const adminUrl = info?.adminUrl ?? guide.adminUrl;
  return (
    <div className="guide-layout">
      <nav className="guide-nav" aria-label="Router models">
        {ROUTERS.map((r) => (
          <button key={r.id} className={cls('guide-nav-item', r.id === guide.id && 'sel')} onClick={() => setPick(r.id)}>
            {r.name}
            {r.id === detected?.id && <span className="tag accent">Yours</span>}
          </button>
        ))}
      </nav>
      <div className="stack s-12">
        <div className="card router-head">
          <RouterIllus width={110} />
          <div style={{ flex: 1 }}>
            <span className="label">{guide.id === detected?.id ? 'Detected on your network' : 'Selected guide'}</span>
            <h2 className="mt-4">{guide.name}</h2>
            <p className="muted small mt-4">
              {info?.model ? `${info.manufacturer ?? ''} ${info.model}` : 'Model not reported by the router'}
              {info?.uptimeSec != null && ` · running for ${duration(info.uptimeSec)}`}
              {guide.isps.length > 0 && ` · supplied by ${guide.isps.map((i) => ispById(i)?.brand ?? i).join(', ')}`}
            </p>
          </div>
          <button className="btn" onClick={() => openUrl(adminUrl)}><RouterIcon {...IC} /> Open router page <ExternalLink size={13} strokeWidth={1.5} /></button>
        </div>
        <p className="muted small">{guide.loginHint}</p>
        <div className="panel">
          {guide.tasks.map((t) => (
            <div key={t.id} className="panel-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 0 }}>
              <button className="router-task" aria-expanded={open === t.id} onClick={() => setOpen(open === t.id ? null : t.id)}>
                <span style={{ flex: 1, textAlign: 'left', fontWeight: 500 }}>{t.title}</span>
                <ChevronRight size={14} strokeWidth={1.5} className="dim" style={{ transform: open === t.id ? 'rotate(90deg)' : undefined, transition: 'transform var(--t)' }} />
              </button>
              {open === t.id && <ol className="steps" style={{ padding: '4px 0 12px' }}>{t.steps.map((s) => <li key={s}>{s}</li>)}</ol>}
            </div>
          ))}
        </div>
        <p className="dim small">MatchReady never logs in to your router. These are steps for you to follow; write down any setting before you change it.</p>
      </div>
    </div>
  );
}
