-- Weekly News posts: a roundup of what the owner saved to Readwise Reader.
-- Written by POST /api/site/admin/news (see src/lib/news.js and content/news/).
-- summary and items are JSON arrays, already checked by normalizeNews().
CREATE TABLE IF NOT EXISTS xm_news (
  slug         TEXT PRIMARY KEY,          -- YYYY-MM-DD: the Friday the week ends on
  title        TEXT NOT NULL,
  description  TEXT NOT NULL,             -- meta description, 160 characters or fewer
  summary      TEXT NOT NULL,             -- JSON: the executive summary's paragraphs
  items        TEXT NOT NULL,             -- JSON: [{ title, url, source, author, published, summary }]
  item_count   INTEGER NOT NULL DEFAULT 0,
  week_start   TEXT NOT NULL,             -- ISO datetime, inclusive
  week_end     TEXT NOT NULL,             -- ISO datetime, exclusive
  published_at TEXT NOT NULL,
  updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS xm_news_published ON xm_news (published_at DESC);
