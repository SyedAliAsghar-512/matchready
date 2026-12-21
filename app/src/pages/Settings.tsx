import { useState, type ReactNode } from 'react';
import { Check, ExternalLink, Github, Globe, RefreshCw } from 'lucide-react';
import type { CheckKind, RegionId, Settings } from '../lib/types';
import { api, errorMessage, isTauri } from '../lib/api';
import { API_BASE } from '../lib/backend';
import { toast, useApp, useUpdater } from '../lib/store';
import { CITIES, REGIONS } from '../lib/config';
import { PHONE_BRANDS } from '../lib/content';
import { GITHUB_URL, WEBSITE_URL, confirmDialog, openUrl, releaseNotesUrl, setAutostart } from '../lib/platform';
import { cls, timeAgo } from '../lib/format';
import { Modal, PageHead, Segmented, Spinner, Toggle } from '../components/ui';
import { Logo } from '../components/shell/Shell';
import { ReportProblem } from '../components/shell/ReportProblem';
import './settings.css';

const SECTIONS = [
  ['general', 'General'], ['appearance', 'Appearance'], ['tests', 'Tests'], ['phone', 'Phone & devices'], ['privacy', 'Privacy'],
  ['notifications', 'Notifications'], ['updates', 'Updates'], ['advanced', 'Advanced'], ['about', 'About'],
] as const;

const LICENCES: [string, string][] = [
  ['Tauri', 'MIT / Apache-2.0'], ['React', 'MIT'], ['React Router', 'MIT'], ['Zustand', 'MIT'], ['Motion', 'MIT'],
  ['Lucide icons', 'ISC'], ['node-qrcode', 'MIT'], ['Vite', 'MIT'], ['Rust crates (see app/src-tauri/Cargo.lock)', 'MIT / Apache-2.0'],
];

function Row({ title, sub, children }: { title: string; sub?: ReactNode; children: ReactNode }) {
  return (
    <div className="set-row">
      <div className="set-text">
        <span className="set-title">{title}</span>
        {sub && <span className="set-sub">{sub}</span>}
      </div>
      <div className="set-ctl">{children}</div>
    </div>
  );
}

