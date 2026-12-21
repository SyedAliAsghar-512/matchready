import { useEffect, useRef } from 'react';
import { Route, Routes, useLocation, Navigate } from 'react-router';
import { MotionConfig } from 'motion/react';
import { useApp, useIncident, useUpdater } from './lib/store';
import { useEvidenceScheduler } from './lib/evidence';
import { ErrorBoundary, IncidentLine, ScrollReset, Sidebar, TitleBar, Toasts, UpdateBanner } from './components/shell/Shell';
import { Onboarding } from './pages/Onboarding';
import { Home } from './pages/home/Home';
import { Monitor } from './pages/Monitor';
import { Servers } from './pages/servers/Servers';
import { ServerDetail } from './pages/servers/ServerDetail';
import { PhoneWifi } from './pages/phone/PhoneWifi';
import { NetworkPage } from './pages/Network';
import { Squad } from './pages/squad/Squad';
import { Streaming } from './pages/Streaming';
import { FixCenter } from './pages/fix/FixCenter';
import { Reports } from './pages/reports/Reports';
import { HistoryPage } from './pages/History';
import { Learn } from './pages/Learn';
import { SettingsPage } from './pages/Settings';

const SIX_HOURS = 6 * 3600_000;

export function App() {
  const ready = useApp((s) => s.ready);
  const settings = useApp((s) => s.settings);
  const init = useApp((s) => s.init);
  const loc = useLocation();
  const main = useRef<HTMLElement>(null);
  const onboarded = !!settings?.onboarded;

  useEffect(() => {
    void init();
  }, [init]);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = settings?.theme === 'black' ? 'black' : 'dark';
    root.dataset.reduceMotion = String(!!settings?.reduceMotion);
    root.dataset.light = String(!!settings?.lightMode);
  }, [settings?.theme, settings?.reduceMotion, settings?.lightMode]);

  useEffect(() => {
    if (!onboarded) return;
    const loadIncidents = useIncident.getState().load;
    void loadIncidents();
    const t1 = window.setInterval(loadIncidents, 10 * 60_000);
    const check = () => {
      if (useApp.getState().settings?.autoUpdate) void useUpdater.getState().check(false);
    };
    check();
    const t2 = window.setInterval(check, SIX_HOURS);
    return () => {
      clearInterval(t1);
      clearInterval(t2);
    };
  }, [onboarded]);

  useEvidenceScheduler(onboarded);

  if (!ready) {
    return (
      <div className="app">
        <TitleBar />
        <div />
      </div>
    );
  }
  if (!onboarded) {
    return (
      <div className="app">
        <TitleBar />
        <Onboarding />
        <Toasts />
      </div>
    );
  }
  return (
    <MotionConfig reducedMotion={settings?.reduceMotion || settings?.lightMode ? 'always' : 'user'}>
    <div className="app">
      <TitleBar />
      <div className="app-body">
        <Sidebar />
        <main className="content" ref={main}>
          <ScrollReset target={main} />
          <IncidentLine />
          <UpdateBanner />
          <ErrorBoundary resetKey={loc.pathname}>
            <Routes>
              <Route path="/" element={<Home />} />
              <Route path="/monitor" element={<Monitor />} />
              <Route path="/servers" element={<Servers />} />
              <Route path="/servers/:ip" element={<ServerDetail />} />
              <Route path="/phone" element={<PhoneWifi />} />
              <Route path="/network" element={<NetworkPage />} />
              <Route path="/squad" element={<Squad />} />
              <Route path="/streaming" element={<Streaming />} />
              <Route path="/fix" element={<FixCenter />} />
              <Route path="/reports" element={<Reports />} />
              <Route path="/history" element={<HistoryPage />} />
              <Route path="/learn" element={<Learn />} />
              <Route path="/settings" element={<SettingsPage />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </ErrorBoundary>
        </main>
      </div>
      <Toasts />
    </div>
    </MotionConfig>
  );
}
