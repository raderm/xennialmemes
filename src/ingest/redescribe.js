/**
 * Redo image descriptions (xm_post.alt_text) that were cut off when they were
 * saved. Captions used to be trimmed to 420 characters with a "…", so the end
 * of a text-heavy meme's transcription was lost. This asks Claude to read the
 * image again and replaces that one field; nothing else about the meme changes.
 *
 * A meme needs redoing only while its text still looks cut (CUT below), so
 * there is nothing to track: finished memes and hand-edited ones drop out.
 */
import { ALT_TEXT_MAX, bytesToBase64, clip } from '../lib/util.js';
import { currentPrompts, loadPrompts } from '../lib/prompts.js';
import { imageTokens, SIZES } from '../lib/usageEstimate.js';
import { usageRecorder } from '../lib/usage.js';
import { ALT_TEXT_RULE } from './caption.js';
import { callTool, DEFAULT_MODEL, modelFor } from './claude.js';
import { captionImageCopy } from './index.js';

export const REDESCRIBE_BATCH_MAX = 5;

/** The old trim left 401 to 420 characters, the last one "…" (SQLite counts an emoji as one, so allow a few less). */
const CUT = "p.status = 'published' AND length(p.alt_text) BETWEEN 380 AND 420 AND substr(p.alt_text, -1) = '…'";

const TOOL = {
  name: 'describe_image',
  description: 'JSON with only the alt text for this one meme image.',
  input_schema: { type: 'object', properties: { alt_text: { type: 'string', description: ALT_TEXT_RULE } }, required: ['alt_text'] }
};

/** One Claude call: the full image description for one meme. */
export async function describeImage({ bytes, mimeType, apiKey, model = DEFAULT_MODEL, fetchImpl = fetch, onUsage, prompts = currentPrompts() }) {
  const out = await callTool({
    apiKey,
    model,
    system: prompts.system.caption,
    content: [
      { type: 'image', source: { type: 'base64', media_type: mimeType, data: bytesToBase64(bytes) } },
      {
        type: 'text',
        text: 'Write only the alt text for this meme. An earlier version was cut off partway, so include every word in the image, to the end.'
      }
    ],
    tool: TOOL,
    maxTokens: 2048,
    fetchImpl,
    cache: true,
    onUsage
  });
  const text = clip(out?.alt_text, ALT_TEXT_MAX);
  if (!text) throw new Error('Claude returned an empty description');
  return text;
}

/** How many descriptions are cut off, and roughly the tokens it takes to redo them. */
export async function redescribeEstimate(db) {
  const { results } = await db.prepare(`SELECT p.width, p.height FROM xm_post p WHERE ${CUT}`).all();
  const images = results.reduce((n, p) => n + imageTokens(p.width, p.height, SIZES.captionLongEdge), 0);
  return {
    remaining: results.length,
    input_tokens: images + results.length * SIZES.captionInstructions,
    output_tokens: results.length * 350
  };
}

/**
 * Redo up to `limit` cut-off descriptions with an id below `before`, newest first. A meme that fails keeps
 * its old text; the caller moves past it with `next` and can try again in a later run.
 * @returns {Promise<{ updated: Array<{id, slug, length}>, skipped: number[], failed: Array<{id, slug, error}>, next: number|null, remaining: number }>}
 */
export async function redescribeBatch(env, { limit = REDESCRIBE_BATCH_MAX, before = Number.MAX_SAFE_INTEGER, describe = describeImage } = {}) {
  const db = env.DB;
  if (!env.MEDIA) throw new Error('The MEDIA R2 bucket binding is missing');
  await loadPrompts(db);
  const size = Math.max(1, Math.min(Number(limit) || REDESCRIBE_BATCH_MAX, REDESCRIBE_BATCH_MAX));
  const { results: posts } = await db
    .prepare(`SELECT p.id, p.slug, p.alt_text, p.image_key, p.mime_type, p.width, p.height FROM xm_post p WHERE ${CUT} AND p.id < ? ORDER BY p.id DESC LIMIT ?`)
    .bind(before, size)
    .all();
  const updated = [];
  const skipped = [];
  const failed = [];
  await Promise.all(
    posts.map(async (post) => {
      try {
        const object = await env.MEDIA.get(post.image_key);
        if (!object) throw new Error('the image is missing from storage');
        const image = await captionImageCopy(env, {
          bytes: new Uint8Array(await object.arrayBuffer()),
          mimeType: post.mime_type,
          width: post.width,
          height: post.height
        });
        const text = await describe({ ...image, apiKey: env.ANTHROPIC_API_KEY, model: modelFor(env), onUsage: usageRecorder(db, 'redescribe') });
        // Only replace the text we read: an edit made while Claude was working wins.
        const res = await db.prepare('UPDATE xm_post SET alt_text = ? WHERE id = ? AND alt_text = ?').bind(text, post.id, post.alt_text).run();
        if (Number(res?.meta?.changes)) updated.push({ id: post.id, slug: post.slug, length: text.length });
        else skipped.push(post.id);
      } catch (err) {
        failed.push({ id: post.id, slug: post.slug, error: String(err?.message || err).slice(0, 500) });
      }
    })
  );
  const { remaining } = await redescribeEstimate(db);
  return { updated, skipped, failed, next: posts.length === size ? posts[posts.length - 1].id : null, remaining };
}
