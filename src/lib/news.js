/**
 * Weekly News posts: a roundup of the articles and threads the owner saved to
 * Readwise Reader that week, each with a link and a short summary, under an
 * executive summary of the week.
 *
 * A scheduled Claude task writes one JSON file per week to content/news/
 * (see content/news/WEEKLY.md); a GitHub Action posts it to
 * POST /api/site/admin/news, which runs it through normalizeNews() and stores
 * it in xm_news. Everything here is plain text: render.js escapes it all, so a
 * post can never carry markup.
 */
import { safeHref } from './pages.js';

export const LIMITS = {
  title: 120,
  description: 160,
  paragraphs: 6,
  summaryWords: 300,
  items: 100,
  itemTitle: 300,
  itemSource: 100,
  itemAuthor: 150,
  itemSummary: 500
};

const SLUG = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A short, stable id for an article's image URL (two 32-bit FNV-1a hashes):
 * names the thumbnail in R2 and in its address, so a new image gets a new
 * address and old ones can be cached forever.
 */
export function thumbId(url) {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < url.length; i++) {
    const c = url.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x811c9dc5) >>> 0;
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export const isNewsSlug = (slug) => SLUG.test(String(slug || '')) && !Number.isNaN(Date.parse(`${slug}T00:00:00Z`));

