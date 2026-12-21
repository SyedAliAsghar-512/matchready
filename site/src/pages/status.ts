import '../layout';
import { API } from '../config';
import { $, clear, fetchJson, h, status } from '../lib/dom';
import { formatDateTime, formatTime, isNum, ispName, regionName, regionSort, relativeTime } from '../lib/format';
import { safeUrl } from '../lib/markdown';

interface Incident {
  id: string;
  kind: 'cable' | 'isp' | 'game' | 'national' | 'other';
  status: 'active' | 'possible' | 'resolved';
  title: string;
  detail: string;
  isps: string[];
  regions: string[];
  startedAt: string;
  resolvedAt: string | null;
  sources: { title: string; url: string; publisher: string }[];
  addedMsEstimate: number | null;
}

interface IncidentsResponse {
  active: Incident[];
  recent: Incident[];
}

interface RegionStatus {
  regionId: string;
  status: 'ok' | 'degraded' | 'unknown';
  medianMs: number | null;
  sample: number;
}

const KIND: Record<string, string> = {
  cable: 'Cable fault',
  isp: 'ISP',
  game: 'Game side',
  national: 'Nationwide',
  other: 'Other',
};

const REFRESH_MS = 60_000;
let timer: number | undefined;
let lastOk: Date | null = null;

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function list<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

function incidentCard(inc: Incident): HTMLElement {
  const st = inc.status === 'active' ? status('bad', 'Active') : inc.status === 'possible' ? status('okay', 'Possible') : status('good', 'Resolved');
  const isps = list<string>(inc.isps).map((i) => ispName(str(i)));
  const regions = list<string>(inc.regions).map((r) => regionName(str(r)));
  const meta = h(
    'div',
    { class: 'meta-row' },
    h('span', null, 'Since ', h('b', null, formatDateTime(inc.startedAt)), ` (${relativeTime(inc.startedAt)})`),
    h('span', null, 'ISPs: ', h('b', null, isps.length ? isps.join(', ') : 'All')),
    h('span', null, 'Regions: ', h('b', null, regions.length ? regions.join(', ') : 'All')),
    isNum(inc.addedMsEstimate) && inc.addedMsEstimate > 0
      ? h('span', null, 'Extra ping: ', h('b', { class: 'num' }, `+${Math.round(inc.addedMsEstimate)} ms`), ' (estimated)')
      : null,
  );
  const sources = list<Incident['sources'][number]>(inc.sources)
    .map((s) => ({ href: safeUrl(str(s?.url)), text: str(s?.publisher) || str(s?.title) || 'Source' }))
    .filter((s) => s.href && /^https?:/.test(s.href));
  return h(
    'article',
    { class: `incident is-${inc.status}` },
    h('div', { class: 'state-line' }, st, h('span', { class: 'muted small' }, KIND[inc.kind] ?? 'Other')),
    h('h3', null, str(inc.title)),
    inc.detail ? h('p', null, str(inc.detail)) : null,
    meta,
    sources.length
      ? h(
          'ul',
          { class: 'sources', 'aria-label': 'Sources' },
          sources.map((s) => h('li', null, h('a', { href: s.href!, rel: 'noopener noreferrer' }, s.text))),
        )
      : null,
  );
}

function renderIncidents(data: IncidentsResponse) {
  const box = $('[data-incidents]')!;
  clear(box);
  const active = list<Incident>(data.active).filter((i) => i && i.status !== 'resolved');
  if (!active.length) {
    box.append(
      h(
        'div',
        { class: 'state-line' },
        status('good', 'No active incidents'),
        h('span', { class: 'muted' }, 'Nothing unusual across ISPs and regions right now.'),
      ),
    );
  } else {
    box.append(h('div', { class: 'incidents' }, active.map(incidentCard)));
  }

  const recent = list<Incident>(data.recent).filter((i) => i && i.status === 'resolved').slice(0, 8);
  const panel = $('[data-recent-panel]')!;
  const rbox = $('[data-recent]')!;
  panel.hidden = recent.length === 0;
  clear(rbox);
  if (recent.length) {
    rbox.append(
      h(
        'ul',
        { class: 'recent' },
        recent.map((i) =>
          h(
            'li',
            null,
            h('span', { class: 'when' }, formatDateTime(i.resolvedAt ?? i.startedAt)),
            h('span', null, h('span', { class: 'ui' }, str(i.title)), h('span', { class: 'muted' }, ` · ${KIND[i.kind] ?? 'Other'}`)),
          ),
        ),
      ),
    );
  }
}

