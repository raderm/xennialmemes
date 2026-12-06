/**
 * Rewrite existing memes' titles and descriptions in the site voice
 * (src/voice.js). Nothing on the site changes until an admin approves a
 * proposal at /admin/rewrites.
 *
 * Each proposal is one Claude call with the meme's thumbnail plus its current
 * text and tags. Proposals live in xm_rewrite (migrations-site/0005); memes
 * edited by hand with the Edit button are marked `manual` and skipped, until
 * the admin asks to re-review them (generateRewrites with `manual`). That only
 * proposes: their text changes only if the proposal is applied.
 */
import { bytesToBase64 } from '../lib/util.js';
import { clearTagCaches, getPostById, updatePostText } from '../lib/db.js';
import { tagDetails } from '../lib/tags.js';
import { VOICE, freshnessNote, wornOutIn } from '../voice.js';
import { callTool, DEFAULT_MODEL, modelFor } from './claude.js';
import { usageRecorder } from '../lib/usage.js';
import { resize } from './index.js';

export const REWRITE_BATCH_MAX = 10;
const TITLE_MAX = 90;
const DESCRIPTION_MAX = 200;

const TOOL = {
  name: 'rewrite_meme_text',
  description: 'JSON with the new title and description for this meme.',
  input_schema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'New headline, 3-10 words, in the site voice. No quotes, no hashtags.' },
      description: {
        type: 'string',
        description: '1-2 sentences in the site voice, under 160 characters. Must name the specific reference the meme plays on.'
      }
    },
    required: ['title', 'description']
  }
};

const SYSTEM = `You rewrite the title and description of memes on xennialmemes.com so they sound like the site's voice. You get the meme image, its current title and description, its alt text (a literal description and transcription of the image) and its topic tags.

Keep what the current text gets right: the reference, the facts, the point of the joke. Change how it sounds. Stay accurate to the image: never invent details, and never name a person the image doesn't name. Don't repeat the meme's own caption back as the title; add an angle of your own.

The site voice:
${VOICE}`;

