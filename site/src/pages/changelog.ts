import '../layout';
import { RELEASES_URL } from '../config';
import { $, clear, h } from '../lib/dom';
import { formatBytes, formatDate } from '../lib/format';
import { renderMarkdownLite } from '../lib/markdown';
import { getReleases, versionLabel, type Release } from '../lib/releases';

function releaseEl(r: Release, latest: boolean): HTMLElement {
  const notes = h('div', { class: 'prose release-notes' });
  // renderMarkdownLite escapes all input and only emits a fixed set of tags with http(s) links.
  notes.innerHTML = r.body?.trim() ? renderMarkdownLite(r.body, { headingOffset: 2 }) : '<p class="muted">No notes for this release.</p>';
  for (const a of notes.querySelectorAll('a')) a.setAttribute('rel', 'noopener noreferrer');

  const installers = (r.assets ?? []).filter((a) => /\.(dmg|exe|msi)$/i.test(a.name));
  const title = r.name?.trim() && r.name.trim() !== r.tag_name ? r.name.trim() : null;
  return h(
    'article',
    { class: 'release', id: `v${versionLabel(r.tag_name)}` },
    h(
      'div',
      { class: 'release-meta' },
      h('h2', { class: 'num' }, versionLabel(r.tag_name)),
      h(
        'p',
        null,
        formatDate(r.published_at),
        latest ? h('span', { class: 'tag tag-latest' }, 'Latest') : null,
        r.prerelease ? h('span', { class: 'tag' }, 'Pre-release') : null,
      ),
    ),
    h(
      'div',
      null,
      title ? h('h3', { class: 'release-title' }, title) : null,
      notes,
      installers.length
        ? h(
            'ul',
            { class: 'release-assets', 'aria-label': 'Downloads' },
            installers.map((a) =>
              h('li', null, h('a', { href: a.browser_download_url }, a.name), h('span', { class: 'muted num' }, formatBytes(a.size))),
            ),
          )
        : null,
      h('p', { class: 'release-link small' }, h('a', { href: r.html_url || RELEASES_URL }, 'View on GitHub')),
    ),
  );
}

async function main() {
  const box = $('[data-releases]')!;
  try {
    const list = await getReleases();
    clear(box);
    if (!list.length) {
      box.append(h('p', { class: 'release-empty muted' }, 'No releases yet. The first one will appear here as soon as it is published.'));
      return;
    }
    const firstStable = list.findIndex((r) => !r.prerelease);
    list.forEach((r, i) => box.append(releaseEl(r, i === firstStable)));
  } catch {
    clear(box);
    box.append(
      h(
        'p',
        { class: 'release-empty' },
        h('span', { class: 'muted' }, "Couldn't load releases from GitHub right now. "),
        h('a', { href: RELEASES_URL }, 'See them on GitHub'),
        '.',
      ),
    );
  }
}

void main();
