import '../layout';
import '../styles/squad.css';
import bundledRegions from '../../../shared/config/regions.json';
import { API, WS_API } from '../config';
import { $, clear, fetchJson, h, HttpError, status } from '../lib/dom';
import { formatTime, REGION_ORDER, regionName } from '../lib/format';
import { runLightTest, type LightTestOutput, type RegionCfg, type StageUpdate } from '../squad/lighttest';
import {
  cleanNickname,
  formatCode,
  normalizeCode,
  parseState,
  type MemberResult,
  type ServerMessage,
  type SquadState,
} from '../squad/protocol';
import { SquadSocket, type ConnState } from '../squad/socket';
import { renderBest, renderFixes, renderTable, stageRow, VERDICT_TEXT } from '../squad/view';

const NICK_KEY = 'mr.squad.nick';

type View = 'code' | 'join' | 'room' | 'ended';

const app = {
  code: null as string | null,
  nick: '',
  includeDownload: true,
  state: null as SquadState | null,
  meId: null as string | null,
  socket: null as SquadSocket | null,
  conn: 'connecting' as ConnState,
  connInfo: { attempt: 0, nextInMs: null as number | null },
  myResult: null as MemberResult | null,
  myOutput: null as LightTestOutput | null,
  testing: false,
  testAbort: null as AbortController | null,
  startTimer: undefined as number | undefined,
  stages: new Map<string, StageUpdate>(),
  regions: null as RegionCfg[] | null,
  liveTimer: undefined as number | undefined,
};

// ------------------------------------------------------------------ helpers
function showView(v: View) {
  for (const el of document.querySelectorAll<HTMLElement>('[data-view]')) el.hidden = el.dataset.view !== v;
  document.body.dataset.sqView = v;
}

function setText(sel: string, text: string) {
  const el = $(sel);
  if (el) el.textContent = text;
}

function storedNick(): string {
  try {
    return localStorage.getItem(NICK_KEY) ?? '';
  } catch {
    return '';
  }
}

function storeNick(n: string) {
  try {
    localStorage.setItem(NICK_KEY, n);
  } catch {
    /* private mode */
  }
}

function meteredConnection(): { metered: boolean; cellular: boolean } {
  const c = (navigator as Navigator & { connection?: { saveData?: boolean; type?: string } }).connection;
  const cellular = c?.type === 'cellular';
  return { metered: !!c?.saveData || cellular, cellular };
}