function clip(text, max) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (value.length <= max) return value;
  const cut = value.slice(0, max - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), max - 20))}…`;
}

/** One Claude call: the new title and description for one post. */
export async function rewriteText({ bytes, mimeType, post, tags = [], fresh = '', apiKey, model = DEFAULT_MODEL, fetchImpl = fetch, onUsage }) {
  const content = [];
  if (bytes) content.push({ type: 'image', source: { type: 'base64', media_type: mimeType, data: bytesToBase64(bytes) } });
  content.push({
    type: 'text',
    text: [
      `Current title: ${post.title}`,
      `Current description: ${post.description || '(none)'}`,
      `Alt text: ${post.alt_text}`,
      `Tags: ${tags.map((t) => t.label || t.tag).join(', ') || '(none)'}`,
      ...(wornOutIn(`${post.title} ${post.description}`).length
        ? [`The current text leans on ${wornOutIn(`${post.title} ${post.description}`).join('; ')}, which the site has overused. Find a different angle.`]
        : [])
    ].join('\n')
  });
  if (fresh) content.push({ type: 'text', text: fresh });
  const out = await callTool({ apiKey, model, system: SYSTEM, content, tool: TOOL, maxTokens: 1000, fetchImpl, cache: true, onUsage });
  const title = clip(out?.title, TITLE_MAX);
  if (!title) throw new Error('Claude returned an empty title');
  return { title, description: clip(out?.description, DESCRIPTION_MAX) };
}

const MIME_BY_EXT = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' };

/** Claude only needs a look at the picture: big originals (and GIFs, which have no thumbnail) are shrunk first. */
const REWRITE_IMAGE_WIDTH = 800;
const REWRITE_RESIZE_ABOVE = 1_000_000;
const REWRITE_MAX_BYTES = 3_500_000;

export async function imageFor(env, post) {
  const key = post.thumb_key || post.image_key;
  if (!env.MEDIA || !key) return null;
  const object = await env.MEDIA.get(key);
  if (!object) return null;
  let mimeType = object.httpMetadata?.contentType || MIME_BY_EXT[key.split('.').pop().toLowerCase()] || 'image/jpeg';
  let bytes = new Uint8Array(await object.arrayBuffer());
  if (env.IMAGES && (bytes.length > REWRITE_RESIZE_ABOVE || mimeType === 'image/gif')) {
    try {
      bytes = await resize(env.IMAGES, bytes, REWRITE_IMAGE_WIDTH, 'image/jpeg');
      mimeType = 'image/jpeg';
    } catch {
      // Fall through: the size check below decides.
    }
  }
  // Too big to send: rewrite from the text and alt text alone.
  if (bytes.length > REWRITE_MAX_BYTES) return null;
  return { bytes, mimeType };
}

/**
 * Published memes whose title or description uses a worn-out motif (src/voice.js WORN_OUT) and are not
 * hand-edited or already waiting for review. Reads every published meme's text, which is fine for an
 * admin button.
 */
async function repetitive(db) {
  const { results } = await db
    .prepare(
      `SELECT p.id, p.title, p.description, p.alt_text, p.tags, p.image_key, p.thumb_key FROM xm_post p
         LEFT JOIN xm_rewrite r ON r.post_id = p.id
        WHERE p.status = 'published' AND (r.status IS NULL OR r.status NOT IN ('manual', 'proposed'))
        ORDER BY p.id DESC`
    )
    .all();
  return results.filter((p) => wornOutIn(`${p.title} ${p.description}`).length);
}

/** Published memes with no rewrite row yet (not proposed, decided, hand-edited or failed), or with { manual } the hand-edited ones. */
async function candidates(db, limit, { manual = false, repeats = false } = {}) {
  if (repeats) return (await repetitive(db)).slice(0, limit);
  if (manual) {
    const { results } = await db
      .prepare(
        `SELECT p.id, p.title, p.description, p.alt_text, p.tags, p.image_key, p.thumb_key FROM xm_post p
          JOIN xm_rewrite r ON r.post_id = p.id
          WHERE p.status = 'published' AND r.status = 'manual' ORDER BY p.id DESC LIMIT ?`
      )
      .bind(limit)
      .all();
    return results;
  }
  const { results } = await db
    .prepare(
      `SELECT p.id, p.title, p.description, p.alt_text, p.tags, p.image_key, p.thumb_key FROM xm_post p
        WHERE p.status = 'published' AND NOT EXISTS (SELECT 1 FROM xm_rewrite r WHERE r.post_id = p.id)
        ORDER BY p.id DESC LIMIT ?`
    )
    .bind(limit)
    .all();
  return results;
}

/** Recent failures with Claude's error, so the review page can say what went wrong. */
export async function listFailures(db, { limit = 20 } = {}) {
  const { results } = await db
    .prepare(
      `SELECT r.post_id, r.error, p.slug, p.title FROM xm_rewrite r JOIN xm_post p ON p.id = r.post_id
        WHERE r.status = 'failed' ORDER BY r.created_at DESC LIMIT ?`
    )
    .bind(limit)
    .all();
  return results;
}

export async function rewriteCounts(db) {
  const { results } = await db.prepare('SELECT status, COUNT(*) AS n FROM xm_rewrite GROUP BY status').all();
  const counts = { proposed: 0, applied: 0, skipped: 0, manual: 0, failed: 0 };
  for (const r of results) counts[r.status] = r.n;
  const left = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM xm_post p
        WHERE p.status = 'published' AND NOT EXISTS (SELECT 1 FROM xm_rewrite r WHERE r.post_id = p.id)`
    )
    .first();
  counts.remaining = left?.n || 0;
  counts.repetitive = (await repetitive(db)).length;
  return counts;
}

/**
 * Propose rewrites for up to `limit` memes that don't have one yet.
 * @returns {Promise<{ proposed: number, failed: Array<{id, error}>, counts }>}
 */
