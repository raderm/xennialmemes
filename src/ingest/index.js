/**
 * Turn new images in the Google Drive folder into posts.
 *
 * Runs on the Worker's cron trigger (every 10 minutes, see wrangler.jsonc)
 * and from POST /api/site/admin/ingest. Each run:
 *   1. lists the images in DRIVE_FOLDER_ID,
 *   2. hides posts whose Drive file is gone (and restores ones that return),
 *   3. for up to INGEST_BATCH new files: downloads, asks Claude for alt text,
 *      title, description, tags and an SEO file name, stores the image in R2
 *      as <seo-file-name>.<ext> (plus a WebP thumbnail when the Images
 *      binding is on), and inserts the post. A Drive file whose name is
 *      already SEO-friendly keeps it (see existingSeoName).
 */
import { createDriveClient, getAccessToken, parseServiceAccount } from './drive.js';
import { captionImage } from './caption.js';
import { freshnessNote } from '../voice.js';
import { modelFor } from './claude.js';
import { loadPrompts } from '../lib/prompts.js';
import { usageRecorder } from '../lib/usage.js';
import { EXTENSION_FOR_MIME, imageSize } from '../lib/util.js';
import {
  ingestErrors,
  insertPost,
  knownDriveIds,
  getState,
  recordIngestError,
  setState,
  slugExists,
  syncDriveRemovals
} from '../lib/db.js';
import { ensureImagesSplit, setImagesVisible } from '../lib/media.js';
import { backfillHashes, computeHashes, DEFAULT_DISTANCE, duplicateStatuses, findDuplicate, loadHashIndex, recordDuplicate, saveHashes } from '../lib/dupes.js';
import { addTags, aliasMap, createMatcher, invalidateTagCounts, resolveTags, vocabulary } from '../lib/tags.js';
import { listSources } from '../lib/sources.js';
import { recordHint } from './sources.js';

const MAX_ATTEMPTS = 3;
const MAX_SOURCE_BYTES = 20 * 1024 * 1024; // Images binding input limit
const MAX_CAPTION_BYTES = 7 * 1024 * 1024; // keeps the base64 request under Claude's 10 MB image limit
const CAPTION_LONG_EDGE = 1568;
const THUMB_WIDTH = 640;

/** Pick a slug that is not used yet: "x", then "x-2", "x-3", ... */
export async function uniqueSlug(db, base) {
  let candidate = base;
  for (let n = 2; await slugExists(db, candidate); n++) candidate = `${base}-${n}`;
  return candidate;
}

const CAMERA_NAME = /^(img|image|dsc|dscn|pxl|mvimg|screenshot|screen[-_ ]shot|photo|untitled|download|file|scan)([\s_-]|\d|$)/i;

/**
 * The SEO file name already on a Drive file, or null if it doesn't have one.
 *
 * A name counts as SEO-friendly when it is already in URL form: words joined
 * by hyphens (or underscores), no spaces or other punctuation, at least two
 * words, real words rather than mostly numbers, and not a camera or
 * screenshot name. "oregon-trail-dysentery-meme.jpg" and
 * "Oregon_Trail_Dysentery.png" qualify (the second becomes
 * "oregon-trail-dysentery"); "IMG_2034.jpg", "Oregon Trail.jpg" and
 * "meme.png" do not, so Claude names those.
 */
export function existingSeoName(fileName) {
  const stem = String(fileName || '').replace(/\.[a-z0-9]{2,5}$/i, '');
  if (!/^[A-Za-z0-9]+([-_][A-Za-z0-9]+)+$/.test(stem)) return null;
  if (stem.length > 80 || CAMERA_NAME.test(stem)) return null;
  const words = stem.toLowerCase().split(/[-_]+/);
  const wordy = words.filter((w) => /[a-z]{3,}/.test(w));
  if (wordy.length < 2 || wordy.length < words.length / 2) return null;
  return words.join('-');
}

/** A Drive name is worth passing to Claude only if a person wrote it. */
export function usefulHint(file) {
  const stem = String(file.name || '').replace(/\.[a-z0-9]+$/i, '');
  const parts = [];
  if (stem && !/^(img|image|dsc|pxl|screenshot|screen shot|photo|untitled|download)[\s_-]*[\d\s_.-]*/i.test(stem) && !/^[\d\s_.-]+$/.test(stem)) {
    parts.push(stem.replace(/[_-]+/g, ' '));
  }
  if (file.description) parts.push(file.description);
  return parts.join(' — ').slice(0, 300);
}

export async function resize(images, bytes, width, format) {
  const stream = new Blob([bytes]).stream();
  const result = await images.input(stream).transform({ width }).output({ format, quality: 82 });
  const res = result.response();
  return new Uint8Array(await res.arrayBuffer());
}

