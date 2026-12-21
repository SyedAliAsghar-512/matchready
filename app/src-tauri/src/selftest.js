// Debug self-test: runs inside the real webview when MR_SELFTEST=1 and reports every command's
// outcome back to Rust. Never runs in normal use.
(async () => {
  const inv = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args || {});
  const out = {};
  const short = (v) => { try { const s = JSON.stringify(v); return s && s.length > 400 ? s.slice(0, 400) + '…' : s; } catch { return String(v); } };
  const step = async (name, fn) => {
    try { await inv('selftest_log', { msg: 'step ' + name }); } catch {}
    const t = performance.now();
    try { const v = await fn(); out[name] = { ok: true, ms: Math.round(performance.now() - t), value: short(v) }; return v; }
    catch (e) { out[name] = { ok: false, ms: Math.round(performance.now() - t), error: short(e) }; return undefined; }
  };
  const fixture = '__FIXTURE__';
  await step('get_environment', () => inv('get_environment'));
  await step('get_settings', () => inv('get_settings'));
  await step('set_settings', () => inv('set_settings', { patch: { city: 'Lahore', gameRegion: 'me' } }));
  await step('get_network_info', () => inv('get_network_info'));
  await step('get_router_info', () => inv('get_router_info'));
  await step('get_busy', () => inv('get_busy'));
  await step('get_wifi', () => inv('get_wifi'));
  await step('get_lan_devices', () => inv('get_lan_devices'));
  await step('get_pc_apps', () => inv('get_pc_apps'));
  await step('ping', () => inv('ping', { target: '1.1.1.1', count: 20, intervalMs: 50 }));
  await step('region_pings', () => inv('region_pings', { regionIds: ['me', 'asia', 'eu'] }));
  await step('get_servers', () => inv('get_servers', {}));
  await step('capture_interfaces', () => inv('capture_interfaces'));
  await step('ocr_image', () => inv('ocr_image', { path: fixture }));
  const phone = await step('phone_session_start', () => inv('phone_session_start', { mode: 'test' }));
  if (phone) await step('phone_session_stop', () => inv('phone_session_stop'));
  const mon = await step('monitor_start', () => inv('monitor_start', { targetIp: '1.1.1.1', label: 'Cloudflare' }));
  if (mon) { await new Promise((r) => setTimeout(r, 4000)); await step('monitor_stop', () => inv('monitor_stop', { monitorId: mon.monitorId })); }
  const started = await step('start_check', () => inv('start_check', { options: { kind: 'quick', regionIds: ['me', 'asia', 'eu'], includeLoad: false, includeRoute: true, includeWifi: true, dataSaver: true } }));
  let report;
  if (started) {
    const t0 = Date.now();
    while (Date.now() - t0 < 120000) {
      await new Promise((r) => setTimeout(r, 2000));
      try { report = await inv('get_check', { checkId: started.checkId }); break; } catch { /* not done yet */ }
    }
    out.check_done = report ? { ok: true, score: report.score, verdict: report.verdict, issues: report.issues.map((i) => i.id), isp: report.isp && report.isp.brand, regions: report.regions.map((r) => [r.regionId, r.estimate && r.estimate.medianMs]) } : { ok: false, error: 'timeout' };
  }
  await step('history_list', () => inv('history_list', { limit: 5 }));
  if (report) {
    await step('history_get', () => inv('history_get', { id: report.id }));
    await step('report_build', () => inv('report_build', { checkIds: [report.id], options: { hideIps: true, includeScreenshot: true, request: 'Please check the route to the Middle East.' } }));
    await step('share_card', () => inv('share_card', { checkId: report.id }));
  }
  await step('selftest_result', () => inv('selftest_result', { json: JSON.stringify(out) }));
})();
