/**
 * Duplicate detection for new Drive files, before any Claude call is made.
 *
 *   exact  the file's sha256 matches a meme already on the site: skipped automatically.
 *   near   its picture looks almost the same as an existing meme (a resized, re-saved or
 *          screenshotted copy, or the same template with different text): held for an
 *          admin to decide at /admin/duplicates. Nothing is spent on Claude meanwhile.
 *
 * The look-alike test is a 256-bit "difference hash": the image is squeezed to 17x16 grey
 * pixels and each bit says whether a pixel is brighter than its right-hand neighbour.
 * Copies of one picture differ in a few bits; different pictures differ in about half.
 * The Images binding does the squeezing (as a tiny PNG, decoded here), so without it only
 * exact copies are caught.
 */
import { getState, setState } from './db.js';
import { HIDDEN_PREFIX } from './media.js';

export const HASH_W = 17;
export const HASH_H = 16;
export const DEFAULT_DISTANCE = 10; // of 256 bits; DUP_DISTANCE in wrangler.jsonc overrides
const BACKFILL_BATCH = 10;

export const sha256Hex = async (bytes) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');

/* ---- reading the tiny PNG ------------------------------------------------ */

async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** Brightness (0-255, transparent areas counted as white) of every pixel of a small, non-interlaced PNG. */
export async function decodePng(png) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (png.length < 33 || sig.some((b, i) => png[i] !== b)) throw new Error('not a PNG');
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let width = 0, height = 0, depth = 0, color = 0, interlace = 0, palette = null, alphaTable = null;
  const parts = [];
  for (let at = 8; at + 8 <= png.length; ) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    const data = png.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      [depth, color, , , interlace] = data.subarray(8, 13);
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') alphaTable = data;
    else if (type === 'IDAT') parts.push(data);
    else if (type === 'IEND') break;
    at += 12 + length;
  }
  if (!width || !height || width > 256 || height > 256) throw new Error('unexpected PNG size');
  const supported = !interlace && CHANNELS[color] && (depth === 8 || ((color === 3 || color === 0) && [1, 2, 4].includes(depth)));
  if (!supported) throw new Error('unsupported PNG kind');
  const bits = color === 3 || color === 0 ? depth : depth * CHANNELS[color];
  const bpp = Math.max(1, bits >> 3);
  const rowBytes = Math.ceil((width * bits) / 8);
  const joined = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((off, p) => (joined.set(p, off), off + p.length), 0);
  const raw = await inflate(joined);
  if (raw.length < height * (rowBytes + 1)) throw new Error('PNG data is short');

  // Undo the per-row filters.
  const pixels = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (rowBytes + 1)];
    const src = y * (rowBytes + 1) + 1;
    for (let i = 0; i < rowBytes; i++) {
      const a = i >= bpp ? pixels[y * rowBytes + i - bpp] : 0;
      const b = y ? pixels[(y - 1) * rowBytes + i] : 0;
      const c = y && i >= bpp ? pixels[(y - 1) * rowBytes + i - bpp] : 0;
      let add = 0;
      if (filter === 1) add = a;
      else if (filter === 2) add = b;
      else if (filter === 3) add = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter > 4) throw new Error('bad PNG filter');
      pixels[y * rowBytes + i] = (raw[src + i] + add) & 255;
    }
  }

  const gray = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const row = y * rowBytes;
      let r, g, b, a = 255;
      if (color === 2 || color === 6) {
        const o = row + x * CHANNELS[color];
        [r, g, b] = [pixels[o], pixels[o + 1], pixels[o + 2]];
        if (color === 6) a = pixels[o + 3];
      } else if (color === 0 || color === 4) {
        const o = color === 4 ? row + x * 2 : null;
        if (color === 4) {
          r = g = b = pixels[o];
          a = pixels[o + 1];
        } else {
          const v = depth === 8 ? pixels[row + x] : (pixels[row + ((x * depth) >> 3)] >> (8 - depth - ((x * depth) & 7))) & ((1 << depth) - 1);
          r = g = b = depth === 8 ? v : Math.round((v * 255) / ((1 << depth) - 1));
        }
      } else {
        const index = depth === 8 ? pixels[row + x] : (pixels[row + ((x * depth) >> 3)] >> (8 - depth - ((x * depth) & 7))) & ((1 << depth) - 1);
        if (!palette || index * 3 + 2 >= palette.length) throw new Error('bad PNG palette');
        [r, g, b] = [palette[index * 3], palette[index * 3 + 1], palette[index * 3 + 2]];
        if (alphaTable && index < alphaTable.length) a = alphaTable[index];
      }
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      gray[y * width + x] = (lum * a + 255 * (255 - a)) / 255;
    }
  }
  return { width, height, gray };
}

