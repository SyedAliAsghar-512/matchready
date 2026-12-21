// Rendering for the Squad Check page. All text goes through textContent (h()).
import { fromTrusted, h, status } from '../lib/dom';
import { icon } from '../lib/icons';
import { LEVEL_GLYPH, pingLevel, regionName, regionSort, REGION_SHORT, type Level } from '../lib/format';
import type { StageUpdate } from './lighttest';
import type { Member, MemberResult, SquadState, Verdict } from './protocol';

export const VERDICT_TEXT: Record<Verdict, [Level, string]> = {
  ready: ['good', 'Ready to play'],
  playable: ['okay', 'Playable'],
  'not-recommended': ['bad', 'Not recommended'],
};

function msCell(ms: number | null, label: string): HTMLTableCellElement {
  if (ms === null) {
    return h('td', { class: 'c-region num', 'data-label': label }, h('span', { class: 'muted' }, '–'));
  }
  const lvl = pingLevel(ms);
  return h(
    'td',
    { class: `c-region num lvl-${lvl}`, 'data-label': label },
    h('span', { class: 'status-glyph', 'aria-hidden': 'true' }, LEVEL_GLYPH[lvl]),
    h('span', { class: 'ms' }, String(Math.round(ms))),
    h('span', { class: 'unit' }, ' ms'),
  );
}

export interface TableContext {
  state: SquadState;
  meId: string | null;
  myResult: MemberResult | null;
  myTesting: boolean;
}

export function regionColumns(ctx: TableContext): string[] {
  const ids = new Set<string>();
  for (const m of ctx.state.members) for (const r of m.result?.regions ?? []) ids.add(r.regionId);
  for (const r of ctx.myResult?.regions ?? []) ids.add(r.regionId);
  return [...ids].sort(regionSort);
}

function scoreCell(m: Member, result: MemberResult | null, testing: boolean): HTMLTableCellElement {
  if (result) {
    const [lvl] = VERDICT_TEXT[result.verdict];
    return h(
      'td',
      { class: `c-score num lvl-${lvl}`, 'data-label': 'Score' },
      h('span', { class: 'score' }, String(Math.round(result.score))),
      result.light ? h('span', { class: 'est' }, 'est.') : null,
    );
  }
  return h('td', { class: 'c-score', 'data-label': 'Score' }, h('span', { class: 'muted' }, testing ? 'Testing…' : m.connected ? '–' : ''));
}

function verdictCell(result: MemberResult | null, testing: boolean, phase: SquadState['phase']): HTMLTableCellElement {
  if (result) {
    const [lvl, word] = VERDICT_TEXT[result.verdict];
    return h('td', { class: 'c-verdict' }, status(lvl, word));
  }
  if (testing) return h('td', { class: 'c-verdict' }, h('span', { class: 'status status-info' }, h('span', { class: 'pulse', 'aria-hidden': 'true' }), 'Testing'));
  return h('td', { class: 'c-verdict' }, h('span', { class: 'muted small' }, phase === 'lobby' ? 'Waiting' : 'No result yet'));
}

