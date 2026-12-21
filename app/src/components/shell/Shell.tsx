import { Component, useEffect, useState, type ErrorInfo, type ReactNode, type RefObject } from 'react';
import { NavLink, useLocation } from 'react-router';
import { AnimatePresence, motion } from 'motion/react';
import {
  Activity, BookOpen, ChevronDown, ChevronUp, FileText, Gauge, History, Minus, Network, Radio, Server, Settings,
  Smartphone, Square, Users, Wrench, X, EthernetPort, Wifi, TriangleAlert, ArrowRight, ExternalLink,
} from 'lucide-react';
import { isTauri } from '../../lib/api';
import { useApp, useCheck, useIncident, useToasts, useUpdater } from '../../lib/store';
import { openUrl, releaseNotesUrl, win } from '../../lib/platform';
import { timeAgo, cls } from '../../lib/format';
import { MiniScore } from '../charts';
import { IC } from '../ui';
import { ReportProblem } from './ReportProblem';
import './shell.css';

/** The MatchReady mark: a ping line shaped like an "M" ending in a live dot (same as the app icon). */
export function Logo({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden>
      <rect width="32" height="32" rx="7" fill="var(--bg-1)" />
      <rect x="0.5" y="0.5" width="31" height="31" rx="6.5" fill="none" stroke="var(--line-strong)" />
      <path d="M4.5 20H8.5L12 9.5L16 17L20 9.5L23.5 20H25" fill="none" stroke="var(--accent)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="27.6" cy="20" r="1.9" fill="var(--accent)" />
    </svg>
  );
}

export function TitleBar() {
  const env = useApp((s) => s.env);
  const [nativeCaption, setNativeCaption] = useState(false);
  useEffect(() => {
    if (env?.os === 'windows') win.isDecorated().then(setNativeCaption).catch(() => undefined);
  }, [env?.os]);
  const os = env?.os ?? 'macos';
  const link = env?.link;
  const wired = link?.kind === 'ethernet';
  return (
    <div className={cls('titlebar', os)} data-tauri-drag-region>
      {os === 'macos' && (
        <div className="tl-space" data-tauri-drag-region>
          {!isTauri && (
            <span className="fake-lights" aria-hidden>
              <i /><i /><i />
            </span>
          )}
        </div>
      )}
      <div className="tb-brand" data-tauri-drag-region>
        <Logo size={16} />
        <span data-tauri-drag-region>MatchReady</span>
      </div>
      <div className="spacer" data-tauri-drag-region />
      {link && (
        <div className={cls('tb-link', !wired && 'warn')} title={wired ? 'Wired connection' : 'Tests are less accurate on Wi-Fi'}>
          {wired ? <EthernetPort size={14} strokeWidth={1.5} /> : <Wifi size={14} strokeWidth={1.5} />}
          <span>{wired ? 'Ethernet' : 'Wi-Fi'}</span>
          {link.speedMbps != null && <span className="dim num">{link.speedMbps >= 1000 ? `${link.speedMbps / 1000} Gbps` : `${link.speedMbps} Mbps`}</span>}
        </div>
      )}
      {os === 'windows' && !nativeCaption && (
        <div className="caption">
          <button aria-label="Minimize" onClick={() => win.minimize()}><Minus size={16} strokeWidth={1} /></button>
          <button aria-label="Maximize" onClick={() => win.toggleMaximize()}><Square size={12} strokeWidth={1} /></button>
          <button aria-label="Close" className="close" onClick={() => win.close()}><X size={16} strokeWidth={1} /></button>
        </div>
      )}
    </div>
  );
}

const NAV = [
  { to: '/', label: 'Home', icon: Gauge },
  { to: '/monitor', label: 'Live Monitor', icon: Activity },
  { to: '/servers', label: 'Servers', icon: Server },
  { to: '/phone', label: 'Phone & Wi-Fi', icon: Smartphone },
  { to: '/network', label: 'Network', icon: Network },
  { to: '/squad', label: 'Squad', icon: Users },
  { to: '/streaming', label: 'Streaming', icon: Radio },
  { to: '/fix', label: 'Fix Center', icon: Wrench },
  { to: '/reports', label: 'Reports', icon: FileText },
  { to: '/history', label: 'History', icon: History },
];

export function Sidebar() {
  const phase = useCheck((s) => s.phase);
  const report = useCheck((s) => s.report);
  const pct = useCheck((s) => s.progress?.pct ?? 0);
  return (
    <nav className="sidebar" aria-label="Main">
      <div className="nav">
        {NAV.map((n) => (
          <NavLink key={n.to} to={n.to} end={n.to === '/'} className={({ isActive }) => cls('nav-item', isActive && 'active')}>
            <n.icon {...IC} aria-hidden />
            <span>{n.label}</span>
            {n.to === '/' && phase === 'running' && <span className="nav-badge num">{pct}%</span>}
          </NavLink>
        ))}
      </div>
      <div className="spacer" />
      {report && phase !== 'running' && (
        <NavLink to="/" className="nav-last">
          <MiniScore score={report.score} size={30} />
          <span className="stack s-4" style={{ minWidth: 0 }}>
            <span className="small">Last check</span>
            <span className="dim small ellipsis">{timeAgo(report.finishedAt)}</span>
          </span>
        </NavLink>
      )}
      <div className="nav">
        <NavLink to="/learn" className={({ isActive }) => cls('nav-item', isActive && 'active')}>
          <BookOpen {...IC} aria-hidden />
          <span>Learn</span>
        </NavLink>
        <NavLink to="/settings" className={({ isActive }) => cls('nav-item', isActive && 'active')}>
          <Settings {...IC} aria-hidden />
          <span>Settings</span>
        </NavLink>
      </div>
    </nav>
  );
}

