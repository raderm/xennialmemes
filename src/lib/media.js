/**
 * Which images the site serves is decided by where they sit in R2, not by a
 * database lookup: a published meme's image lives at its key
 * ("oregon-trail-meme.jpg", "thumbs/oregon-trail-meme.webp"); a hidden or
 * removed meme's image is moved under "hidden/". /i/* serves whatever R2 has
 * at the key and refuses the hidden/ prefix, so serving an image reads no D1
 * rows at all.
 */
import { getState, setState, unpublishedImages } from './db.js';

export const HIDDEN_PREFIX = 'hidden/';
const SPLIT_FLAG = 'images_split';

/** Widths of the resized copies shown on a meme's own page (made the first time they are asked for). */
export const VARIANT_WIDTHS = [800, 1600];
export const variantKey = (imageKey, width) => `v/${width}/${imageKey}.webp`;

/** Everything stored for a meme: the original, its grid thumbnail and any resized copies. */
export function imageKeys(post) {
  return [post.image_key, post.thumb_key, ...VARIANT_WIDTHS.map((w) => variantKey(post.image_key, w))].filter(Boolean);
}

/** Move one object; a missing source means it was already moved, so it's a no-op. */
async function move(bucket, from, to) {
  const object = await bucket.get(from);
  if (!object) return false;
  await bucket.put(to, await object.arrayBuffer(), {
    httpMetadata: object.httpMetadata,
    customMetadata: object.customMetadata
  });
  await bucket.delete(from);
  return true;
}

/** Make a post's image and thumbnail servable (visible) or not. Safe to repeat. */
export async function setImagesVisible(bucket, post, visible) {
  let moved = 0;
  for (const key of imageKeys(post)) {
    const done = visible ? await move(bucket, HIDDEN_PREFIX + key, key) : await move(bucket, key, HIDDEN_PREFIX + key);
    if (done) moved++;
  }
  return moved;
}

/*
  Images of memes hidden or removed before this layout existed still sit at
  their public keys. Until they have been moved once, /i/* keeps checking
  the database (the old behaviour). The flag is remembered per R2 binding so
  each Worker instance reads it at most until it is set.
*/
const splitKnown = new WeakMap();

export async function imagesAreSplit(env) {
  if (splitKnown.get(env.MEDIA)) return true;
  const done = (await getState(env.DB, SPLIT_FLAG)) === '1';
  if (done) splitKnown.set(env.MEDIA, true);
  return done;
}

/** One-time move of already-unpublished images under hidden/. Runs from the ingest cron until done. */
export async function ensureImagesSplit(env) {
  if (await imagesAreSplit(env)) return 0;
  let moved = 0;
  for (const post of await unpublishedImages(env.DB)) moved += await setImagesVisible(env.MEDIA, post, false);
  await setState(env.DB, SPLIT_FLAG, '1');
  if ((await getState(env.DB, SPLIT_FLAG)) === '1') splitKnown.set(env.MEDIA, true);
  return moved;
}

/** Size of the picture social networks show beside a shared link. */
export const SHARE_CARD = { width: 1200, height: 630, background: '#e6e5df' };

/**
 * A 1200x630 JPEG of a meme for link previews: the whole meme, scaled to fit
 * and centered on the site's paper color, never cropped. `source` is the
 * original's stream. Needs the Images binding.
 */
export async function makeShareCard(images, source) {
  const result = await images
    .input(source)
    .transform({ width: SHARE_CARD.width, height: SHARE_CARD.height, fit: 'pad', background: SHARE_CARD.background })
    .output({ format: 'image/jpeg', quality: 82 });
  return new Uint8Array(await result.response().arrayBuffer());
}

/**
 * A WebP copy of a meme no wider than `width`, never enlarged. A meme's page shows this
 * instead of the original, which can be many megabytes. `source` is the original's stream.
 */
export async function makeVariant(images, source, width) {
  const result = await images.input(source).transform({ width, fit: 'scale-down' }).output({ format: 'image/webp', quality: 85 });
  return new Uint8Array(await result.response().arrayBuffer());
}
