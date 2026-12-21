// Markdown-lite: a small, safe subset for release notes and FAQ answers.
// Everything is escaped first; only a fixed set of tags is produced and links must be http(s).
// Pure string code (no DOM) so the build-time HTML plugin can use it too.

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function safeUrl(raw: string): string | null {
  // Relative site links ("../install/", "/matchready/", "#top"): no scheme possible, so safe.
  if (/^(\/(?!\/)|\.\.?\/|#)[A-Za-z0-9\-._~/#?=&%]*$/.test(raw)) return raw;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

function link(href: string, text: string): string {
  return `<a href="${escapeHtml(href)}" rel="noopener noreferrer">${text}</a>`;
}

const INLINE =
  /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\[[^\]\n]+\]\([^)\s]+\))|(https?:\/\/[^\s<>()[\]]*[^\s<>()[\].,;:!?'"])|(\*[^*\s][^*\n]*\*)/g;

export function renderInline(src: string): string {
  let out = '';
  let last = 0;
  for (const m of src.matchAll(INLINE)) {
    const at = m.index ?? 0;
    const t = m[0];
    out += escapeHtml(src.slice(last, at));
    if (m[1]) {
      out += `<code>${escapeHtml(t.slice(1, -1))}</code>`;
    } else if (m[2]) {
      out += `<strong>${renderInline(t.slice(2, -2))}</strong>`;
    } else if (m[3]) {
      const parts = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(t);
      const href = parts ? safeUrl(parts[2]) : null;
      const text = escapeHtml(parts ? parts[1] : t);
      out += href ? link(href, text) : text;
    } else if (m[4]) {
      const href = safeUrl(t);
      out += href ? link(href, escapeHtml(t)) : escapeHtml(t);
    } else if (m[5]) {
      out += `<em>${escapeHtml(t.slice(1, -1))}</em>`;
    }
    last = at + t.length;
  }
  return out + escapeHtml(src.slice(last));
}

export interface MarkdownOptions {
  /** Added to heading levels: with 2, "# Title" becomes <h3>. */
  headingOffset?: number;
}

export function renderMarkdownLite(md: string, opts: MarkdownOptions = {}): string {
  const offset = opts.headingOffset ?? 2;
  const lines = md
    .replace(/\r\n?/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n');

  const out: string[] = [];
  let para: string[] = [];
  let list: { kind: 'ul' | 'ol'; items: string[] } | null = null;
  let code: string[] | null = null;

  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map(renderInline).join('<br>')}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list) out.push(`<${list.kind}>${list.items.map((i) => `<li>${renderInline(i)}</li>`).join('')}</${list.kind}>`);
    list = null;
  };

  for (const raw of lines) {
    if (code) {
      if (/^\s*```/.test(raw)) {
        out.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
        code = null;
      } else {
        code.push(raw);
      }
      continue;
    }
    const line = raw.replace(/^>\s?/, '');
    if (/^\s*```/.test(line)) {
      flushPara();
      flushList();
      code = [];
      continue;
    }
    if (!line.trim()) {
      flushPara();
      flushList();
      continue;
    }
    const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      flushPara();
      flushList();
      const level = Math.min(6, h[1].length + offset);
      out.push(`<h${level}>${renderInline(h[2])}</h${level}>`);
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flushPara();
      flushList();
      out.push('<hr>');
      continue;
    }
    const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ol = ul ? null : /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (ul || ol) {
      flushPara();
      const kind = ul ? 'ul' : 'ol';
      if (list && list.kind !== kind) flushList();
      if (!list) list = { kind, items: [] };
      list.items.push((ul ?? ol)![1]);
      continue;
    }
    if (list && /^\s{2,}\S/.test(line)) {
      // continuation of the previous list item
      list.items[list.items.length - 1] += ' ' + line.trim();
      continue;
    }
    flushList();
    para.push(line.trim());
  }
  if (code) out.push(`<pre><code>${escapeHtml((code as string[]).join('\n'))}</code></pre>`);
  flushPara();
  flushList();
  return out.join('\n');
}