/* ---- the fingerprint ------------------------------------------------------ */

/** 64 hex characters (256 bits) from a 17x16 grid of brightness values. */
export function dhashFromGray(gray) {
  let hex = '';
  for (let y = 0; y < HASH_H; y++) {
    let nibble = 0;
    for (let x = 0; x < HASH_W - 1; x++) {
      nibble = (nibble << 1) | (gray[y * HASH_W + x] > gray[y * HASH_W + x + 1] ? 1 : 0);
      if (x % 4 === 3) {
        hex += nibble.toString(16);
        nibble = 0;
      }
    }
  }
  return hex;
}

const POP = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];
export function hamming(a, b) {
  let d = 0;
  for (let i = 0; i < a.length; i++) d += POP[parseInt(a[i], 16) ^ parseInt(b[i], 16)];
  return d;
}
const ones = (hash) => [...hash].reduce((n, c) => n + POP[parseInt(c, 16)], 0);
/** Near-blank or near-solid pictures all look alike to this hash, so they are only matched exactly. */
const hasDetail = (hash) => ones(hash) >= 24 && ones(hash) <= 232;

/** The look-alike hash of an image via the Images binding, or null if it cannot be made. */
export async function imageDhash(images, bytes) {
  try {
    const out = await images.input(new Blob([bytes]).stream()).transform({ width: HASH_W, height: HASH_H, fit: 'squeeze' }).output({ format: 'image/png' });
    const { width, height, gray } = await decodePng(new Uint8Array(await out.response().arrayBuffer()));
    return width === HASH_W && height === HASH_H ? dhashFromGray(gray) : null;
  } catch (err) {
    console.error('look-alike hash failed', err?.message || err);
    return null;
  }
}

/** { sha256, dhash } for an image's bytes. dhash is null without the Images binding. */
export async function computeHashes(env, bytes) {
  return { sha256: await sha256Hex(bytes), dhash: env.IMAGES ? await imageDhash(env.IMAGES, bytes) : null };
}

/* ---- comparing -------------------------------------------------------------- */

/** Every hash on the site, loaded once per ingest run. */
export async function loadHashIndex(db) {
  const index = { bySha: new Map(), list: [], add(postId, { sha256, dhash }) {
    if (sha256) this.bySha.set(sha256, postId);
    if (dhash) this.list.push({ postId, dhash });
  } };
  try {
    const { results } = await db.prepare('SELECT post_id, sha256, dhash FROM xm_image_hash').all();
    for (const r of results) index.add(r.post_id, { sha256: r.sha256, dhash: r.dhash });
  } catch {
    // Not migrated yet: nothing is detected until it is.
  }
  return index;
}

/** The existing meme a new image duplicates, or null. */
export function findDuplicate(index, { sha256, dhash }, maxDistance = DEFAULT_DISTANCE) {
  const same = sha256 && index.bySha.get(sha256);
  if (same) return { kind: 'exact', postId: same, distance: 0 };
  if (!dhash || !hasDetail(dhash)) return null;
  let best = null;
  for (const entry of index.list) {
    if (!hasDetail(entry.dhash)) continue;
    const distance = hamming(dhash, entry.dhash);
    if (distance <= maxDistance && (!best || distance < best.distance)) best = { kind: 'near', postId: entry.postId, distance };
  }
  return best;
}

/* ---- storing ------------------------------------------------------------------ */

export async function saveHashes(db, postId, { sha256, dhash }) {
  try {
    await db
      .prepare('INSERT INTO xm_image_hash (post_id, sha256, dhash) VALUES (?, ?, ?) ON CONFLICT (post_id) DO UPDATE SET sha256 = excluded.sha256, dhash = excluded.dhash')
      .bind(postId, sha256 || null, dhash || null)
      .run();
  } catch {
    // Fingerprints are an extra; never lose a meme over them.
  }
}

export async function duplicateStatuses(db) {
  try {
    const { results } = await db.prepare('SELECT drive_file_id, status FROM xm_duplicate').all();
    return new Map(results.map((r) => [r.drive_file_id, r.status]));
  } catch {
    return new Map();
  }
}

