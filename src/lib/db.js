/**
 * Queries for the site's own xm_ tables. `db` is a D1 binding (or anything
 * with the same prepare/bind/all/first/run/batch shape).
 */
import { parseTags } from './util.js';

export const PAGE_SIZE = 30;

const POST_COLUMNS =
  'p.id, p.slug, p.title, p.alt_text, p.description, p.tags, p.image_key, p.thumb_key, p.mime_type, p.width, p.height, p.created_at';

function shapePost(row) {
  if (!row) return null;
  return { ...row, tags: parseTags(row.tags) };
}

/** Newest published posts, optionally only those with `tag`, older than `before` (a post id). */
export async function listPosts(db, { before = null, tag = null, limit = PAGE_SIZE } = {}) {
  const args = [];
  let sql;
  if (tag) {
    // Start from the tag's links (primary key tag, post_id gives newest-first
    // order for free), then fetch each post by id. Starting from xm_post
    // walked every published post looking for ones with the tag.
    sql = `SELECT ${POST_COLUMNS} FROM xm_post_tag t CROSS JOIN xm_post p ON p.id = t.post_id
            WHERE t.tag = ? AND p.status = 'published'${before ? ' AND t.post_id < ?' : ''}
            ORDER BY t.post_id DESC LIMIT ?`;
    args.push(tag);
  } else {
    sql = `SELECT ${POST_COLUMNS} FROM xm_post p WHERE p.status = 'published'${before ? ' AND p.id < ?' : ''}
            ORDER BY p.id DESC LIMIT ?`;
  }
  if (before) args.push(Number(before));
  args.push(limit + 1);
  const { results } = await db.prepare(sql).bind(...args).all();
  const posts = results.slice(0, limit).map(shapePost);
  const next = results.length > limit ? posts[posts.length - 1].id : null;
  return { posts, next };
}

/**
 * One published post by slug, with its favorite count and, when it is
 * credited, its source (src/lib/sources.js). The source comes from the same
 * query (two primary-key lookups), so a meme page makes no extra reads. A
 * broken link (link_status) leaves the name and drops the link.
 */
export async function getPostBySlug(db, slug) {
  const base = `SELECT ${POST_COLUMNS}, (SELECT COUNT(*) FROM xm_favorite f WHERE f.post_id = p.id) AS favorite_count`;
  let row;
  try {
    row = await db
      .prepare(
        `${base}, s.name AS source_name, s.person_name AS source_person, s.kind AS source_kind,
                CASE WHEN s.link_status = 'ok' THEN s.url END AS source_url
           FROM xm_post p
           LEFT JOIN xm_post_source ps ON ps.post_id = p.id
           LEFT JOIN xm_source s ON s.id = ps.source_id
          WHERE p.slug = ? AND p.status = 'published'`
      )
      .bind(slug)
      .first();
  } catch (err) {
    // Code deployed before `npm run db:migrate:remote` added the source tables.
    if (!/no such table/i.test(String(err?.message || err))) throw err;
    row = await db.prepare(`${base} FROM xm_post p WHERE p.slug = ? AND p.status = 'published'`).bind(slug).first();
  }
  if (!row) return null;
  const { source_name: name, source_person: person, source_kind: kind, source_url: url, ...post } = row;
  return { ...shapePost(post), source: name ? { name, person_name: person, kind, url } : null };
}

export async function getPostById(db, id) {
  return shapePost(
    await db.prepare(`SELECT ${POST_COLUMNS}, p.status FROM xm_post p WHERE p.id = ?`).bind(Number(id)).first()
  );
}

/** The published posts just newer and just older than `id`, for prev/next links. */
export async function neighbours(db, id) {
  const newer = await db
    .prepare("SELECT slug, title FROM xm_post WHERE status = 'published' AND id > ? ORDER BY id ASC LIMIT 1")
    .bind(id)
    .first();
  const older = await db
    .prepare("SELECT slug, title FROM xm_post WHERE status = 'published' AND id < ? ORDER BY id DESC LIMIT 1")
    .bind(id)
    .first();
  return { newer, older };
}

export async function allSlugs(db) {
  const { results } = await db
    .prepare("SELECT slug, image_key, title, created_at FROM xm_post WHERE status = 'published' ORDER BY id DESC LIMIT 50000")
    .all();
  return results;
}

/**
 * True when `key` is the image or thumbnail of a published post. Written as
 * two lookups so each uses its own index (one OR query made SQLite scan
 * every published post, on every image request).
 */
export async function imageIsPublished(db, key) {
  const row = await db
    .prepare(
      `SELECT 1 AS x FROM xm_post WHERE image_key = ? AND status = 'published'
       UNION ALL
       SELECT 1 FROM xm_post WHERE thumb_key = ? AND status = 'published'
       LIMIT 1`
    )
    .bind(key, key)
    .first();
  return !!row;
}

