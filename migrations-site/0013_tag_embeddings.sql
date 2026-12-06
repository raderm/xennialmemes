-- One embedding vector per tag, from Workers AI (src/lib/tagEmbeddings.js), so
-- tag upkeep can find likely duplicates without showing Claude the whole list.
-- `text` is what was embedded (the tag's label) and `model` the embedding model:
-- when either changes, the vector is made again. `vector` is base64 float32.
CREATE TABLE IF NOT EXISTS xm_tag_embedding (
  tag        TEXT PRIMARY KEY,
  model      TEXT NOT NULL,
  text       TEXT NOT NULL,
  vector     TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
