/**
 * Tag embeddings: a Workers AI vector for each tag's label, kept in
 * xm_tag_embedding, so tag jobs can find a tag's closest relatives cheaply
 * and show Claude only those instead of the whole vocabulary.
 *
 *   tagVectors(env, vocab)          embeds new or relabelled tags, returns Map(tag -> vector) or null
 *   nearest(vectors, tag, opts)     the closest other tags, best first
 *   reviewShortlist(vocab, vectors, fresh)  the tags the daily review needs to see
 *
 * Everything here is optional: with no AI binding, or on any failure, callers
 * get null and carry on with the full list, as before.
 */
import { DEFAULT_EMBED_MODEL, dot, embedTexts, textToVector, vectorToText } from './workersAi.js';
import { usageRecorder } from './usage.js';

/** New vectors made per run at most, so a first run on a big vocabulary stays inside one cron invocation. */
export const MAX_EMBED_PER_RUN = 1000;
/** Neighbours listed for each new tag in the daily review. */
export const REVIEW_NEIGHBOURS = 8;
/** Below this similarity a "neighbour" is just the nearest stranger: left out. */
export const MIN_SIMILARITY = 0.5;
/** When the shortlist would be most of the vocabulary anyway, the review sends everything. */
export const SHORTLIST_MAX_SHARE = 0.6;

const embedModel = (env) => env.TAG_EMBED_MODEL || DEFAULT_EMBED_MODEL;
const textFor = (t) => String(t.label || t.tag.replace(/-/g, ' ')).trim();

/**
 * Vectors for every tag in `vocab`, making the missing or outdated ones.
 * Returns null when embeddings aren't available or some tag still has no vector,
 * because a partial set would hide duplicates.
 */
export async function tagVectors(env, vocab, { embed = embedTexts, log = console } = {}) {
  const db = env.DB;
  if (!env.AI || !vocab.length) return null;
  const model = embedModel(env);
  try {
    const { results } = await db.prepare('SELECT tag, model, text, vector FROM xm_tag_embedding').all();
    const stored = new Map(results.map((r) => [r.tag, r]));
    const vectors = new Map();
    const todo = [];
    for (const t of vocab) {
      const row = stored.get(t.tag);
      if (row && row.model === model && row.text === textFor(t)) vectors.set(t.tag, textToVector(row.vector));
      else todo.push(t);
    }
    const batch = todo.slice(0, MAX_EMBED_PER_RUN);
    if (batch.length) {
      const made = await embed(env.AI, batch.map(textFor), { model, onUsage: usageRecorder(db, 'tag-embeddings') });
      const writes = batch.map((t, i) => {
        vectors.set(t.tag, made[i]);
        return db
          .prepare(
            `INSERT INTO xm_tag_embedding (tag, model, text, vector) VALUES (?, ?, ?, ?)
             ON CONFLICT (tag) DO UPDATE SET model = excluded.model, text = excluded.text, vector = excluded.vector,
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
          )
          .bind(t.tag, model, textFor(t), vectorToText(made[i]));
      });
      for (let i = 0; i < writes.length; i += 100) await db.batch(writes.slice(i, i + 100));
    }
    // Vectors of tags that no longer exist (merged, pruned) are dropped.
    await db.prepare('DELETE FROM xm_tag_embedding WHERE tag NOT IN (SELECT tag FROM xm_tag)').run();
    if (todo.length > batch.length) {
      log.info?.(`tag embeddings: ${todo.length - batch.length} tags still to embed, using the full list this time`);
      return null;
    }
    return vectors;
  } catch (err) {
    log.warn?.(`tag embeddings unavailable, using the full tag list: ${err?.message || err}`);
    return null;
  }
}

/** The `k` tags closest to `tag` (excluding it), best first, as [{ tag, score }]. */
export function nearest(vectors, tag, { k = REVIEW_NEIGHBOURS, min = MIN_SIMILARITY, among } = {}) {
  const v = vectors.get(tag);
  if (!v) return [];
  const out = [];
  for (const [other, w] of vectors) {
    if (other === tag || (among && !among.has(other))) continue;
    const score = dot(v, w);
    if (score >= min) out.push({ tag: other, score });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, k);
}

/**
 * The tags the daily review should see: every new tag plus its closest
 * existing tags. Returns null when the shortlist wouldn't save much, so the
 * caller sends the full list.
 */
export function reviewShortlist(vocab, vectors, fresh, opts = {}) {
  if (!vectors) return null;
  const keep = new Set(fresh.map((t) => t.tag));
  for (const t of fresh) for (const n of nearest(vectors, t.tag, opts)) keep.add(n.tag);
  if (keep.size > vocab.length * SHORTLIST_MAX_SHARE) return null;
  return vocab.filter((t) => keep.has(t.tag));
}
