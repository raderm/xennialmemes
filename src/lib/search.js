/**
 * Searching memes. The words must all appear somewhere in a meme's title,
 * description, alt text or tags (in any order, any case; hyphens in tag names
 * count as spaces). Matches in the title and tags rank first, then newest.
 *
 * This uses plain LIKE matching rather than a full-text index on purpose:
 * D1 cannot export a database that has full-text (virtual) tables, which
 * would break backups. The cost is that each search reads every published
 * meme row once, which is fine for thousands of memes. If the site grows past
 * a few tens of thousands, that is the moment to revisit this.
 */
export const SEARCH_LIMIT = 60;
const MAX_QUERY = 80;
const MAX_WORDS = 6;

const POST_COLUMNS =
  'p.id, p.slug, p.title, p.alt_text, p.description, p.tags, p.image_key, p.thumb_key, p.mime_type, p.width, p.height, p.created_at';

/** The searchable words in what someone typed: lowercase, no stray symbols, at most six. */
export function parseQuery(input) {
  const text = String(input ?? '')
    .slice(0, MAX_QUERY)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[^\p{L}\p{N}'\s-]/gu, ' ')
    .replace(/-+/g, ' ');
  const words = [...new Set(text.split(/\s+/).map((w) => w.replace(/^'+|'+$/g, '')).filter((w) => w.length >= 2 || /^\d$/.test(w)))].slice(0, MAX_WORDS);
  return { words, text: words.join(' ') };
}

const like = (word) => `%${word.replace(/[\\%_]/g, '\\$&')}%`;
const TAGS = "REPLACE(p.tags, '-', ' ')";

/** Published memes containing every word, best matches first. */
export async function searchPosts(db, words, { limit = SEARCH_LIMIT } = {}) {
  if (!words.length) return [];
  const anywhere = `(p.title LIKE ? ESCAPE '\\' OR p.description LIKE ? ESCAPE '\\' OR p.alt_text LIKE ? ESCAPE '\\' OR ${TAGS} LIKE ? ESCAPE '\\')`;
  const rank = words.map(() => `(p.title LIKE ? ESCAPE '\\') * 3 + (${TAGS} LIKE ? ESCAPE '\\') * 2`).join(' + ');
  const args = [
    ...words.flatMap((w) => [like(w), like(w)]),
    ...words.flatMap((w) => [like(w), like(w), like(w), like(w)]),
    limit
  ];
  const { results } = await db
    .prepare(
      `SELECT ${POST_COLUMNS}, (${rank}) AS score FROM xm_post p
        WHERE p.status = 'published' AND ${words.map(() => anywhere).join(' AND ')}
        ORDER BY score DESC, p.id DESC LIMIT ?`
    )
    .bind(...args)
    .all();
  return results.map(({ score, ...post }) => {
    let tags = [];
    try {
      tags = JSON.parse(post.tags);
    } catch {
      // A damaged tag list should not hide the meme.
    }
    return { ...post, tags };
  });
}

/** Topics (from the cached list of tags in use) whose name contains every word. */
export function matchingTopics(allTags, words, limit = 8) {
  if (!words.length) return [];
  return allTags.filter((t) => words.every((w) => `${t.label} ${String(t.tag).replace(/-/g, ' ')}`.toLowerCase().includes(w))).slice(0, limit);
}