function renderRegions(data: { regions: RegionStatus[] }) {
  const box = $('[data-regions]')!;
  clear(box);
  const regions = list<RegionStatus>(data.regions)
    .filter((r) => r && typeof r.regionId === 'string')
    .sort((a, b) => regionSort(a.regionId, b.regionId));
  if (!regions.length) {
    box.append(h('p', { class: 'panel-body muted' }, 'No region data yet. It appears once enough players have shared results.'));
    return;
  }
  const rows = regions.map((r) => {
    const st =
      r.status === 'ok' ? status('good', 'Normal') : r.status === 'degraded' ? status('okay', 'Slower than usual') : status('info', 'Not enough data');
    const ms = isNum(r.medianMs) ? h('span', { class: 'num' }, String(Math.round(r.medianMs)), h('span', { class: 'unit' }, ' ms')) : h('span', { class: 'muted' }, '–');
    const sample = isNum(r.sample) ? h('span', { class: 'num' }, r.sample.toLocaleString('en-GB')) : h('span', { class: 'muted' }, '–');
    return h('tr', { 'data-region': r.regionId }, h('th', { scope: 'row' }, regionName(r.regionId)), h('td', null, st), h('td', { class: 'num' }, ms), h('td', { class: 'num' }, sample));
  });
  box.append(
    h(
      'div',
      { class: 'table-scroll' },
      h(
        'table',
        { class: 'table table-flush' },
        h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Region'), h('th', { scope: 'col' }, 'Status'), h('th', { scope: 'col' }, 'Median'), h('th', { scope: 'col' }, 'Results'))),
        h('tbody', null, rows),
      ),
    ),
  );
}

function renderConn(ok: boolean, partial = false) {
  const el = $('[data-conn]')!;
  clear(el);
  if (ok) {
    el.append(status(partial ? 'okay' : 'good', partial ? 'Partly updated' : 'Live'), h('span', { class: 'muted small' }, `Updated ${formatTime(lastOk)}`));
    return;
  }
  el.append(
    status('bad', "Can't reach the status service"),
    h(
      'span',
      { class: 'muted small' },
      lastOk ? `Showing data from ${formatTime(lastOk)}. Trying again every minute.` : 'It may be down, or you may be offline. Trying again every minute.',
    ),
  );
}

function offline(sel: string, what: string) {
  const box = $(sel)!;
  if (box.dataset.loaded === '1') return; // keep the last good data on screen
  clear(box);
  box.append(
    h(
      'div',
      { class: sel === '[data-regions]' ? 'panel-body' : '' },
      h('p', { class: 'muted' }, `${what} will appear here when the status service is reachable.`),
    ),
  );
}

async function load() {
  const [inc, reg] = await Promise.allSettled([
    fetchJson<IncidentsResponse>(`${API}/v1/incidents`, { timeoutMs: 8000 }),
    fetchJson<{ regions: RegionStatus[] }>(`${API}/v1/regions/status`, { timeoutMs: 8000 }),
  ]);
  if (inc.status === 'fulfilled') {
    renderIncidents(inc.value ?? { active: [], recent: [] });
    $('[data-incidents]')!.dataset.loaded = '1';
  } else offline('[data-incidents]', 'Incidents');
  if (reg.status === 'fulfilled') {
    renderRegions(reg.value ?? { regions: [] });
    $('[data-regions]')!.dataset.loaded = '1';
  } else offline('[data-regions]', 'Region health');

  const okCount = [inc, reg].filter((r) => r.status === 'fulfilled').length;
  if (okCount) lastOk = new Date();
  renderConn(okCount > 0, okCount === 1);
}

function schedule() {
  window.clearTimeout(timer);
  timer = window.setTimeout(async () => {
    if (document.visibilityState === 'visible') await load();
    schedule();
  }, REFRESH_MS);
}

$('[data-refresh]')?.addEventListener('click', () => {
  void load().then(schedule);
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && lastOk && Date.now() - lastOk.getTime() > REFRESH_MS) {
    void load().then(schedule);
  }
});

void load().then(schedule);