export function SettingsPage() {
  const s = useApp((x) => x.settings)!;
  const env = useApp((x) => x.env);
  const update = useApp((x) => x.update);
  const [cur, setCur] = useState<string>('general');
  const [report, setReport] = useState(false);
  const [licences, setLicences] = useState(false);
  const set = <K extends keyof Settings>(k: K) => (v: Settings[K]) => void update({ [k]: v } as Partial<Settings>);
  const go = (id: string) => {
    setCur(id);
    document.getElementById(`set-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  const version = env?.appVersion ?? '1.0.0';

  return (
    <div className="page">
      <PageHead title="Settings" sub="Everything here is stored on this computer." />
      <div className="settings">
        <nav className="set-nav" aria-label="Settings sections">
          {SECTIONS.map(([id, label]) => (
            <button key={id} className={cls('set-nav-item', cur === id && 'sel')} onClick={() => go(id)}>{label}</button>
          ))}
        </nav>
        <div className="set-body">
          <section id="set-general" className="set-sec">
            <h2>General</h2>
            <div className="panel">
              <Row title="Start with my computer" sub="Needed for evidence mode and incident alerts.">
                <Toggle label="Start with my computer" checked={s.startWithComputer} onChange={(v) => { void setAutostart(v).catch((e) => toast(errorMessage(e), 'bad')); set('startWithComputer')(v); }} />
              </Row>
              <Row title={env?.os === 'macos' ? 'Keep running in the menu bar' : 'Minimize to tray'} sub="Closing the window keeps the ping dot and alerts running.">
                <Toggle label="Minimize to tray" checked={s.minimizeToTray} onChange={set('minimizeToTray')} />
              </Row>
            </div>
          </section>

          <section id="set-appearance" className="set-sec">
            <h2>Appearance</h2>
            <div className="panel">
              <Row title="Theme"><Segmented label="Theme" value={s.theme} onChange={set('theme')} options={[{ value: 'dark', label: 'Dark' }, { value: 'black', label: 'Pure black' }]} /></Row>
              <Row title="Reduce motion" sub="Turns off sliding and travelling dots."><Toggle label="Reduce motion" checked={s.reduceMotion} onChange={set('reduceMotion')} /></Row>
              <Row title="Light mode for old PCs" sub="No continuous animations; live charts update twice a second."><Toggle label="Light mode" checked={s.lightMode} onChange={set('lightMode')} /></Row>
            </div>
          </section>

          <section id="set-tests" className="set-sec">
            <h2>Tests</h2>
            <div className="panel">
              <Row title="Default check"><Segmented<CheckKind> label="Default check" value={s.defaultCheck} onChange={set('defaultCheck')} options={[{ value: 'quick', label: 'Quick' }, { value: 'full', label: 'Full' }, { value: 'deep', label: 'Deep' }]} /></Row>
              <Row title="Data-saving mode" sub="Smaller load test (about 15 MB). Turn on for 4G or capped plans."><Toggle label="Data-saving mode" checked={s.dataSaver} onChange={set('dataSaver')} /></Row>
              <Row title="Game region">
                <select className="select" value={s.gameRegion} onChange={(e) => set('gameRegion')(e.target.value as RegionId)} aria-label="Game region">
                  {REGIONS.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                </select>
              </Row>
              <Row title="City" sub="Chosen by you. No GPS is used.">
                <select className="select" value={s.city ?? ''} onChange={(e) => update({ city: e.target.value || null, country: e.target.value ? 'PK' : 'XX' })} aria-label="City">
                  {CITIES.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
                  <option value="">Other country</option>
                </select>
              </Row>
              <Row title="Your package" sub="Used to compare measured speed with what you pay for.">
                <div className="row gap-8"><input className="input num" style={{ width: 90 }} inputMode="numeric" defaultValue={s.packageMbps ?? ''} onBlur={(e) => set('packageMbps')(Number(e.target.value) || null)} aria-label="Package speed" /><span className="dim">Mbps</span></div>
              </Row>
            </div>
          </section>

          <section id="set-phone" className="set-sec">
            <h2>Phone & devices</h2>
            <div className="panel">
              <Row title="Device you play on">
                <select className="select" value={s.device} onChange={(e) => set('device')(e.target.value as Settings['device'])} aria-label="Device">
                  <option value="android">Android</option><option value="iphone">iPhone</option><option value="ipad">iPad</option><option value="emulator">PC emulator</option>
                </select>
              </Row>
              <Row title="Phone connection" sub="Ethernet skips Wi-Fi advice in phone tests.">
                <Segmented label="Phone connection" value={s.phoneConnection} onChange={set('phoneConnection')} options={[{ value: 'wifi', label: 'Wi-Fi' }, { value: 'ethernet', label: 'Ethernet adapter' }]} />
              </Row>
              {PHONE_BRANDS.length > 0 && (
                <Row title="Phone brand" sub="Picks the right setup guide.">
                  <select className="select" value={s.phoneBrand ?? ''} onChange={(e) => set('phoneBrand')(e.target.value || null)} aria-label="Phone brand">
                    <option value="">Not set</option>
                    {PHONE_BRANDS.map((b) => <option key={b.id} value={b.id}>{b.name.split(' (')[0]}</option>)}
                  </select>
                </Row>
              )}
            </div>
          </section>

          <section id="set-privacy" className="set-sec">
            <h2>Privacy</h2>
            <div className="panel">
              <Row title="Share anonymous results" sub="Pings, ISP and city only. Never your IP, name, MAC address or Wi-Fi name.">
                <Toggle label="Share anonymous results" checked={s.shareAnonymous} onChange={set('shareAnonymous')} />
              </Row>
              <Row title="Hide IP addresses in reports" sub="Replaces the last part of each address with dots."><Toggle label="Hide IP addresses in reports" checked={s.hideIpsInReports} onChange={set('hideIpsInReports')} /></Row>
              <Row title="Delete my data" sub="Removes your check history from this computer and asks our server to forget your install ID.">
                <button className="btn danger sm" onClick={async () => {
                  if (!(await confirmDialog('Delete all check history on this computer and ask the server to forget this install? This cannot be undone.'))) return;
                  try {
                    await api.deleteMyData();
                    await useApp.getState().init();
                    toast('Your data was deleted.', 'good');
                  } catch (e) {
                    toast(errorMessage(e), 'bad');
                  }
                }}>Delete my data</button>
              </Row>
            </div>
          </section>

          <section id="set-notifications" className="set-sec">
            <h2>Notifications</h2>
            <div className="panel">
              {([
                ['spikes', 'Ping spikes during Live Monitor', 'Only when the window is in the background.'],
                ['incidents', 'Internet problems affecting your ISP', 'Cable cuts and ISP-wide slowdowns.'],
                ['eveningCongestion', 'Evening slowdown warning', 'When players on your ISP report rising ping before your usual play time.'],
                ['weekly', 'Weekly report card', 'Sunday evening.'],
                ['evidence', 'Evidence mode reminders', 'When a check is missed.'],
              ] as const).map(([k, t, sub]) => (
                <Row key={k} title={t} sub={sub}><Toggle label={t} checked={s.notifications[k]} onChange={(v) => update({ notifications: { ...s.notifications, [k]: v } })} /></Row>
              ))}
            </div>
          </section>

          <section id="set-updates" className="set-sec">
            <h2>Updates</h2>
            <div className="panel">
              <Row title="Update automatically" sub="Checks when the app opens and every 6 hours, and downloads in the background."><Toggle label="Update automatically" checked={s.autoUpdate} onChange={set('autoUpdate')} /></Row>
              <UpdateRow version={version} />
            </div>
          </section>

          <section id="set-advanced" className="set-sec">
            <h2>Advanced</h2>
            <div className="panel">
              <Row title="Advanced features" sub="Find my server, one-click sharing and packet timing. These ask for an administrator password when you use them.">
                <Toggle label="Advanced features" checked={s.advancedEnabled} onChange={set('advancedEnabled')} />
              </Row>
              <Row title="Install ID" sub="Random, anonymous. Used to count unique reporters."><code className="dim small">{s.installId.slice(0, 8)}…</code></Row>
              <Row title="Server" sub="Where anonymous results and incidents come from."><code className="dim small">{isTauri ? API_BASE.replace(/^https?:\/\//, '') : 'preview (mock data)'}</code></Row>
            </div>
          </section>

          <section id="set-about" className="set-sec">
            <h2>About</h2>
            <div className="card about">
              <div className="row gap-12">
                <Logo size={28} />
                <div>
                  <h3 style={{ fontSize: 16 }}>MatchReady</h3>
                  <span className="dim small num">Version {version}{env ? ` · ${env.os === 'macos' ? 'macOS' : 'Windows'} ${env.osVersion}` : ''}</span>
                </div>
              </div>
              <p className="mt-16">Made by Syed Ali Asghar (Fast Ali).</p>
              <p className="muted small mt-4">Free for PUBG MOBILE players. Not affiliated with KRAFTON, Level Infinite or Tencent. PUBG MOBILE is a trademark of its owners.</p>
              <div className="row wrap mt-16">
                <button className="btn sm" onClick={() => openUrl(WEBSITE_URL)}><Globe size={14} strokeWidth={1.5} /> Website <ExternalLink size={12} strokeWidth={1.5} /></button>
                <button className="btn sm" onClick={() => openUrl(GITHUB_URL)}><Github size={14} strokeWidth={1.5} /> GitHub <ExternalLink size={12} strokeWidth={1.5} /></button>
                <button className="btn sm" onClick={() => setReport(true)}>Report a problem</button>
                <button className="btn ghost sm" onClick={() => setLicences(true)}>Open-source licences</button>
              </div>
            </div>
          </section>
        </div>
      </div>
      <ReportProblem open={report} onClose={() => setReport(false)} />
      <Modal open={licences} onClose={() => setLicences(false)} label="Open-source licences">
        <h2>Open-source licences</h2>
        <p className="muted mt-4">MatchReady is built on these projects. Thank you to their authors.</p>
        <table className="tbl dense mt-16"><tbody>{LICENCES.map(([n, l]) => <tr key={n}><td>{n}</td><td className="r muted">{l}</td></tr>)}</tbody></table>
        <div className="row mt-16" style={{ justifyContent: 'flex-end' }}><button className="btn" onClick={() => setLicences(false)}>Close</button></div>
      </Modal>
    </div>
  );
}

function UpdateRow({ version }: { version: string }) {
  const { status, version: next, pct, error, checkedAt, check, restart } = useUpdater();
  return (
    <div className="set-row" aria-live="polite">
      <div className="set-text">
        <span className="set-title">Version {version}</span>
        <span className="set-sub" data-testid="update-status">
          {status === 'idle' && 'Not checked yet.'}
          {status === 'checking' && 'Checking for updates…'}
          {status === 'up-to-date' && <>You're up to date.{checkedAt ? ` Checked ${timeAgo(new Date(checkedAt).toISOString())}.` : ''}</>}
          {status === 'available' && `Version ${next} is available.`}
          {status === 'downloading' && <>Downloading version {next}… <span className="num">{pct}%</span></>}
          {status === 'ready' && <>Version {next} is ready. <a onClick={() => openUrl(releaseNotesUrl(next!))}>Release notes</a></>}
          {status === 'error' && `Could not check: ${error}`}
        </span>
        {status === 'downloading' && <div className="bar mt-8" style={{ width: 240 }}><i style={{ width: `${pct}%` }} /></div>}
      </div>
      <div className="set-ctl">
        {status === 'ready' ? (
          <button className="btn primary sm" onClick={() => restart()}>Restart to update</button>
        ) : (
          <button className="btn sm" disabled={status === 'checking' || status === 'downloading'} onClick={() => check(true)}>
            {status === 'checking' || status === 'downloading' ? <Spinner /> : status === 'up-to-date' ? <Check size={14} strokeWidth={1.75} /> : <RefreshCw size={14} strokeWidth={1.5} />}
            Check for updates
          </button>
        )}
      </div>
    </div>
  );
}
