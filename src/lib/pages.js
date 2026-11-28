/**
 * Pages an admin writes in the browser. The editor hands over HTML; this
 * module cleans it to a short allowlist before it is stored, so what is saved
 * (and later served to every visitor) can never carry a script, an event
 * handler or a surprise link.
 */
import { escapeHtml } from './util.js';

export const MAX_RAW = 60000;
export const MAX_CLEAN = 20000;

const ALLOWED = new Set(['p', 'br', 'strong', 'em', 'u', 'h2', 'h3', 'ul', 'ol', 'li', 'blockquote', 'a', 'hr']);
const VOID = new Set(['br', 'hr']);
// What browsers' editors produce, mapped onto the allowlist.
const RENAME = { b: 'strong', i: 'em', div: 'p', h1: 'h2', h4: 'h3', h5: 'h3', h6: 'h3' };
const DROP_WITH_CONTENT = /<(script|style|iframe|object|embed|template|svg|math|noscript|head|title)\b[\s\S]*?<\/\1\s*>/gi;
const TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&#x27;': "'", '&nbsp;': ' ', '&apos;': "'" };
const decode = (text) => text.replace(/&(?:amp|lt|gt|quot|#39|#x27|nbsp|apos);/gi, (m) => ENTITIES[m.toLowerCase()]);

/** A link target we are willing to publish: http(s) or a path on this site. */
export function safeHref(value) {
  const url = decode(String(value || '')).replace(/[\u0000- \u007f-\u009f]+/g, '');
  if (/^https?:\/\/[^/?#]+/i.test(url) || /^\/(?!\/)/.test(url)) return url.slice(0, 500);
  return '';
}

function hrefOf(attrs) {
  const m = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(attrs);
  return m ? safeHref(m[1] ?? m[2] ?? m[3]) : '';
}

export function sanitizeHtml(input) {
  let src = String(input ?? '')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(DROP_WITH_CONTENT, '')
    .replace(/<(script|style|iframe|object|embed|template|svg|math|noscript|head|title)\b[\s\S]*$/i, '');
  let out = '';
  const open = [];
  let last = 0;
  const text = (chunk) => {
    out += escapeHtml(decode(chunk));
  };
  for (const m of src.matchAll(TAG)) {
    text(src.slice(last, m.index));
    last = m.index + m[0].length;
    const closing = m[1] === '/';
    const raw = m[2].toLowerCase();
    const name = RENAME[raw] || raw;
    if (!ALLOWED.has(name)) continue;
    if (closing) {
      const at = open.lastIndexOf(name);
      if (at === -1) continue;
      while (open.length > at) out += `</${open.pop()}>`;
    } else if (VOID.has(name)) {
      out += `<${name}>`;
    } else if (name === 'a') {
      const href = hrefOf(m[3]);
      if (!href || open.includes('a')) continue;
      open.push('a');
      out += `<a href="${escapeHtml(href)}" rel="noopener">`;
    } else {
      // Paragraphs and headings do not nest; close the previous one first.
      if (['p', 'h2', 'h3', 'blockquote'].includes(name)) {
        for (const block of ['p', 'h2', 'h3']) {
          if (open.at(-1) === block) out += `</${open.pop()}>`;
        }
      }
      open.push(name);
      out += `<${name}>`;
    }
  }
  text(src.slice(last).replace(/<[^>]*$/, ''));
  while (open.length) out += `</${open.pop()}>`;
  let clean = out
    .replace(/<(p|h2|h3|li|blockquote|strong|em|u)>(?:<br>|\s)*<\/\1>/g, '')
    .replace(/^(?:\s|<br>)+|(?:\s|<br>)+$/g, '')
    .trim();
  // Editors leave the first line bare (no <p>) until Enter is pressed; give it one.
  const block = clean.search(/<(?:p|h2|h3|ul|ol|blockquote|hr)\b/);
  const lead = block === -1 ? clean : clean.slice(0, block);
  if (lead.trim() && !/<\/?(?:strong|em|u|a)\b/.test(lead.replace(/<(strong|em|u)>([^<]*)<\/\1>/g, '$2').replace(/<a [^>]*>[^<]*<\/a>/g, ''))) {
    clean = `<p>${lead.trim()}</p>${block === -1 ? '' : clean.slice(block)}`;
  }
  return clean;
}

/** Plain text of cleaned HTML, for descriptions. */
export const textOf = (html) =>
  decode(String(html).replace(/<\/(p|h2|h3|li|blockquote)>/g, ' ').replace(/<[^>]+>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();

export async function getPage(db, slug) {
  try {
    return (await db.prepare('SELECT html, updated_at FROM xm_page WHERE slug = ?').bind(slug).first()) || null;
  } catch {
    return null; // Not migrated yet: the page just reads as empty.
  }
}

export async function savePage(db, slug, html) {
  await db
    .prepare(
      `INSERT INTO xm_page (slug, html) VALUES (?, ?)
       ON CONFLICT(slug) DO UPDATE SET html = excluded.html, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
    )
    .bind(slug, html)
    .run();
}