export function IncidentLine() {
  const incident = useIncident((s) => s.incident);
  const dismissed = useIncident((s) => s.dismissed);
  const dismiss = useIncident((s) => s.dismiss);
  const [open, setOpen] = useState(false);
  if (!incident || incident.status === 'resolved' || dismissed === incident.id) return null;
  const hours = Math.max(1, Math.round((Date.now() - new Date(incident.startedAt).getTime()) / 3600_000));
  return (
    <div className="incident" role="status">
      <div className="incident-row">
        <TriangleAlert size={14} strokeWidth={1.75} className="c-okay" aria-hidden />
        <span className="incident-title">{incident.title}</span>
        <span className="dim small">
          {incident.addedMsEstimate != null && <>about +{incident.addedMsEstimate} ms · </>}
          {incident.status === 'possible' ? 'unconfirmed · ' : ''}since {hours} h
        </span>
        <span className="spacer" />
        <button className="btn ghost sm" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          {open ? 'Hide' : 'Details'} {open ? <ChevronUp size={14} strokeWidth={1.5} /> : <ChevronDown size={14} strokeWidth={1.5} />}
        </button>
        <button className="btn ghost sm icon" onClick={dismiss} aria-label="Hide this notice"><X size={14} strokeWidth={1.5} /></button>
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.18 }} style={{ overflow: 'hidden' }}>
            <div className="incident-detail">
              <p>{incident.detail}</p>
              {incident.sources.length > 0 && (
                <div className="row wrap gap-12 mt-8">
                  {incident.sources.map((s) => (
                    <a key={s.url} onClick={() => openUrl(s.url)} className="small row gap-4">
                      {s.publisher}: {s.title} <ExternalLink size={12} strokeWidth={1.5} />
                    </a>
                  ))}
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export function UpdateBanner() {
  const { status, version, restart } = useUpdater();
  if (status !== 'ready' || !version) return null;
  return (
    <div className="update-banner" role="status">
      <span className="dot" style={{ background: 'var(--accent)' }} />
      <span>Version {version} is ready — Restart to update</span>
      <a className="small" onClick={() => openUrl(releaseNotesUrl(version))}>Release notes</a>
      <span className="spacer" />
      <button className="btn primary sm" onClick={() => restart()}>Restart to update</button>
    </div>
  );
}

export function Toasts() {
  const { toasts, dismiss } = useToasts();
  return (
    <div className="toasts" aria-live="polite">
      <AnimatePresence>
        {toasts.map((t) => (
          <motion.div
            key={t.id}
            className={cls('toast', t.kind)}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 4 }}
            transition={{ duration: 0.18 }}
          >
            <span className={cls('dot', t.kind === 'good' ? 'good' : t.kind === 'bad' ? 'bad' : 'info')} />
            <span style={{ flex: 1 }}>{t.text}</span>
            {t.action && (
              <button className="btn sm" onClick={() => { t.action!.run(); dismiss(t.id); }}>
                {t.action.label} <ArrowRight size={14} strokeWidth={1.5} />
              </button>
            )}
            <button className="btn ghost sm icon" aria-label="Dismiss" onClick={() => dismiss(t.id)}><X size={14} strokeWidth={1.5} /></button>
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}

interface EBState { error: Error | null; report: boolean }
export class ErrorBoundary extends Component<{ children: ReactNode; resetKey?: string }, EBState> {
  state: EBState = { error: null, report: false };
  static getDerivedStateFromError(error: Error): Partial<EBState> {
    return { error };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.warn('Screen crashed', error, info.componentStack);
  }
  componentDidUpdate(prev: { resetKey?: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="page">
        <div className="empty" style={{ maxWidth: 560 }}>
          <TriangleAlert size={18} strokeWidth={1.5} className="c-bad" />
          <h3>This screen hit a problem</h3>
          <p>Your tests and history are safe. Try again, or tell us what happened so we can fix it.</p>
          <code className="dim small">{this.state.error.message}</code>
          <div className="row">
            <button className="btn primary" onClick={() => this.setState({ error: null })}>Try again</button>
            <button className="btn" onClick={() => this.setState({ report: true })}>Report a problem</button>
          </div>
        </div>
        <ReportProblem open={this.state.report} onClose={() => this.setState({ report: false })} context={this.state.error.message} />
      </div>
    );
  }
}

/** Scroll content to top on navigation. */
export function ScrollReset({ target }: { target: RefObject<HTMLElement | null> }) {
  const loc = useLocation();
  useEffect(() => {
    target.current?.scrollTo({ top: 0 });
  }, [loc.pathname, target]);
  return null;
}
