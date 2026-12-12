-- The AI instructions: the site voice and the system prompts (src/lib/prompts.js).
-- Kept here rather than in the repo; upload them with `npm run prompts:push`.
CREATE TABLE IF NOT EXISTS xm_prompt (
  key TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