// ------------------------------------------------------------------ regions to test
function parseRegions(list: unknown): RegionCfg[] {
  if (!Array.isArray(list)) return [];
  const out: RegionCfg[] = [];
  for (const r of list) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const id = typeof o.id === 'string' ? o.id : typeof o.regionId === 'string' ? o.regionId : null;
    if (!id || !Array.isArray(o.targets)) continue;
    const targets = o.targets
      .filter((t): t is Record<string, unknown> => !!t && typeof t === 'object' && typeof (t as Record<string, unknown>).host === 'string')
      .map((t) => ({ host: String(t.host), provider: typeof t.provider === 'string' ? t.provider : undefined }));
    if (!targets.length) continue;
    out.push({ id, name: typeof o.name === 'string' ? o.name : regionName(id), targets });
  }
  return out.sort((a, b) => {
    const ia = REGION_ORDER.indexOf(a.id as never);
    const ib = REGION_ORDER.indexOf(b.id as never);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
}

async function loadRegions(): Promise<RegionCfg[]> {
  if (app.regions) return app.regions;
  try {
    const cfg = await fetchJson<{ regions?: unknown }>(`${API}/v1/config`, { timeoutMs: 6000 });
    const parsed = parseRegions(cfg?.regions);
    if (parsed.length) {
      app.regions = parsed;
      return parsed;
    }
  } catch {
    /* backend down: use the list bundled at build time */
  }
  app.regions = parseRegions((bundledRegions as { regions?: unknown }).regions);
  return app.regions;
}

function regionsForTest(all: RegionCfg[]): RegionCfg[] {
  const wanted = app.state?.regionIds;
  if (wanted && wanted.length) {
    const picked = all.filter((r) => wanted.includes(r.id));
    if (picked.length) return picked;
  }
  return all;
}

// ------------------------------------------------------------------ rendering
function renderConn() {
  const el = $('[data-conn]');
  if (!el) return;
  clear(el);
  if (app.conn === 'open') el.append(status('good', 'Connected'));
  else if (app.conn === 'reconnecting') {
    const secs = app.connInfo.nextInMs ? Math.max(1, Math.round(app.connInfo.nextInMs / 1000)) : null;
    el.append(status('okay', secs ? `Reconnecting in ${secs} s` : 'Reconnecting…'));
  } else if (app.conn === 'connecting') {
    el.append(status('info', app.connInfo.attempt > 0 ? `Can't reach the squad server, retrying` : 'Connecting…'));
  }
}

function renderPhase() {
  const el = $('[data-phase]');
  if (!el) return;
  clear(el);
  const s = app.state;
  if (!s) {
    el.append(h('p', { class: 'muted' }, 'Joining the room…'));
    return;
  }
  const others = s.members.filter((m) => m.id !== app.meId).length;
  let text: string;
  if (app.testing) text = "Testing your connection. Keep this page open and don't switch apps until it finishes.";
  else if (app.startTimer !== undefined) text = 'The leader started the check. Starting in a moment…';
  else if (s.phase === 'lobby') text = `Waiting for the leader to start. Keep this page open; your test starts by itself. ${others === 1 ? '1 other player' : `${others} other players`} in the room.`;
  else if (s.phase === 'testing') text = app.myResult ? 'Your result is in. Waiting for the rest of the squad.' : 'The squad is testing.';
  else if (s.phase === 'results') text = app.myResult ? 'Results are in.' : 'Results are in. To add yours, ask the leader to start the check again.';
  else text = 'Match in progress. Live pings update every few seconds while this page is open.';
  el.append(h('p', null, text));
}

function renderRoomInfo() {
  const s = app.state;
  if (!s) {
    setText('[data-room-info]', 'Joining…');
    return;
  }
  const n = s.members.length;
  const closes = s.expiresAt ? formatTime(s.expiresAt) : '';
  setText('[data-room-info]', `${n} of 6 players${closes ? ` · room closes at ${closes}` : ''}`);
}

function renderAll() {
  document.body.classList.toggle('sq-has-result', !!app.myResult && !app.testing);
  renderConn();
  renderPhase();
  renderRoomInfo();
  const tbl = $('[data-table]')!;
  const best = $('[data-best]')!;
  const fixes = $('[data-fixes]')!;
  clear(tbl);
  clear(best);
  clear(fixes);
  if (app.state) {
    tbl.append(renderTable({ state: app.state, meId: app.meId, myResult: app.myResult, myTesting: app.testing }));
    const b = renderBest(app.state);
    if (b) best.append(b);
  }
  if (app.myResult) fixes.append(renderFixes(app.myResult));
}

function renderStages() {
  const list = $('[data-stages]');
  if (!list) return;
  clear(list);
  for (const u of app.stages.values()) list.append(stageRow(u));
}

function renderMine() {
  const box = $('[data-mine]');
  if (!box) return;
  clear(box);
  const out = app.myOutput;
  if (!out) {
    box.hidden = true;
    return;
  }
  const [lvl, word] = VERDICT_TEXT[out.result.verdict];
  box.hidden = false;
  box.append(
    h('span', { class: 'sq-mine-score num' }, String(out.result.score), h('span', { class: 'unit' }, ' / 100 est.')),
    status(lvl, word),
    h(
      'span',
      { class: 'muted small' },
      out.server.medianMs !== null ? `Server ${Math.round(out.server.medianMs)} ms` : 'Server: no reply',
      out.server.jitterMs !== null ? ` · jitter ${Math.round(out.server.jitterMs)} ms` : '',
      out.downMbps !== null ? ` · ${out.downMbps >= 10 ? Math.round(out.downMbps) : out.downMbps.toFixed(1)} Mbps down` : '',
      out.chosenRegion ? ` · scored on ${regionName(out.chosenRegion)}` : '',
    ),
  );
}

function end(title: string, text: string, action?: { label: string; run: () => void }) {
  stopTest();
  stopLive();
  app.socket?.stop();
  app.socket = null;
  setText('[data-ended-title]', title);
  setText('[data-ended-text]', text);
  const btn = $('[data-ended-action]') as HTMLButtonElement;
  btn.hidden = !action;
  btn.onclick = action ? () => action.run() : null;
  if (action) btn.textContent = action.label;
  showView('ended');
}

// ------------------------------------------------------------------ light test
function stopTest() {
  window.clearTimeout(app.startTimer);
  app.startTimer = undefined;
  app.testAbort?.abort();
  app.testAbort = null;
  app.testing = false;
}

async function startTest() {
  stopTest();
  const ctrl = new AbortController();
  app.testAbort = ctrl;
  app.testing = true;
  app.myResult = null;
  app.myOutput = null;
  app.stages.clear();
  const testBox = $('[data-test]')!;
  testBox.hidden = false;
  setText('[data-test-note]', 'About 20 seconds');
  renderMine();
  renderAll();

  const regions = regionsForTest(await loadRegions());
  // Show every stage up front so the player sees what's coming.
  const put = (u: StageUpdate) => {
    app.stages.set(u.key, u);
    renderStages();
  };
  put({ key: 'server', label: 'MatchReady server', state: 'pending', done: 0, total: 19 });
  for (const r of regions) put({ key: `region:${r.id}`, label: r.name, state: 'pending', done: 0, total: 8 });
  put({ key: 'download', label: 'Download (5 s)', state: 'pending', done: 0, total: 5 });

  try {
    const out = await runLightTest({
      apiBase: API,
      regions,
      includeDownload: app.includeDownload,
      chosenRegion: app.state?.regionIds?.[0] ?? null,
      signal: ctrl.signal,
      onStage: put,
    });
    if (ctrl.signal.aborted) return;
    app.myOutput = out;
    app.myResult = out.result;
    app.testing = false;
    app.testAbort = null;
    setText('[data-test-note]', 'Done · sent to the squad');
    app.socket?.send({ type: 'result', ...out.result });
    renderMine();
    renderAll();
  } catch {
    // cancelled (new start, left the room, or room closed)
    if (app.testAbort === ctrl) {
      app.testing = false;
      app.testAbort = null;
      setText('[data-test-note]', 'Stopped');
      renderAll();
    }
  }
}

function scheduleStart(at: number | null) {
  stopTest();
  const delay = at ? Math.max(0, Math.min(10_000, at - Date.now())) : 0;
  if (delay < 50) {
    void startTest();
    return;
  }
  app.startTimer = window.setTimeout(() => {
    app.startTimer = undefined;
    void startTest();
  }, delay);
  renderPhase();
}

// ------------------------------------------------------------------ live phase
function stopLive() {
  window.clearTimeout(app.liveTimer);
  app.liveTimer = undefined;
}

function liveLoop() {
  stopLive();
  if (app.state?.phase !== 'live') return;
  app.liveTimer = window.setTimeout(async () => {
    if (document.visibilityState === 'visible' && app.socket) {
      const t0 = performance.now();
      let rtt: number | null = null;
      try {
        const ctrl = new AbortController();
        const to = setTimeout(() => ctrl.abort(), 2000);
        await fetch(`${API}/v1/ping`, { cache: 'no-store', credentials: 'omit', signal: ctrl.signal });
        clearTimeout(to);
        rtt = Math.round(performance.now() - t0);
      } catch {
        rtt = null;
      }
      app.socket?.send({ type: 'live', rttMs: rtt });
    }
    liveLoop();
  }, 5000);
}

// ------------------------------------------------------------------ socket
function identifyMe(state: SquadState, you: string | null) {
  if (you && state.members.some((m) => m.id === you)) {
    app.meId = you;
    return;
  }
  if (app.meId && state.members.some((m) => m.id === app.meId)) return;
  // The contract doesn't say which member we are, so match our nickname among browser members.
  const mine = state.members.filter((m) => m.client === 'web' && m.nickname.toLowerCase() === app.nick.toLowerCase());
  app.meId = mine.length ? mine[mine.length - 1].id : null;
}

function onMessage(m: ServerMessage) {
  switch (m.type) {
    case 'state': {
      app.state = m.state;
      identifyMe(m.state, m.you);
      // Joined while the squad is already testing: run our own test straight away.
      if (m.state.phase === 'testing' && !app.myResult && !app.testing && app.startTimer === undefined) {
        void startTest();
      }
      if (m.state.phase === 'live') {
        if (app.liveTimer === undefined) liveLoop();
      } else stopLive();
      renderAll();
      break;
    }
    case 'start':
      scheduleStart(m.at);
      break;
    case 'kicked':
      end('You were removed from the room', 'The squad leader removed you. If that was a mistake, ask them for the link again.', {
        label: 'Join again',
        run: () => location.reload(),
      });
      break;
    case 'closed':
      end('This room has closed', 'Rooms close when the leader ends them, or after 3 hours. Ask your leader for a new link.', {
        label: 'Enter another code',
        run: () => goToCodeEntry(),
      });
      break;
  }
}

function connect() {
  const code = app.code!;
  const url = `${WS_API}/v1/squad/${encodeURIComponent(code)}/ws?client=web&nick=${encodeURIComponent(app.nick)}`;
  app.socket = new SquadSocket({
    url,
    onOpen: () => {
      app.socket?.send({ type: 'hello', nickname: app.nick, client: 'web' });
      // After a reconnect, send our finished result again so the table keeps it.
      if (app.myResult) app.socket?.send({ type: 'result', ...app.myResult });
    },
    onMessage,
    onState: (s, info) => {
      app.conn = s;
      app.connInfo = info;
      renderConn();
    },
    onRefused: (code, reason) => {
      const full = code === 4409 || /full/i.test(reason);
      end(
        full ? 'The room is full' : "Couldn't join this room",
        full ? 'A squad room holds up to 6 players.' : reason ? `The squad server said: ${reason}` : 'The room may have closed. Ask your leader for a new link.',
        { label: 'Try again', run: () => location.reload() },
      );
    },
  });
  app.socket.connect();
}

// ------------------------------------------------------------------ flows
function goToCodeEntry() {
  history.replaceState(null, '', location.pathname);
  app.code = null;
  setText('[data-sq-title]', "Join your squad's check");
  showView('code');
  ($('#sq-code') as HTMLInputElement).focus();
}

async function preview(code: string) {
  const line = $('[data-room-preview]')!;
  try {
    const raw = await fetchJson<unknown>(`${API}/v1/squad/${encodeURIComponent(code)}`, { timeoutMs: 8000 });
    const s = parseState(raw);
    clear(line);
    if (!s) {
      line.append(h('span', { class: 'muted' }, 'Room found.'));
      return;
    }
    const n = s.members.length;
    const leader = s.members.find((m) => m.id === s.leaderId);
    const phase = s.phase === 'lobby' ? 'waiting to start' : s.phase === 'testing' ? 'testing now' : s.phase === 'results' ? 'results are in' : 'match in progress';
    line.append(
      status('good', 'Room open'),
      h('span', { class: 'muted' }, ` ${n} ${n === 1 ? 'player' : 'players'}${leader ? `, led by ${leader.nickname}` : ''} · ${phase}`),
    );
    if (n >= 6) {
      line.append(h('span', { class: 'form-error' }, ' This room is full (6 players).'));
    }
  } catch (e) {
    if (e instanceof HttpError && (e.status === 404 || e.status === 410)) {
      end(`Room ${formatCode(code)} wasn't found`, 'It may have closed; rooms close after 3 hours. Check the code, or ask your leader for a new link.', {
        label: 'Enter another code',
        run: () => goToCodeEntry(),
      });
      return;
    }
    clear(line);
    line.append(status('okay', "Couldn't load room details"), h('span', { class: 'muted' }, ' You can still try to join.'));
  }
}

function showJoin(code: string) {
  app.code = code;
  setText('[data-room-title]', `Room ${formatCode(code)}`);
  const nickInput = $('#sq-nick') as HTMLInputElement;
  nickInput.value = storedNick();
  const toggle = $('[data-dl-toggle]') as HTMLInputElement;
  const { metered, cellular } = meteredConnection();
  if (metered) {
    toggle.checked = false;
    setText('[data-dl-hint]', cellular ? "You seem to be on mobile data, so it's off. Uses up to 25 MB." : 'Data saver is on, so this is off. Uses up to 25 MB.');
  }
  showView('join');
  void preview(code);
  void loadRegions(); // warm up so the test can start instantly
}

function joinRoom() {
  showView('room');
  setText('[data-sq-title]', `Room ${formatCode(app.code!)}`);
  const lede = $('[data-sq-lede]');
  if (lede) lede.hidden = true;
  renderAll();
  connect();
}

function init() {
  const params = new URLSearchParams(location.search);
  const code = normalizeCode(params.get('code'));

  ($('[data-code-form]') as HTMLFormElement).addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#sq-code') as HTMLInputElement;
    const c = normalizeCode(input.value);
    const err = $('[data-code-error]')!;
    if (!c) {
      err.hidden = false;
      err.textContent = 'Room codes are letters and numbers, like K7P-29X.';
      input.setAttribute('aria-invalid', 'true');
      return;
    }
    err.hidden = true;
    input.removeAttribute('aria-invalid');
    history.replaceState(null, '', `?code=${c}`);
    showJoin(c);
  });

  ($('[data-join-form]') as HTMLFormElement).addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#sq-nick') as HTMLInputElement;
    const nick = cleanNickname(input.value);
    const err = $('[data-nick-error]')!;
    if (!nick) {
      err.hidden = false;
      err.textContent = 'Type a nickname so your squad knows which row is yours.';
      input.setAttribute('aria-invalid', 'true');
      input.focus();
      return;
    }
    err.hidden = true;
    input.removeAttribute('aria-invalid');
    app.nick = nick;
    app.includeDownload = ($('[data-dl-toggle]') as HTMLInputElement).checked;
    storeNick(nick);
    joinRoom();
  });

  $('[data-leave]')?.addEventListener('click', () => {
    stopTest();
    stopLive();
    app.socket?.stop(true);
    app.socket = null;
    end('You left the room', 'You can rejoin with the same link while the room is open (up to 3 hours).', {
      label: 'Join again',
      run: () => location.reload(),
    });
  });

  window.addEventListener('pagehide', (e) => {
    // Leaving the page for good (not just switching apps): tell the room.
    if (!e.persisted) app.socket?.stop(true);
  });

  if (code) showJoin(code);
  else showView('code');
}

init();