/** A short fingerprint of which files are in the folder. */
export async function listingFingerprint(files) {
  const ids = files.map((f) => f.id).sort().join('\n');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ids));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The copy of an image Claude reads: the original when it is small enough, otherwise a downscaled JPEG.
 * @returns {Promise<{ bytes: Uint8Array, mimeType: string }>}
 */
export async function captionImageCopy(env, { bytes, mimeType, width, height }) {
  const longEdge = Math.max(width || 0, height || 0);
  if (env.IMAGES && (bytes.length > MAX_CAPTION_BYTES || longEdge > 2 * CAPTION_LONG_EDGE)) {
    const targetWidth = width && height && height > width ? Math.round((CAPTION_LONG_EDGE * width) / height) : CAPTION_LONG_EDGE;
    bytes = await resize(env.IMAGES, bytes, targetWidth, 'image/jpeg');
    mimeType = 'image/jpeg';
  }
  if (bytes.length > MAX_CAPTION_BYTES) {
    throw new Error('image is too large to caption; turn on the Images binding or upload a smaller file');
  }
  return { bytes, mimeType };
}

/**
 * New files that duplicate a meme already on the site are held back before Claude sees them
 * (src/lib/dupes.js); `duplicates` lists them.
 *
 * @returns {Promise<{ listed: number, created: Array<{slug: string, title: string}>, failed: Array<{name: string, error: string}>, duplicates: Array<{name: string, kind: string}>, removed: number, pending: number, unchanged?: boolean }>}
 */
export async function runIngest(env, { limit, drive: driveOverride, caption = captionImage, hasher = computeHashes, log = console } = {}) {
  const db = env.DB;
  if (!env.DRIVE_FOLDER_ID) throw new Error('DRIVE_FOLDER_ID is not set');
  if (!env.MEDIA) throw new Error('The MEDIA R2 bucket binding is missing');

  const drive =
    driveOverride ||
    createDriveClient({ accessToken: await getAccessToken(parseServiceAccount(env.GOOGLE_SERVICE_ACCOUNT_JSON)) });

  const files = await drive.listImages(env.DRIVE_FOLDER_ID);

  // One-time: move images of memes hidden before images were split by
  // status (see src/lib/media.js). A no-op once done.
  await ensureImagesSplit(env);

  // Memes from before duplicate detection get fingerprinted a few at a time.
  await backfillHashes(env, { hasher });

  // Listing Drive costs nothing against the database; reading every post to
  // compare does. When the folder holds exactly the files it held after the
  // last clean run, there is nothing to do, so stop after one row read.
  const fingerprint = await listingFingerprint(files);
  if ((await getState(db, 'drive_fp')) === fingerprint) {
    return { listed: files.length, created: [], failed: [], duplicates: [], removed: 0, pending: 0, unchanged: true };
  }

  // Only trust an empty listing if the folder really is empty: a sharing
  // mistake should not take the whole site down.
  const changed = files.length ? await syncDriveRemovals(db, files.map((f) => f.id)) : [];
  for (const post of changed) await setImagesVisible(env.MEDIA, post, post.status === 'published');
  const removed = changed.length;

  const known = await knownDriveIds(db);
  const errors = await ingestErrors(db);
  const held = await duplicateStatuses(db);
  const fresh = files.filter(
    (f) =>
      !known.has(f.id) &&
      (errors.get(f.id) || 0) < MAX_ATTEMPTS &&
      EXTENSION_FOR_MIME[f.mimeType] &&
      !['review', 'skipped', 'dismissed'].includes(held.get(f.id)) // an admin decides these at /admin/duplicates
  );
  const batch = fresh.slice(0, Number(limit ?? env.INGEST_BATCH ?? 5));

  // The instructions come from D1 (src/lib/prompts.js). Without them, stop before any meme is captioned:
  // the files stay new and are picked up once the prompts are uploaded.
  if (batch.length) await loadPrompts(db);

  // The tag vocabulary is shared with Claude and grows as this run adds tags.
  const tagging = batch.length ? await startTagging(db) : null;
  const dupes = batch.length ? { index: await loadHashIndex(db), hasher, maxDistance: Number(env.DUP_DISTANCE) || DEFAULT_DISTANCE, held } : null;

  const created = [];
  const failed = [];
  const duplicates = [];
  for (const file of batch) {
    try {
      const post = await ingestOne(env, drive, file, caption, tagging, dupes);
      if (post?.duplicate) duplicates.push({ name: file.name, kind: post.duplicate.kind });
      else if (post) created.push(post);
    } catch (err) {
      const message = err?.message || String(err);
      log.error?.(`ingest failed for ${file.name} (${file.id}): ${message}`);
      await recordIngestError(db, { driveFileId: file.id, driveName: file.name, error: message });
      failed.push({ name: file.name, error: message });
    }
  }
  const pending = fresh.length - batch.length;
  if (created.length || removed) await invalidateTagCounts(db);
  // Remember this listing only when nothing is left to do, so files still
  // waiting or being retried keep the next runs going.
  if (!pending && !failed.length) await setState(db, 'drive_fp', fingerprint);
  return { listed: files.length, created, failed, duplicates, removed, pending };
}

