import '../layout';
import { API } from '../config';
import { $, clear, fetchJson, h, HttpError, status } from '../lib/dom';
import { formatDateTime, isNum, ispName, jitterLevel, lossLevel, pingLevel, regionName, regionSort, LEVEL_GLYPH } from '../lib/format';

interface CertResponse {
  valid: boolean;
  issuedAt: string | null;
  summary: Record<string, unknown> | null;
}

const ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const VALID_DAYS = 7;

/** Accepts a bare ID, a ?id= link, or a /cert/<id> link. */
export function extractId(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  if (ID_RE.test(v)) return v;
  try {
    const u = new URL(v, location.href);
    const q = u.searchParams.get('id');
    if (q && ID_RE.test(q)) return q;
    const last = u.pathname.split('/').filter(Boolean).pop() ?? '';
    if (ID_RE.test(last) && last !== 'cert') return last;
  } catch {
    /* not a URL */
  }
  return null;
}

const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const n = (v: unknown) => (isNum(v) ? v : null);

const VERDICT: Record<string, [Parameters<typeof status>[0], string]> = {
  ready: ['good', 'Ready to play'],
  playable: ['okay', 'Playable'],
  'not-recommended': ['bad', 'Not recommended'],
};

function metric(value: number | null, unit: string, level: 'good' | 'okay' | 'bad' | 'info') {
  if (value === null) return h('span', { class: 'muted' }, '–');
  return h(
    'span',
    { class: `num status-${level}` },
    h('span', { class: 'status-glyph', 'aria-hidden': 'true' }, `${LEVEL_GLYPH[level]} `),
    h('span', { class: 'metric-value' }, String(Math.round(value * 10) / 10)),
    h('span', { class: 'unit' }, ` ${unit}`),
  );
}

function renderValid(box: HTMLElement, id: string, data: CertResponse) {
  const sum = data.summary ?? {};
  const issued = data.issuedAt ?? s(sum.issuedAt);
  const expires = s(sum.expiresAt) ?? (issued ? new Date(new Date(issued).getTime() + VALID_DAYS * 86400_000).toISOString() : null);
  const score = n(sum.score);
  const verdict = s(sum.verdict);
  const ispRaw = s(sum.ispBrand) ?? s(sum.brand) ?? s(sum.isp) ?? (s(sum.ispId) ? ispName(s(sum.ispId)!) : null);
  const wired = typeof sum.wired === 'boolean' ? (sum.wired ? 'Cable (wired)' : 'Wi-Fi') : null;
  const rows: [string, Node | string | null][] = [
    ['Certificate', h('code', null, id)],
    ['Issued', issued ? formatDateTime(issued) : null],
    ['Valid until', expires ? formatDateTime(expires) : null],
    ['Player', s(sum.nickname) ?? s(sum.player) ?? s(sum.playerName)],
    ['Team', s(sum.teamName) ?? s(sum.team)],
    ['ISP', ispRaw],
    ['City', s(sum.city)],
    ['Connection', wired],
    ['Check', s(sum.kind) ? `${s(sum.kind)![0].toUpperCase()}${s(sum.kind)!.slice(1)} check` : null],
    ['Bufferbloat', s(sum.bufferbloatGrade)],
    ['Checked', s(sum.at) ?? s(sum.finishedAt) ? formatDateTime((s(sum.at) ?? s(sum.finishedAt))!) : null],
    ['App version', s(sum.appVersion)],
  ];

  const regions = (Array.isArray(sum.regions) ? sum.regions : [])
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object' && typeof (r as Record<string, unknown>).regionId === 'string')
    .sort((a, b) => regionSort(a.regionId as string, b.regionId as string));

  const v = verdict ? VERDICT[verdict] : null;
  box.append(
    h(
      'section',
      { class: 'panel', 'data-cert-state': 'valid' },
      h('div', { class: 'panel-head' }, status('good', 'Valid certificate'), v ? status(v[0], v[1]) : null),
      h(
        'div',
        { class: 'panel-body cert-body' },
        score !== null ? h('p', { class: 'big-score num' }, String(Math.round(score)), h('small', null, '/ 100 Match Readiness')) : null,
        h(
          'dl',
          { class: 'kv' },
          rows.filter(([, val]) => val !== null).flatMap(([k, val]) => [h('dt', null, k), h('dd', null, val!)]),
        ),
        regions.length
          ? h(
              'div',
              { class: 'table-wrap cert-regions' },
              h(
                'table',
                { class: 'table' },
                h('thead', null, h('tr', null, ['Region', 'Ping', 'Jitter', 'Loss'].map((t) => h('th', { scope: 'col' }, t)))),
                h(
                  'tbody',
                  null,
                  regions.map((r) => {
                    const ms = n(r.medianMs) ?? n(r.ms);
                    const j = n(r.jitterMs);
                    const l = n(r.lossPct);
                    return h(
                      'tr',
                      null,
                      h('th', { scope: 'row' }, regionName(r.regionId as string)),
                      h('td', null, metric(ms, 'ms', pingLevel(ms))),
                      h('td', null, metric(j, 'ms', jitterLevel(j))),
                      h('td', null, metric(l, '%', lossLevel(l))),
                    );
                  }),
                ),
              ),
            )
          : null,
        h('p', { class: 'table-note' }, 'A certificate shows one check at one moment. Connections change; for a live match, check again before it starts.'),
      ),
    ),
  );
}