/* ---- cached values (xm_state) ------------------------------------------ */
// A cache, so it never breaks a page: if xm_state is missing (code deployed
// before `npm run db:migrate:remote`) these read nothing and write nothing.

const missingTable = (err) => /no such table/i.test(String(err?.message || err));

export async function getState(db, key) {
  try {
    const row = await db.prepare('SELECT value FROM xm_state WHERE key = ?').bind(key).first();
    return row ? row.value : null;
  } catch (err) {
    if (missingTable(err)) return null;
    throw err;
  }
}

export async function setState(db, key, value) {
  try {
    await db
      .prepare(
        `INSERT INTO xm_state (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
      )
      .bind(key, value)
      .run();
  } catch (err) {
    if (!missingTable(err)) throw err;
  }
}

export async function clearState(db, key) {
  try {
    await db.prepare('DELETE FROM xm_state WHERE key = ?').bind(key).run();
  } catch (err) {
    if (!missingTable(err)) throw err;
  }
}

export async function slugExists(db, slug) {
  return !!(await db.prepare('SELECT 1 AS x FROM xm_post WHERE slug = ?').bind(slug).first());
}

/** Insert a post and its tag rows. Returns the new id, or null if the Drive file was already ingested. */
export async function insertPost(db, post) {
  const result = await db
    .prepare(
      `INSERT OR IGNORE INTO xm_post
         (slug, title, alt_text, description, tags, image_key, thumb_key, mime_type, width, height, bytes, drive_file_id, drive_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      post.slug,
      post.title,
      post.alt_text,
      post.description || '',
      JSON.stringify(post.tags || []),
      post.image_key,
      post.thumb_key || null,
      post.mime_type,
      post.width ?? null,
      post.height ?? null,
      post.bytes ?? null,
      post.drive_file_id,
      post.drive_name || null
    )
    .run();
  if (!result.meta || !result.meta.changes) return null;
  const id = result.meta.last_row_id;
  if (post.tags?.length) {
    await db.batch(
      post.tags.map((tag) => db.prepare('INSERT OR IGNORE INTO xm_post_tag (post_id, tag) VALUES (?, ?)').bind(id, tag))
    );
  }
  await db.prepare('DELETE FROM xm_ingest_error WHERE drive_file_id = ?').bind(post.drive_file_id).run();
  return id;
}

export async function knownDriveIds(db) {
  const { results } = await db.prepare('SELECT drive_file_id, status FROM xm_post').all();
  return new Map(results.map((r) => [r.drive_file_id, r.status]));
}

export async function ingestErrors(db) {
  const { results } = await db.prepare('SELECT drive_file_id, attempts FROM xm_ingest_error').all();
  return new Map(results.map((r) => [r.drive_file_id, r.attempts]));
}

export async function recordIngestError(db, { driveFileId, driveName, error }) {
  await db
    .prepare(
      `INSERT INTO xm_ingest_error (drive_file_id, drive_name, attempts, last_error) VALUES (?, ?, 1, ?)
       ON CONFLICT (drive_file_id) DO UPDATE SET attempts = attempts + 1, last_error = excluded.last_error,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
    )
    .bind(driveFileId, driveName || null, String(error).slice(0, 1000))
    .run();
}

/**
 * Hide posts whose Drive file is gone; re-publish ones that came back.
 * Admin-hidden posts stay hidden. Returns the posts that changed, with their
 * new status and image keys, so the caller can move their images.
 */
export async function syncDriveRemovals(db, presentIds) {
  const present = new Set(presentIds);
  const { results } = await db.prepare('SELECT id, drive_file_id, status, image_key, thumb_key FROM xm_post').all();
  const changed = [];
  for (const row of results) {
    if (row.status === 'published' && !present.has(row.drive_file_id)) changed.push({ ...row, status: 'removed' });
    else if (row.status === 'removed' && present.has(row.drive_file_id)) changed.push({ ...row, status: 'published' });
  }
  if (changed.length) {
    await db.batch(changed.map((row) => db.prepare('UPDATE xm_post SET status = ? WHERE id = ?').bind(row.status, row.id)));
  }
  return changed;
}

/** Image keys of posts that are not published (hidden or removed). */
export async function unpublishedImages(db) {
  const { results } = await db
    .prepare("SELECT image_key, thumb_key FROM xm_post WHERE status IN ('hidden', 'removed')")
    .all();
  return results;
}

/** Update any of a post's text fields; undefined fields are left alone. */
export async function updatePostText(db, id, { title, description, alt_text: altText } = {}) {
  const sets = [];
  const args = [];
  for (const [column, value] of [['title', title], ['description', description], ['alt_text', altText]]) {
    if (value === undefined) continue;
    sets.push(`${column} = ?`);
    args.push(value);
  }
  if (!sets.length) return;
  await db.prepare(`UPDATE xm_post SET ${sets.join(', ')} WHERE id = ?`).bind(...args, Number(id)).run();
}

export async function setPostStatus(db, id, status) {
  await db.prepare('UPDATE xm_post SET status = ? WHERE id = ?').bind(status, Number(id)).run();
  await clearTagCaches(db);
}

/** Forget cached tag counts and related-tag lists; the next reads rebuild them. */
export async function clearTagCaches(db) {
  try {
    // A key range, not LIKE, so the primary key index is used.
    await db
      .prepare("DELETE FROM xm_state WHERE key = 'tags_used' OR (key >= 'related:' AND key < 'related;')")
      .run();
  } catch (err) {
    if (!missingTable(err)) throw err;
  }
}

/* ---- members ------------------------------------------------------------ */

export async function getProfile(db, personId) {
  return db.prepare('SELECT person_id, handle FROM xm_profile WHERE person_id = ?').bind(personId).first();
}

/** Set or change a handle. Returns { ok } or { error: 'taken' }. */
export async function setHandle(db, personId, handle) {
  const owner = await db.prepare('SELECT person_id FROM xm_profile WHERE handle = ?').bind(handle).first();
  if (owner && owner.person_id !== personId) return { error: 'taken' };
  await db
    .prepare(
      'INSERT INTO xm_profile (person_id, handle) VALUES (?, ?) ON CONFLICT (person_id) DO UPDATE SET handle = excluded.handle'
    )
    .bind(personId, handle)
    .run();
  return { ok: true };
}

export async function favoriteIds(db, personId) {
  const { results } = await db.prepare('SELECT post_id FROM xm_favorite WHERE person_id = ?').bind(personId).all();
  return results.map((r) => r.post_id);
}

export async function toggleFavorite(db, personId, postId) {
  const existing = await db
    .prepare('SELECT 1 AS x FROM xm_favorite WHERE person_id = ? AND post_id = ?')
    .bind(personId, postId)
    .first();
  if (existing) {
    await db.prepare('DELETE FROM xm_favorite WHERE person_id = ? AND post_id = ?').bind(personId, postId).run();
  } else {
    await db.prepare('INSERT OR IGNORE INTO xm_favorite (person_id, post_id) VALUES (?, ?)').bind(personId, postId).run();
  }
  const count = await db.prepare('SELECT COUNT(*) AS n FROM xm_favorite WHERE post_id = ?').bind(postId).first();
  return { favorited: !existing, count: count.n };
}

export async function listFavoritePosts(db, personId) {
  const { results } = await db
    .prepare(
      `SELECT ${POST_COLUMNS} FROM xm_favorite f JOIN xm_post p ON p.id = f.post_id
        WHERE f.person_id = ? AND p.status = 'published' ORDER BY f.created_at DESC LIMIT 500`
    )
    .bind(personId)
    .all();
  return results.map(shapePost);
}

export async function listComments(db, postId) {
  const { results } = await db
    .prepare(
      `SELECT c.id, c.person_id, c.body, c.created_at, COALESCE(pr.handle, 'member') AS handle
         FROM xm_comment c LEFT JOIN xm_profile pr ON pr.person_id = c.person_id
        WHERE c.post_id = ? AND c.status = 'visible' ORDER BY c.id ASC LIMIT 500`
    )
    .bind(postId)
    .all();
  return results;
}

export async function recentCommentCount(db, personId, sinceIso) {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM xm_comment WHERE person_id = ? AND created_at > ?')
    .bind(personId, sinceIso)
    .first();
  return row.n;
}

export async function addComment(db, { postId, personId, body }) {
  const result = await db
    .prepare('INSERT INTO xm_comment (post_id, person_id, body) VALUES (?, ?, ?)')
    .bind(postId, personId, body)
    .run();
  return db
    .prepare(
      `SELECT c.id, c.person_id, c.body, c.created_at, COALESCE(pr.handle, 'member') AS handle
         FROM xm_comment c LEFT JOIN xm_profile pr ON pr.person_id = c.person_id WHERE c.id = ?`
    )
    .bind(result.meta.last_row_id)
    .first();
}

export async function getComment(db, id) {
  return db.prepare('SELECT id, post_id, person_id, status FROM xm_comment WHERE id = ?').bind(Number(id)).first();
}

export async function deleteComment(db, id) {
  await db.prepare("UPDATE xm_comment SET status = 'deleted' WHERE id = ?").bind(Number(id)).run();
}
