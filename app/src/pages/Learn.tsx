import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { LEARN, FAQ, type LearnVisual } from '../lib/content';
import { cls } from '../lib/format';
import { Empty, PageHead } from '../components/ui';
import './learn.css';

const S = { fill: 'none', stroke: 'var(--text-3)', strokeWidth: 1.5, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };

function Node({ x, y, label, accent }: { x: number; y: number; label: string; accent?: boolean }) {
  return (
    <g>
      <circle cx={x} cy={y} r={14} {...S} stroke={accent ? 'var(--accent)' : 'var(--text-3)'} />
      <text x={x} y={y + 30} textAnchor="middle" fontSize="10" fill="var(--text-3)">{label}</text>
    </g>
  );
}

export function LearnVisualSvg({ kind }: { kind: LearnVisual }) {
  return (
    <svg viewBox="0 0 400 150" width="100%" className={`lv lv-${kind}`} role="img" aria-label={`Animation: ${kind}`}>
      {kind === 'ping' && (
        <>
          <Node x={50} y={70} label="Your phone" accent />
          <Node x={350} y={70} label="Game server" />
          <path {...S} d="M66 70 H334" strokeDasharray="2 5" />
          <circle className="anim lv-pingpong" cx={66} cy={70} r={4} fill="var(--accent)" />
          <text x={200} y={40} textAnchor="middle" fontSize="11" fill="var(--text-2)">there and back = ping</text>
        </>
      )}
      {kind === 'jitter' && (
        <>
          <path {...S} d="M20 110 H380" />
          {[0, 1, 2, 3, 4, 5].map((i) => <circle key={i} className="anim lv-jit" style={{ animationDelay: `${[0, 0.35, 0.55, 1.3, 1.5, 2.4][i]}s` }} cx={20} cy={110} r={4} fill="var(--accent)" />)}
          <path d="M20 60 L70 58 L110 70 L150 44 L190 62 L230 36 L270 66 L310 50 L350 64 L380 56" fill="none" stroke="var(--okay)" strokeWidth={1.5} />
          <text x={20} y={30} fontSize="11" fill="var(--text-2)">Same average ping, uneven gaps = jitter</text>
        </>
      )}
      {kind === 'loss' && (
        <>
          <Node x={40} y={70} label="You" accent />
          <Node x={360} y={70} label="Server" />
          <path {...S} d="M56 70 H344" strokeDasharray="2 5" />
          {[0, 1, 2, 3].map((i) => <circle key={i} className={cls('anim', i === 2 ? 'lv-lost' : 'lv-go')} style={{ animationDelay: `${i * 0.6}s` }} cx={56} cy={70} r={4} fill={i === 2 ? 'var(--bad)' : 'var(--accent)'} />)}
          <text x={200} y={36} textAnchor="middle" fontSize="11" fill="var(--text-2)">1 packet in 100 never arrives = 1% loss</text>
        </>
      )}
      {kind === 'bufferbloat' && (
        <>
          <rect x={120} y={50} width={200} height={40} rx={6} {...S} />
          <text x={220} y={110} textAnchor="middle" fontSize="10" fill="var(--text-3)">router queue</text>
          {[0, 1, 2, 3, 4].map((i) => <rect key={i} className="anim lv-fill" style={{ animationDelay: `${i * 0.25}s` }} x={300 - i * 36} y={56} width={30} height={28} rx={3} fill="var(--text-3)" opacity={0.35} />)}
          <circle className="anim lv-stuck" cx={100} cy={70} r={5} fill="var(--accent)" />
          <text x={20} y={30} fontSize="11" fill="var(--text-2)">Your game packet waits behind a download</text>
        </>
      )}
      {(kind === 'nat' || kind === 'cgnat') && (
        <>
          {[0, 1, 2].map((i) => <g key={i}><rect x={20} y={24 + i * 40} width={56} height={24} rx={5} {...S} /><text x={48} y={40 + i * 40} textAnchor="middle" fontSize="9" fill="var(--text-3)">{kind === 'nat' ? ['Phone', 'PC', 'TV'][i] : `Home ${i + 1}`}</text><path {...S} d={`M76 ${36 + i * 40} L170 75`} className="anim lv-flow" /></g>)}
          <rect x={170} y={56} width={80} height={38} rx={7} {...S} stroke="var(--accent)" />
          <text x={210} y={79} textAnchor="middle" fontSize="10" fill="var(--text-2)">{kind === 'nat' ? 'Router' : 'ISP CGNAT'}</text>
          <path {...S} d="M250 75 H330" stroke="var(--accent)" />
          <text x={340} y={72} fontSize="10" fill="var(--text-2)">one</text>
          <text x={340} y={85} fontSize="10" fill="var(--text-2)">public IP</text>
        </>
      )}
      {kind === 'route' && (
        <>
          {[40, 110, 180, 320, 370].map((x, i) => <circle key={x} cx={x} cy={100} r={6} {...S} stroke={i === 4 ? 'var(--accent)' : 'var(--text-3)'} />)}
          <path {...S} d="M46 100 H104 M116 100 H174" />
          <path d="M186 100 C 220 20, 290 20, 314 100" fill="none" stroke="var(--okay)" strokeWidth={1.5} strokeDasharray="4 4" className="anim lv-dash" />
          <path {...S} d="M186 100 H314" opacity={0.35} />
          <text x={250} y={34} textAnchor="middle" fontSize="10" fill="var(--okay)">detour via Marseille</text>
          <text x={250} y={124} textAnchor="middle" fontSize="10" fill="var(--text-3)">direct path</text>
          <text x={40} y={130} textAnchor="middle" fontSize="10" fill="var(--text-3)">You</text>
          <text x={370} y={130} textAnchor="middle" fontSize="10" fill="var(--text-3)">Server</text>
        </>
      )}
    </svg>
  );
}

export function Learn() {
  const [params, setParams] = useSearchParams();
  const [faqOpen, setFaqOpen] = useState<number | null>(0);
  if (!LEARN.length) return <div className="page"><PageHead title="Learn" /><Empty title="Lessons are not installed">They ship with the next content update.</Empty></div>;
  const id = params.get('topic') ?? LEARN[0].id;
  const t = LEARN.find((x) => x.id === id) ?? LEARN[0];
  return (
    <div className="page">
      <PageHead title="Learn" sub="What the numbers mean, in plain words. Two minutes each." />
      <div className="learn">
        <nav className="learn-nav" aria-label="Topics">
          {LEARN.map((x) => (
            <button key={x.id} className={cls('learn-item', x.id === t.id && 'sel')} onClick={() => setParams({ topic: x.id })}>
              <span>{x.title}</span>
              <span className="dim small">{x.short}</span>
            </button>
          ))}
        </nav>
        <article className="stack s-16">
          <div className="card learn-visual"><LearnVisualSvg kind={t.visual} /></div>
          <div>
            <h2>{t.title}</h2>
            <p className="lead mt-8">{t.short}</p>
          </div>
          <div className="prose">{t.body.map((p) => <p key={p}>{p}</p>)}</div>
          {FAQ.length > 0 && (
            <section className="section">
              <span className="label section-label">Questions players ask</span>
              <div className="panel">
                {FAQ.map((f, i) => (
                  <div key={f.q} className="panel-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
                    <button className="faq-q" aria-expanded={faqOpen === i} onClick={() => setFaqOpen(faqOpen === i ? null : i)}>{f.q}</button>
                    {faqOpen === i && <p className="muted">{f.a}</p>}
                  </div>
                ))}
              </div>
            </section>
          )}
        </article>
      </div>
    </div>
  );
}