/** Collapse whitespace and control characters; '' for anything that isn't text. */
function clean(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isoDateTime(value) {
  const text = clean(value);
  const ms = Date.parse(text);
  return text && !Number.isNaN(ms) ? new Date(ms).toISOString() : '';
}

const words = (text) => (text.match(/\S+/g) || []).length;

/**
 * Check and tidy a post before it is stored.
 * @returns {{ news: object } | { error: string }}
 */
export function normalizeNews(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'Send a JSON object.' };
  const slug = clean(input.slug);
  if (!isNewsSlug(slug)) return { error: 'slug must be a date: YYYY-MM-DD.' };

  const title = clean(input.title);
  if (!title) return { error: 'title is required.' };
  if (title.length > LIMITS.title) return { error: `title is longer than ${LIMITS.title} characters.` };

  const description = clean(input.description);
  if (!description) return { error: 'description is required.' };
  if (description.length > LIMITS.description) return { error: `description is longer than ${LIMITS.description} characters.` };

  const paragraphs = (Array.isArray(input.summary) ? input.summary : [input.summary]).map(clean).filter(Boolean);
  if (!paragraphs.length) return { error: 'summary needs at least one paragraph.' };
  if (paragraphs.length > LIMITS.paragraphs) return { error: `summary has more than ${LIMITS.paragraphs} paragraphs.` };
  const summaryWords = paragraphs.reduce((n, p) => n + words(p), 0);
  if (summaryWords > LIMITS.summaryWords) return { error: `summary is ${summaryWords} words; the limit is ${LIMITS.summaryWords}.` };

  if (!Array.isArray(input.items) || !input.items.length) return { error: 'items needs at least one article.' };
  if (input.items.length > LIMITS.items) return { error: `more than ${LIMITS.items} items.` };
  const items = [];
  const seen = new Set();
  for (const [i, raw] of input.items.entries()) {
    const at = `items[${i}]`;
    if (!raw || typeof raw !== 'object') return { error: `${at} is not an object.` };
    const url = safeHref(raw.url);
    if (!/^https?:\/\//i.test(url)) return { error: `${at}.url must be an http(s) link.` };
    if (seen.has(url)) continue; // the same link saved twice shows once
    seen.add(url);
    const item = {
      title: clean(raw.title),
      url,
      source: clean(raw.source),
      author: clean(raw.author),
      published: clean(raw.published),
      summary: clean(raw.summary)
    };
    // Optional lead image (Reader's image_url). Shown as a thumbnail the site copies and resizes.
    const image = raw.image ? safeHref(raw.image) : '';
    if (raw.image && !/^https:\/\//i.test(image)) return { error: `${at}.image must be an https link.` };
    if (image.length > 2000) return { error: `${at}.image is too long.` };
    if (image) Object.assign(item, { image, thumb: thumbId(image) });
    if (!item.title) return { error: `${at}.title is required.` };
    if (item.title.length > LIMITS.itemTitle) return { error: `${at}.title is too long.` };
    if (item.source.length > LIMITS.itemSource) return { error: `${at}.source is too long.` };
    if (item.author.length > LIMITS.itemAuthor) item.author = item.author.slice(0, LIMITS.itemAuthor);
    if (item.published && !DATE.test(item.published)) return { error: `${at}.published must be YYYY-MM-DD.` };
    if (!item.summary) return { error: `${at}.summary is required.` };
    if (item.summary.length > LIMITS.itemSummary) return { error: `${at}.summary is longer than ${LIMITS.itemSummary} characters.` };
    items.push(item);
  }

  const weekEnd = isoDateTime(input.week_end);
  const weekStart = isoDateTime(input.week_start);
  if (!weekStart || !weekEnd) return { error: 'week_start and week_end must be ISO dates and times.' };
  if (weekStart >= weekEnd) return { error: 'week_start must be before week_end.' };
  const publishedAt = isoDateTime(input.published_at) || weekEnd;

  return {
    news: { slug, title, description, summary: paragraphs, items, week_start: weekStart, week_end: weekEnd, published_at: publishedAt }
  };
}

function fromRow(row) {
  if (!row) return null;
  return { ...row, summary: JSON.parse(row.summary), items: JSON.parse(row.items) };
}

export async function saveNews(db, news) {
  await db
    .prepare(
      `INSERT INTO xm_news (slug, title, description, summary, items, item_count, week_start, week_end, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(slug) DO UPDATE SET title = excluded.title, description = excluded.description,
         summary = excluded.summary, items = excluded.items, item_count = excluded.item_count,
         week_start = excluded.week_start, week_end = excluded.week_end, published_at = excluded.published_at,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
    )
    .bind(
      news.slug,
      news.title,
      news.description,
      JSON.stringify(news.summary),
      JSON.stringify(news.items),
      news.items.length,
      news.week_start,
      news.week_end,
      news.published_at
    )
    .run();
}

export async function deleteNews(db, slug) {
  const res = await db.prepare('DELETE FROM xm_news WHERE slug = ?').bind(slug).run();
  return res.meta.changes > 0;
}

/** One post, plus the slugs of the posts either side of it (for "older" / "newer" links). */
export async function getNews(db, slug) {
  try {
    const row = await db.prepare('SELECT * FROM xm_news WHERE slug = ?').bind(slug).first();
    if (!row) return null;
    const [older, newer] = await Promise.all([
      db.prepare('SELECT slug, title FROM xm_news WHERE published_at < ? ORDER BY published_at DESC LIMIT 1').bind(row.published_at).first(),
      db.prepare('SELECT slug, title FROM xm_news WHERE published_at > ? ORDER BY published_at ASC LIMIT 1').bind(row.published_at).first()
    ]);
    return { post: fromRow(row), older, newer };
  } catch {
    return null; // Not migrated yet.
  }
}

/** How many thumbnails a week shows on the /news listing. */
export const LISTING_THUMBS = 5;

/** The listing: newest first, each with a sample of its thumbnails (not the full items). */
export async function listNews(db, { limit = 200 } = {}) {
  try {
    const { results } = await db
      .prepare('SELECT slug, title, description, item_count, week_start, week_end, published_at, updated_at, items FROM xm_news ORDER BY published_at DESC LIMIT ?')
      .bind(limit)
      .all();
    return results.map(({ items, ...row }) => ({
      ...row,
      thumbs: JSON.parse(items || '[]')
        .map((item, index) => ({ ...item, index }))
        .filter((i) => i.thumb)
        .slice(0, LISTING_THUMBS)
        .map((i) => ({ thumb: i.thumb, title: i.title, source: i.source, index: i.index }))
    }));
  } catch {
    return [];
  }
}

/** Full posts for the RSS feed. */
export async function recentNews(db, { limit = 20 } = {}) {
  try {
    const { results } = await db.prepare('SELECT * FROM xm_news ORDER BY published_at DESC LIMIT ?').bind(limit).all();
    return results.map(fromRow);
  } catch {
    return [];
  }
}