export async function generateRewrites(env, { limit = 5, rewrite = rewriteText, retryFailed = false, manual = false, repeats = false } = {}) {
  const db = env.DB;
  if (retryFailed) await db.prepare("DELETE FROM xm_rewrite WHERE status = 'failed'").run();
  const posts = await candidates(db, Math.max(1, Math.min(Number(limit) || 5, REWRITE_BATCH_MAX)), { manual, repeats });
  // Every call sees the newest memes, so the proposals don't echo them (or each other's starting points).
  const { results: newest } = await db.prepare("SELECT id, title, description FROM xm_post WHERE status = 'published' ORDER BY id DESC LIMIT 11").all();
  const failed = [];
  let proposed = 0;
  await Promise.all(
    posts.map(async (post) => {
      try {
        const tags = await tagDetails(db, JSON.parse(post.tags || '[]'));
        const image = await imageFor(env, post);
        const text = await rewrite({
          ...(image || {}),
          post,
          tags,
          fresh: freshnessNote({ recent: newest.filter((p) => p.id !== post.id) }),
          apiKey: env.ANTHROPIC_API_KEY,
          model: modelFor(env),
          onUsage: usageRecorder(db, 'rewrites')
        });
        await db
          .prepare(
            `INSERT INTO xm_rewrite (post_id, status, title, description) VALUES (?, 'proposed', ?, ?)
             ON CONFLICT (post_id) DO ${
               manual || repeats ? "UPDATE SET status = 'proposed', title = excluded.title, description = excluded.description, error = NULL, decided_at = NULL" : 'NOTHING'
             }`
          )
          .bind(post.id, text.title, text.description)
          .run();
        proposed++;
      } catch (err) {
        const error = String(err?.message || err).slice(0, 500);
        failed.push({ id: post.id, error });
        if (manual || repeats) return; // keep the meme's existing state; try again later
        await db
          .prepare(`INSERT INTO xm_rewrite (post_id, status, error) VALUES (?, 'failed', ?) ON CONFLICT (post_id) DO NOTHING`)
          .bind(post.id, error)
          .run();
      }
    })
  );
  return { proposed, failed, counts: await rewriteCounts(db) };
}

/** Proposals waiting for review, with the current text beside them. */
export async function listProposals(db, { limit = 50 } = {}) {
  const { results } = await db
    .prepare(
      `SELECT r.post_id, r.title AS new_title, r.description AS new_description,
              p.slug, p.title, p.description, p.alt_text, p.thumb_key, p.image_key
         FROM xm_rewrite r JOIN xm_post p ON p.id = r.post_id
        WHERE r.status = 'proposed' ORDER BY r.post_id DESC LIMIT ?`
    )
    .bind(limit)
    .all();
  return results;
}

/**
 * Apply or skip proposals. `apply` items may carry an edited title/description.
 * @param {{ apply?: Array<{post_id, title?, description?}>, skip?: number[] }} decisions
 */
export async function decideRewrites(db, { apply = [], skip = [] } = {}) {
  let applied = 0;
  let skipped = 0;
  for (const item of apply) {
    const id = Number(item.post_id);
    const row = await db.prepare("SELECT title, description FROM xm_rewrite WHERE post_id = ? AND status = 'proposed'").bind(id).first();
    if (!row || !(await getPostById(db, id))) continue;
    const title = clip(item.title ?? row.title, 120);
    const description = clip(item.description ?? row.description, 300);
    if (!title) continue;
    await updatePostText(db, id, { title, description });
    await db
      .prepare(
        "UPDATE xm_rewrite SET status = 'applied', title = ?, description = ?, decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE post_id = ?"
      )
      .bind(title, description, id)
      .run();
    applied++;
  }
  for (const raw of skip) {
    const res = await db
      .prepare(
        "UPDATE xm_rewrite SET status = 'skipped', decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE post_id = ? AND status = 'proposed'"
      )
      .bind(Number(raw))
      .run();
    skipped += Number(res?.meta?.changes) || 0;
  }
  // Titles appear in the cached "More like this" lists.
  if (applied) await clearTagCaches(db);
  return { applied, skipped };
}

/** The Edit button calls this so the rewrite tool never overwrites a hand edit. */
export async function markHandEdited(db, postId) {
  try {
    await db
      .prepare(
        `INSERT INTO xm_rewrite (post_id, status, decided_at) VALUES (?, 'manual', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         ON CONFLICT (post_id) DO UPDATE SET status = 'manual', decided_at = excluded.decided_at`
      )
      .bind(Number(postId))
      .run();
  } catch (err) {
    // Before migration 0005 has run there is nothing to protect yet.
    if (!/no such table/i.test(String(err?.message || err))) throw err;
  }
}