function renderInvalid(box: HTMLElement, title: string, detail: string) {
  box.append(
    h(
      'section',
      { class: 'panel', 'data-cert-state': 'invalid' },
      h('div', { class: 'panel-head' }, status('bad', title)),
      h('div', { class: 'panel-body' }, h('p', null, detail)),
    ),
  );
}

async function verify(id: string) {
  const box = $('[data-cert-result]')!;
  clear(box);
  box.append(h('p', { class: 'loading' }, 'Checking certificate…'));
  try {
    const data = await fetchJson<CertResponse>(`${API}/v1/cert/${encodeURIComponent(id)}`, { timeoutMs: 10000 });
    clear(box);
    if (data && data.valid) renderValid(box, id, data);
    else renderInvalid(box, 'Not valid', 'This certificate has expired or was withdrawn. Certificates are valid for 7 days. Ask the player to run a new check and send a new link.');
  } catch (e) {
    clear(box);
    if (e instanceof HttpError && (e.status === 404 || e.status === 410)) {
      renderInvalid(box, 'Not found', "No certificate has this ID. Check that the link wasn't cut off, or ask the player to send it again.");
    } else {
      box.append(
        h(
          'section',
          { class: 'panel', 'data-cert-state': 'offline' },
          h('div', { class: 'panel-head' }, status('okay', "Couldn't check right now")),
          h(
            'div',
            { class: 'panel-body' },
            h('p', null, "The MatchReady server didn't answer. This doesn't mean the certificate is fake."),
            h('button', { class: 'btn btn-secondary btn-sm cert-retry', type: 'button', onclick: () => void verify(id) }, 'Try again'),
          ),
        ),
      );
    }
  }
}

function init() {
  const form = $('[data-cert-form]') as HTMLFormElement;
  const input = $('#cert-id') as HTMLInputElement;
  const err = $('[data-cert-error]')!;
  const fromUrl = new URLSearchParams(location.search).get('id');
  if (fromUrl) {
    input.value = fromUrl;
    const id = extractId(fromUrl);
    if (id) void verify(id);
    else {
      err.hidden = false;
      err.textContent = "That link doesn't contain a valid certificate ID.";
    }
  }
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const id = extractId(input.value);
    if (!id) {
      err.hidden = false;
      err.textContent = 'Paste the certificate ID or the full link the player sent you.';
      input.setAttribute('aria-invalid', 'true');
      return;
    }
    err.hidden = true;
    input.removeAttribute('aria-invalid');
    input.value = id;
    history.replaceState(null, '', `?id=${encodeURIComponent(id)}`);
    void verify(id);
  });
}

init();