export function renderTable(ctx: TableContext): HTMLElement {
  const { state, meId } = ctx;
  const cols = regionColumns(ctx);
  const live = state.phase === 'live';
  const members = [...state.members].sort((a, b) => {
    if (a.id === meId) return -1;
    if (b.id === meId) return 1;
    if (a.id === state.leaderId) return -1;
    if (b.id === state.leaderId) return 1;
    return 0;
  });

  const head = h(
    'tr',
    null,
    h('th', { scope: 'col' }, 'Player'),
    h('th', { scope: 'col' }, 'Test'),
    h('th', { scope: 'col', class: 'c-score' }, 'Score'),
    cols.map((c) => h('th', { scope: 'col', class: 'c-region', title: regionName(c) }, REGION_SHORT[c] ?? c.toUpperCase())),
    live ? h('th', { scope: 'col' }, 'Live') : null,
    h('th', { scope: 'col' }, 'Verdict'),
  );

  const rows = members.map((m) => {
    const isMe = m.id === meId;
    const result = m.result ?? (isMe ? ctx.myResult : null);
    // Our own row follows the local test; other rows follow the room's phase.
    const testing = !result && (isMe ? ctx.myTesting : state.phase === 'testing' && m.connected);
    const device = m.client === 'app' ? 'PC (full test)' : 'Phone (light test)';
    return h(
      'tr',
      { class: `${isMe ? 'is-me' : ''}${m.connected ? '' : ' is-offline'}`, 'data-member': m.id },
      h(
        'th',
        { scope: 'row', class: 'c-player' },
        h('span', { class: 'nick' }, m.nickname),
        isMe ? h('span', { class: 'tag tag-me' }, 'You') : null,
        m.id === state.leaderId ? h('span', { class: 'tag' }, 'Leader') : null,
        m.connected ? null : h('span', { class: 'offline' }, 'offline'),
      ),
      h('td', { class: 'c-device', 'data-label': 'Test' }, device),
      scoreCell(m, result, testing),
      cols.map((c) => msCell(result?.regions.find((r) => r.regionId === c)?.ms ?? null, REGION_SHORT[c] ?? c)),
      live ? msCell(m.liveMs, 'Live') : null,
      verdictCell(result, testing, state.phase),
    );
  });

  return h(
    'div',
    { class: 'table-wrap squad-table-wrap' },
    h('table', { class: 'table squad-table', 'data-squad-table': '' }, h('caption', { class: 'visually-hidden' }, 'Squad results'), h('thead', null, head), h('tbody', null, rows)),
  );
}

export function renderBest(state: SquadState): HTMLElement | null {
  if (!state.bestRegion) return null;
  const lvl = pingLevel(state.bestRegion.worstMs);
  return h(
    'div',
    { class: 'sq-best' },
    h('p', { class: 'label' }, 'Best region for this squad'),
    h(
      'p',
      { class: 'sq-best-line' },
      h('span', { class: 'sq-best-name' }, regionName(state.bestRegion.regionId)),
      h(
        'span',
        { class: `num lvl-${lvl}` },
        h('span', { class: 'status-glyph', 'aria-hidden': 'true' }, `${LEVEL_GLYPH[lvl]} `),
        `worst player ${Math.round(state.bestRegion.worstMs)}`,
        h('span', { class: 'unit' }, ' ms'),
      ),
    ),
    h('p', { class: 'muted small' }, "Picked by the slowest player's ping, so the whole squad plays on the region that's fair for everyone."),
  );
}

const MARK: Record<StageUpdate['state'], string> = { pending: '○', running: '', done: '', failed: '✕', skipped: '–' };

export function stageRow(u: StageUpdate): HTMLLIElement {
  const mark =
    u.state === 'done'
      ? h('span', { class: 'stage-mark is-done' }, fromTrusted(icon('check', 16, 'icon check-draw')))
      : u.state === 'running'
        ? h('span', { class: 'stage-mark is-running' }, h('span', { class: 'pulse', 'aria-hidden': 'true' }))
        : h('span', { class: `stage-mark is-${u.state}`, 'aria-hidden': 'true' }, MARK[u.state]);
  const value =
    u.value ?? (u.state === 'running' ? `${u.done}/${u.total}` : u.state === 'pending' ? '' : '');
  return h(
    'li',
    { class: `stage is-${u.state}`, 'data-stage': u.key },
    mark,
    h('span', { class: 'stage-label' }, u.label),
    h('span', { class: 'stage-val num' }, value),
  );
}

export function renderFixes(result: MemberResult): HTMLElement {
  const items = result.issues.length
    ? result.issues.map((i) => h('li', null, h('strong', null, i.title), h('span', null, i.fix)))
    : [h('li', null, h('strong', null, 'Nothing stands out'), h('span', null, 'Your phone reached every region without timeouts or big swings.'))];
  return h(
    'div',
    { class: 'sq-fixes' },
    h('p', { class: 'label' }, 'Your fixes'),
    h('ul', { class: 'fix-list' }, items),
    h(
      'p',
      { class: 'callout' },
      fromTrusted(icon('cable', 18)),
      h(
        'span',
        null,
        h('strong', null, 'Best setup: phone on a cable'),
        'A USB-C Ethernet adapter into the router, or into a PC with sharing turned on, takes Wi-Fi and its spikes out of the path.',
      ),
    ),
  );
}