export async function recordDuplicate(db, { file, match, width, height }) {
  await db
    .prepare(
      `INSERT INTO xm_duplicate (drive_file_id, drive_name, post_id, kind, distance, status, bytes, width, height) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (drive_file_id) DO UPDATE SET post_id = excluded.post_id, kind = excluded.kind, distance = excluded.distance, status = excluded.status`
    )
    .bind(file.id, file.name || null, match.postId, match.kind, match.distance, match.kind === 'exact' ? 'skipped' : 'review', Number(file.size) || null, width || null, height || null)
    .run();
}

/** Held files for /admin/duplicates, with the meme each one resembles. */
export async function listDuplicates(db) {
  const { results } = await db
    .prepare(
      `SELECT d.*, p.slug AS match_slug, p.title AS match_title, p.image_key AS match_image, p.thumb_key AS match_thumb
         FROM xm_duplicate d LEFT JOIN xm_post p ON p.id = d.post_id
        WHERE d.status IN ('review', 'skipped') ORDER BY d.status = 'review' DESC, d.created_at DESC LIMIT 100`
    )
    .all();
  return results.map((r) => ({
    id: r.drive_file_id,
    name: r.drive_name || '(unnamed file)',
    kind: r.kind,
    distance: r.distance,
    status: r.status,
    bytes: r.bytes,
    width: r.width,
    height: r.height,
    driveUrl: `https://drive.google.com/file/d/${encodeURIComponent(r.drive_file_id)}/view`,
    match: r.match_slug ? { slug: r.match_slug, title: r.match_title, image: `/i/${r.match_thumb || r.match_image}` } : null
  }));
}

export async function countReviews(db) {
  try {
    return (await db.prepare("SELECT COUNT(*) AS n FROM xm_duplicate WHERE status = 'review'").first()).n;
  } catch {
    return 0;
  }
}

/** "add" lets the file in on the next ingest run; "skip" drops it for good. Returns false if there was nothing to decide. */
export async function decideDuplicate(db, id, action) {
  const from = action === 'add' ? ['review', 'skipped'] : ['review'];
  const to = action === 'add' ? 'approved' : 'dismissed';
  const res = await db
    .prepare(`UPDATE xm_duplicate SET status = ?, decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE drive_file_id = ? AND status IN (${from.map(() => '?').join(', ')})`)
    .bind(to, id, ...from)
    .run();
  if (!res.meta?.changes) return false;
  // The ingest skips a folder it has already seen; make it look again.
  if (action === 'add') await db.prepare("DELETE FROM xm_state WHERE key = 'drive_fp'").run();
  return true;
}

/* ---- the existing library ------------------------------------------------------ */

// Once every meme has a fingerprint, remember it per R2 binding so quiet 10-minute runs read nothing extra.
const backfillKnown = new WeakMap();

/** Memes added before this feature have no fingerprint yet. Each ingest run fingerprints a few until all have one. */
export async function backfillHashes(env, { hasher = computeHashes, limit = BACKFILL_BATCH } = {}) {
  const db = env.DB;
  try {
    if (env.MEDIA && backfillKnown.get(env.MEDIA)) return { remaining: 0 };
    if ((await getState(db, 'hashes_done')) === '1') {
      if (env.MEDIA) backfillKnown.set(env.MEDIA, true);
      return { remaining: 0 };
    }
    const { results } = await db.prepare('SELECT p.id, p.image_key FROM xm_post p WHERE p.id NOT IN (SELECT post_id FROM xm_image_hash) ORDER BY p.id LIMIT ?').bind(limit + 1).all();
    if (!results.length) {
      await setState(db, 'hashes_done', '1');
      if (env.MEDIA) backfillKnown.set(env.MEDIA, true);
      return { remaining: 0 };
    }
    for (const post of results.slice(0, limit)) {
      const object = (await env.MEDIA.get(post.image_key)) || (await env.MEDIA.get(HIDDEN_PREFIX + post.image_key));
      const hashes = object ? await hasher(env, new Uint8Array(await object.arrayBuffer())) : {};
      await saveHashes(db, post.id, hashes);
    }
    return { remaining: Math.max(0, results.length - limit) };
  } catch (err) {
    console.error('fingerprint backfill failed', err?.message || err);
    return { remaining: null };
  }
}

/** How many memes still wait for a fingerprint (0 once the backfill is done). */
export async function unhashedCount(db) {
  try {
    if ((await getState(db, 'hashes_done')) === '1') return 0;
    return (await db.prepare('SELECT COUNT(*) AS n FROM xm_post p WHERE p.id NOT IN (SELECT post_id FROM xm_image_hash)').first()).n;
  } catch {
    return 0;
  }
}