async function startTagging(db) {
  const vocab = await vocabulary(db);
  // The newest memes, so each new caption can steer clear of what they just said (src/voice.js freshnessNote).
  const { results: recent } = await db.prepare("SELECT title, description FROM xm_post WHERE status = 'published' ORDER BY id DESC LIMIT 10").all();
  // Known sources (src/lib/sources.js): Claude spells them consistently, and a match is credited at once.
  return { vocab, base: [...vocab], aliases: await aliasMap(db), recent, sources: await listSources(db) };
}

async function ingestOne(env, drive, file, caption, tagging, dupes) {
  if (Number(file.size) > MAX_SOURCE_BYTES) throw new Error(`file is larger than ${MAX_SOURCE_BYTES / 1048576} MB`);
  const bytes = await drive.download(file.id);
  const size = imageSize(bytes) || {};
  const mimeType = size.mime || file.mimeType;
  const ext = EXTENSION_FOR_MIME[mimeType];
  if (!ext) throw new Error(`unsupported image type ${mimeType}`);
  const width = size.width || file.imageMediaMetadata?.width || null;
  const height = size.height || file.imageMediaMetadata?.height || null;

  // Is this a meme the site already has? Checked before Claude is asked anything. A file an admin
  // approved at /admin/duplicates skips the check.
  const hashes = await dupes.hasher(env, bytes);
  if (dupes.held.get(file.id) !== 'approved') {
    const match = findDuplicate(dupes.index, hashes, dupes.maxDistance);
    if (match) {
      await recordDuplicate(env.DB, { file, match, width, height });
      return { duplicate: match };
    }
  }

  const meta = await caption({
    ...(await captionImageCopy(env, { bytes, mimeType, width, height })),
    hint: usefulHint(file),
    // The run's starting tag list is identical for every meme, so Claude can cache it; tags added since are sent separately.
    vocab: tagging.base,
    added: tagging.vocab.slice(tagging.base.length),
    sources: tagging.sources.map((s) => s.name),
    fresh: freshnessNote({ recent: tagging.recent }),
    apiKey: env.ANTHROPIC_API_KEY,
    model: modelFor(env),
    onUsage: usageRecorder(env.DB, 'captions')
  });

  // Map Claude's tags onto the vocabulary: exact slugs, retired aliases and
  // spelling variants all land on the existing tag; only genuinely new ones are added.
  const { tags, created: newTags } = resolveTags(meta.tags, createMatcher(tagging.vocab, tagging.aliases));
  await addTags(env.DB, newTags);
  tagging.vocab.push(...newTags.map((t) => ({ ...t, n: 0 })));

  // Keep a file name that is already SEO-friendly; otherwise use Claude's.
  // Either way it gets -2, -3... if another meme already has that name.
  const slug = await uniqueSlug(env.DB, existingSeoName(file.name) || meta.filename);
  const imageKey = `${slug}.${ext}`;
  const cacheControl = 'public, max-age=31536000, immutable';
  await env.MEDIA.put(imageKey, bytes, { httpMetadata: { contentType: mimeType, cacheControl } });

  let thumbKey = null;
  if (env.IMAGES && width && width > THUMB_WIDTH && mimeType !== 'image/gif') {
    try {
      const thumb = await resize(env.IMAGES, bytes, THUMB_WIDTH, 'image/webp');
      thumbKey = `thumbs/${slug}.webp`;
      await env.MEDIA.put(thumbKey, thumb, { httpMetadata: { contentType: 'image/webp', cacheControl } });
    } catch {
      thumbKey = null; // the grid falls back to the original
    }
  }

  const id = await insertPost(env.DB, {
    slug,
    title: meta.title,
    alt_text: meta.alt_text,
    description: meta.description,
    tags,
    image_key: imageKey,
    thumb_key: thumbKey,
    mime_type: mimeType,
    width,
    height,
    bytes: bytes.length,
    drive_file_id: file.id,
    drive_name: file.name
  });
  if (!id) {
    // Another run got there first; drop the copies this run stored.
    await env.MEDIA.delete(thumbKey ? [imageKey, thumbKey] : [imageKey]);
    return null;
  }
  tagging.recent.unshift({ title: meta.title, description: meta.description });
  // Who made it, when the image says so: a known source is credited now, a new one waits for lookup and review.
  try {
    await recordHint(env.DB, id, meta.source_hint || null, tagging.sources);
  } catch (err) {
    // Before migration 0012 there is nowhere to record it; the backfill scan picks the meme up later.
    if (!/no such table/i.test(String(err?.message || err))) throw err;
  }
  await saveHashes(env.DB, id, hashes);
  dupes.index.add(id, hashes);
  return { slug, title: meta.title, tags };
}
