/**
 * The site's own JSON API, mounted at /api/site/* in front of engine9 core.
 *
 * Members are engine9 people. The browser logs in with @engine9/id, core's
 * POST /api/auth/login turns the Identity Token into a Core Session, and
 * @engine9/id sends that session on every call as X-Engine9-Session. Here we
 * only check its HMAC (verifySession), so no call reaches the identity
 * provider. Because the session travels in a header, not a cookie, these
 * routes are not exposed to cross-site request forgery.
 */
import * as data from '../lib/db.js';
import * as tags from '../lib/tags.js';
import { setImagesVisible } from '../lib/media.js';
import * as rewrites from '../ingest/rewrite.js';
import * as redescribe from '../ingest/redescribe.js';
import * as finder from '../ingest/sources.js';
import * as sources from '../lib/sources.js';
import * as consolidate from '../ingest/consolidate.js';
import * as examples from '../ingest/examples.js';
import * as analytics from '../lib/analytics.js';
import { handleContact } from '../lib/contact.js';
import { usageReport } from '../lib/usage.js';
import { decideDuplicate, listDuplicates, unhashedCount } from '../lib/dupes.js';
import { collectAlerts, recordJobRun, retryStuckFiles, summarize } from '../lib/alerts.js';
import { MAX_CLEAN, MAX_RAW, sanitizeHtml, savePage } from '../lib/pages.js';
import { deleteNews, isNewsSlug, normalizeNews, saveNews } from '../lib/news.js';
import * as listings from '../lib/listings/listing.js';
import { CLUE_TOOL, cluePrompt, toListing } from '../lib/listings/clues.js';
import { callTool, modelFor } from '../ingest/claude.js';
import { loadPrompts } from '../lib/prompts.js';
import { usageRecorder } from '../lib/usage.js';
import { ALT_TEXT_MAX, json, safeEqual } from '../lib/util.js';
import { clearAdminCookie, setAdminCookie } from '../lib/adminCookie.js';
import { postCard } from './render.js';

const HANDLE_RE = /^[a-z0-9_]{3,24}$/i;
const COMMENT_MAX = 1000;
const COMMENTS_PER_10_MIN = 10;

export function adminEmails(env) {
  return String(env.ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

/** The session on the request, plus why there isn't one (for the 401 reason). */
function sessionFrom(request, deps) {
  if (deps.loginEnabled === false) return { session: null, reason: 'login_disabled' };
  const token = request.headers.get('x-engine9-session');
  if (!token) return { session: null, reason: 'no_session' };
  const session = deps.verifySession(token);
  if (!session || !Number.isInteger(session.personId)) return { session: null, reason: 'invalid_session' };
  return { session, reason: null };
}

const SESSION_ERRORS = {
  login_disabled: 'Login is not enabled on the server: the SESSION_SECRET secret is missing.',
  no_session: 'Log in first.',
  invalid_session: 'Your session has expired or is no longer valid. Log in again.'
};

/** Identity Level the engine9 admin role requires (core's STANDARD_ROLES): a recent Google sign-in. */
export const ADMIN_MIN_LEVEL = 3;

/**
 * Admin = the account's engine9 `admin` role (granted with
 * `npx e9core segment add --url … --segment admin --email …`) at Identity
 * Level 3 or above, or a verified email listed in ADMIN_EMAILS.
 */
export function adminStatus(session, env, deps = {}) {
  if (!session) return { isAdmin: false, hasRole: false };
  const hasRole = !!deps.adminRoleId && Array.isArray(session.roles) && session.roles.includes(deps.adminRoleId);
  const levelOk = (Number(session.level) || 0) >= ADMIN_MIN_LEVEL;
  const byEmail = !!session.email && adminEmails(env).includes(String(session.email).toLowerCase());
  return { isAdmin: (hasRole && levelOk) || byEmail, hasRole, levelOk };
}

function hasAdminKey(request, env) {
  const header = request.headers.get('authorization') || '';
  const key = header.startsWith('Bearer ') ? header.slice(7).trim() : request.headers.get('x-admin-key');
  return !!env.E9_ADMIN_API_KEY && !!key && safeEqual(key, env.E9_ADMIN_API_KEY);
}

/**
 * The weekly News job's key (NEWS_PUBLISH_KEY, a Worker secret). It can only
 * publish or remove News posts, so the GitHub Action that posts them never
 * holds the full admin key.
 */
function hasNewsKey(request, env) {
  const header = request.headers.get('authorization') || '';
  const key = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  return !!env.NEWS_PUBLISH_KEY && !!key && safeEqual(key, env.NEWS_PUBLISH_KEY);
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

/**
 * @param {Request} request
 * @param {object} env  Worker env (DB, ADMIN_EMAILS, E9_ADMIN_API_KEY, ...)
 * @param {object} deps { verifySession(token) -> session|null, runIngest(env) -> summary, runTagUpkeep(env) -> summary }
 * @returns {Promise<Response|null>} null when the path is not a site route
 */
export async function handleSiteApi(request, env, deps) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/site/, '') || '/';
  const method = request.method.toUpperCase();
  const db = env.DB;
  const { session, reason: sessionReason } = sessionFrom(request, deps);
  const admin = adminStatus(session, env, deps);
  const isAdmin = admin.isAdmin;
  const needSession = () => json(401, { error: SESSION_ERRORS[sessionReason] || 'Log in first.', reason: sessionReason });

  // Every /api/site/admin/... call needs an admin session or the admin key, checked here once so a
  // new route can't go out unguarded. The routes below still check too. The News job's narrower
  // key opens only the News routes.
  if (path === '/admin' || path.startsWith('/admin/')) {
    const newsRoute = /^\/admin\/news(?:\/[^/]+)?$/.test(path);
    if (!isAdmin && !hasAdminKey(request, env) && !(newsRoute && hasNewsKey(request, env))) {
      return json(403, { error: 'Admins only.' }, { 'cache-control': 'no-store' });
    }
  }

  // POST /api/site/logout — forget the admin pages' cookie (the browser can't, it's HttpOnly).
  if (method === 'POST' && path === '/logout') {
    return json(200, { ok: true }, { 'set-cookie': clearAdminCookie(request), 'cache-control': 'no-store' });
  }

  // GET /api/site/posts?before=<id>&tag=<tag>  — the infinite-scroll feed.
  if (method === 'GET' && path === '/posts') {
    const tag = url.searchParams.get('tag') || null;
    const { posts, next } = await data.listPosts(db, { before: url.searchParams.get('before'), tag });
    return json(200, { html: posts.map((p) => postCard(p)).join(''), next, count: posts.length }, {
      'cache-control': 'public, max-age=60'
    });
  }

  // GET /api/site/me — who is logged in, their handle, favorites and admin status.
  if (method === 'GET' && path === '/me') {
    if (!session) return needSession();
    // Keep the admin's own visits out of the stats (see markAdminVisitor).
    if (isAdmin) await analytics.markAdminVisitor(env, request);
    const profile = await data.getProfile(db, session.personId);
    let adminNote = null;
    if (admin.hasRole && !admin.levelOk) {
      adminNote = 'You have the admin role, but admin tools need a recent Google sign-in (Identity Level 3). Log out and log in with Google.';
    }
    return json(200, {
      personId: session.personId,
      handle: profile?.handle || null,
      level: session.level ?? null,
      isAdmin,
      adminNote,
      favorites: await data.favoriteIds(db, session.personId)
    }, {
      // Admins get the cookie that lets the server send /admin/... pages (src/lib/adminCookie.js); anyone else loses it.
      'set-cookie': isAdmin ? setAdminCookie(request, request.headers.get('x-engine9-session')) : clearAdminCookie(request),
      'cache-control': 'no-store'
    });
  }

  // POST /api/site/profile { handle }
  if (method === 'POST' && path === '/profile') {
    if (!session) return needSession();
    const handle = String((await readJson(request)).handle || '').trim();
    if (!HANDLE_RE.test(handle)) {
      return json(400, { error: 'Handles are 3-24 letters, numbers or underscores.' });
    }
    const result = await data.setHandle(db, session.personId, handle);
    if (result.error === 'taken') return json(409, { error: 'That handle is taken. Try another.' });
    return json(200, { handle });
  }

  // GET /api/site/favorites — the member's saved posts as grid cards.
  if (method === 'GET' && path === '/favorites') {
    if (!session) return needSession();
    const posts = await data.listFavoritePosts(db, session.personId);
    return json(200, { html: posts.map((p) => postCard(p)).join(''), count: posts.length });
  }

  // POST /api/site/favorites { post_id } — toggles.
  if (method === 'POST' && path === '/favorites') {
    if (!session) return needSession();
    const postId = Number((await readJson(request)).post_id);
    const post = Number.isInteger(postId) ? await data.getPostById(db, postId) : null;
    if (!post || post.status !== 'published') return json(404, { error: 'No such post.' });
    return json(200, await data.toggleFavorite(db, session.personId, postId));
  }

  // GET /api/site/comments?post_id=
  if (method === 'GET' && path === '/comments') {
    const postId = Number(url.searchParams.get('post_id'));
    if (!Number.isInteger(postId)) return json(400, { error: 'post_id is required' });
    const comments = await data.listComments(db, postId);
    return json(200, {
      comments: comments.map((c) => ({
        id: c.id,
        handle: c.handle,
        body: c.body,
        created_at: c.created_at,
        mine: session ? c.person_id === session.personId : false
      }))
    });
  }

  // POST /api/site/comments { post_id, body }
  if (method === 'POST' && path === '/comments') {
    if (!session) return needSession();
    const profile = await data.getProfile(db, session.personId);
    if (!profile) return json(409, { error: 'Pick a handle before commenting.', needsHandle: true });
    const input = await readJson(request);
    const postId = Number(input.post_id);
    const body = String(input.body || '').replace(/\r\n/g, '\n').trim();
    if (!body) return json(400, { error: 'Write something first.' });
    if (body.length > COMMENT_MAX) return json(400, { error: `Comments are limited to ${COMMENT_MAX} characters.` });
    const post = Number.isInteger(postId) ? await data.getPostById(db, postId) : null;
    if (!post || post.status !== 'published') return json(404, { error: 'No such post.' });
    const since = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    if ((await data.recentCommentCount(db, session.personId, since)) >= COMMENTS_PER_10_MIN) {
      return json(429, { error: 'Slow down a little — try again in a few minutes.' });
    }
    const comment = await data.addComment(db, { postId, personId: session.personId, body });
    return json(201, { comment: { id: comment.id, handle: comment.handle, body: comment.body, created_at: comment.created_at, mine: true } });
  }

  // DELETE /api/site/comments/:id — the author or an admin.
  const commentMatch = path.match(/^\/comments\/(\d+)$/);
  if (method === 'DELETE' && commentMatch) {
    if (!session) return needSession();
    const comment = await data.getComment(db, commentMatch[1]);
    if (!comment || comment.status !== 'visible') return json(404, { error: 'No such comment.' });
    if (comment.person_id !== session.personId && !isAdmin) return json(403, { error: 'Not your comment.' });
    await data.deleteComment(db, comment.id);
    return json(200, { deleted: true });
  }

  // GET /api/site/admin/posts/:id — the editable fields of any post (hidden ones too).
  const editMatch = path.match(/^\/admin\/posts\/(\d+)(\/edit)?$/);
  if (method === 'GET' && editMatch && !editMatch[2]) {
    if (!isAdmin && !hasAdminKey(request, env)) return json(403, { error: 'Admins only.' });
    const post = await data.getPostById(db, editMatch[1]);
    if (!post) return json(404, { error: 'No such post.' });
    return json(200, {
      id: post.id,
      slug: post.slug,
      status: post.status,
      title: post.title,
      description: post.description,
      alt_text: post.alt_text,
      tags: await tags.tagDetails(db, post.tags),
      source: await sources.postSource(db, post.id),
      known_sources: (await sources.listSources(db)).map((s) => ({ name: s.name, person_name: s.person_name, kind: s.kind, url: s.url }))
    });
  }

  // POST /api/site/admin/posts/:id/edit { title?, description?, alt_text?, tags? }
  // tags = labels or slugs; existing tags are matched, new ones are created.
  if (method === 'POST' && editMatch && editMatch[2]) {
    if (!isAdmin && !hasAdminKey(request, env)) return json(403, { error: 'Admins only.' });
    const post = await data.getPostById(db, editMatch[1]);
    if (!post) return json(404, { error: 'No such post.' });
    const input = await readJson(request);
    const clean = (v) => (v === undefined ? undefined : String(v ?? '').replace(/\s+/g, ' ').trim());
    const fields = { title: clean(input.title), description: clean(input.description), alt_text: clean(input.alt_text) };
    // source: null or { name: "" } removes the credit; { name, kind, person_name?, url? } sets it (creating or updating that source).
    let source;
    if (input.source !== undefined) {
      const raw = input.source || {};
      const name = String(raw.name ?? '').replace(/\s+/g, ' ').trim();
      if (name.length > 120) return json(400, { error: 'Source names are limited to 120 characters.', field: 'source_name' });
      const typed = String(raw.url ?? '').trim();
      const url = typed ? sources.cleanUrl(typed) : null;
      const kind = sources.normalizeKind(raw.kind);
      if (name && typed && !url) return json(400, { error: 'Use an https link to their own site: not a social media profile, a meme maker, a reposting site, a store or X.', field: 'source_url' });
      if (name && kind === 'historical' && url && !sources.isWikipediaArticle(url)) {
        return json(400, { error: 'Historical figures link to their English Wikipedia article.', field: 'source_url' });
      }
      source = name ? { name, kind, url, person_name: String(raw.person_name ?? '').trim() || null } : null;
    }
    const limits = { title: [1, 120], description: [0, 300], alt_text: [1, ALT_TEXT_MAX] };
    for (const [key, [min, max]] of Object.entries(limits)) {
      const v = fields[key];
      if (v === undefined) continue;
      if (v.length < min) return json(400, { error: `${key.replace('_', ' ')} can't be empty.`, field: key });
      if (v.length > max) return json(400, { error: `${key.replace('_', ' ')} is limited to ${max} characters.`, field: key });
    }
    await data.updatePostText(db, post.id, fields);
    if (fields.title !== undefined || fields.description !== undefined) await rewrites.markHandEdited(db, post.id);
    let tagResult = null;
    if (input.tags !== undefined) {
      if (!Array.isArray(input.tags)) return json(400, { error: 'tags must be a list', field: 'tags' });
      if (input.tags.length > 12) return json(400, { error: 'At most 12 tags.', field: 'tags' });
      tagResult = await tags.setPostTags(db, post.id, input.tags);
    }
    if (source !== undefined) {
      try {
        const current = await sources.postSource(db, post.id);
        const same =
          (!current && !source) ||
          (current && source && current.name.toLowerCase() === source.name.toLowerCase() && current.kind === source.kind && (current.url || null) === source.url && (current.person_name || null) === source.person_name);
        if (!same) {
          await sources.setPostSource(db, post.id, source ? await sources.saveSource(db, source) : null);
          await finder.markSourceManual(db, post.id);
        }
      } catch (err) {
        if (/no such table/i.test(err?.message || '')) return json(500, { error: 'The source tables are missing. Run npm run db:migrate:remote, then try again.' });
        throw err;
      }
    }
    await tags.invalidateTagCounts(db);
    const updated = await data.getPostById(db, post.id);
    return json(200, {
      id: updated.id,
      slug: updated.slug,
      title: updated.title,
      description: updated.description,
      alt_text: updated.alt_text,
      tags: await tags.tagDetails(db, updated.tags),
      source: await sources.postSource(db, updated.id),
      created_tags: tagResult?.created.map((t) => t.tag) || []
    });
  }

  /* ---- cut-off image descriptions (src/ingest/redescribe.js, run by scripts/redescribe.js) ---- */
  // GET  /api/site/admin/redescribe                    — how many are cut off, and roughly what redoing them takes.
  // POST /api/site/admin/redescribe?limit=5&before=id  — redo one batch, newest first. Pass back `next` to go on.
  if (path === '/admin/redescribe') {
    if (!isAdmin && !hasAdminKey(request, env)) return json(403, { error: 'Admins only.' });
    if (method === 'GET') return json(200, await redescribe.redescribeEstimate(db));
    if (method === 'POST') {
      try {
        return json(
          200,
          await redescribe.redescribeBatch(env, {
            limit: Number(url.searchParams.get('limit')) || undefined,
            before: Number(url.searchParams.get('before')) || undefined,
            ...(deps.redescribe ? { describe: deps.redescribe } : {})
          })
        );
      } catch (err) {
        return json(500, { error: err?.message || String(err) });
      }
    }
  }

  /* ---- voice rewrites (src/ingest/rewrite.js, reviewed at /admin/rewrites) ---- */
  if (path.startsWith('/admin/rewrites')) {
    if (!isAdmin && !hasAdminKey(request, env)) return json(403, { error: 'Admins only.' });

    // GET /api/site/admin/rewrites — proposals waiting for review, plus progress counts.
    if (method === 'GET' && path === '/admin/rewrites') {
      return json(200, {
        proposals: await rewrites.listProposals(db),
        failures: await rewrites.listFailures(db),
        counts: await rewrites.rewriteCounts(db)
      });
    }
    // POST /api/site/admin/rewrites/generate?limit=5[&retry_failed=1|&manual=1|&repeats=1] — ask Claude for more proposals
    // (manual=1: for memes edited by hand, which are otherwise skipped; repeats=1: memes leaning on worn-out
    // motifs from src/voice.js, even ones already rewritten; nothing changes until applied).
    if (method === 'POST' && path === '/admin/rewrites/generate') {
      try {
        return json(
          200,
          await rewrites.generateRewrites(env, {
            limit: Number(url.searchParams.get('limit')) || 5,
            retryFailed: url.searchParams.get('retry_failed') === '1',
            manual: url.searchParams.get('manual') === '1',
            repeats: url.searchParams.get('repeats') === '1',
            ...(deps.rewrite ? { rewrite: deps.rewrite } : {})
          })
        );
      } catch (err) {
        return json(500, { error: err?.message || String(err) });
      }
    }
    // POST /api/site/admin/rewrites/decide { apply: [{post_id, title?, description?}], skip: [post_id] }
    if (method === 'POST' && path === '/admin/rewrites/decide') {
      const input = await readJson(request);
      const apply = Array.isArray(input.apply) ? input.apply.slice(0, 100) : [];
      const skip = Array.isArray(input.skip) ? input.skip.slice(0, 100) : [];
      return json(200, { ...(await rewrites.decideRewrites(db, { apply, skip })), counts: await rewrites.rewriteCounts(db) });
    }
    return json(404, { error: 'Not found' });
  }

  /* ---- source links (src/ingest/sources.js, reviewed at /admin/sources) ---- */
  if (path.startsWith('/admin/sources')) {
    if (!isAdmin && !hasAdminKey(request, env)) return json(403, { error: 'Admins only.' });
    try {
      // GET /api/site/admin/sources — lookups waiting for review, failures, counts and the registry.
      if (method === 'GET' && path === '/admin/sources') {
        return json(200, {
          proposals: await finder.listSourceProposals(db),
          failures: await finder.listSourceFailures(db),
          ruled_out: await finder.listRuledOut(db),
          counts: await finder.sourceCounts(db),
          registry: await sources.listSources(db),
          kinds: sources.KINDS
        });
      }
      // POST /api/site/admin/sources/scan?limit=10 — look for makers in memes not checked yet (alt text, then the image).
      if (method === 'POST' && path === '/admin/sources/scan') {
        const scanned = await finder.scanSources(env, { limit: Number(url.searchParams.get('limit')) || finder.SCAN_BATCH_MAX, ...(deps.detectSource ? { detect: deps.detectSource } : {}) });
        return json(200, { ...scanned, counts: await finder.sourceCounts(db) });
      }
      // POST /api/site/admin/sources/resolve?limit=3[&retry_failed=1] — look up waiting names now instead of after the next ingest.
      if (method === 'POST' && path === '/admin/sources/resolve') {
        const result = await finder.resolvePending(env, {
          limit: Number(url.searchParams.get('limit')) || 3,
          retryFailed: url.searchParams.get('retry_failed') === '1',
          ...(deps.resolveSource ? { resolve: deps.resolveSource } : {}),
          ...(deps.checkUrl ? { check: deps.checkUrl } : {})
        });
        return json(200, { ...result, counts: await finder.sourceCounts(db) });
      }
      // POST /api/site/admin/sources/recheck?limit=3 — bring earlier credits in line with the current rules now.
      if (method === 'POST' && path === '/admin/sources/recheck') {
        const result = await finder.auditSources(env, {
          limit: Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 3, finder.RESOLVE_BATCH_MAX)),
          ...(deps.resolveSource ? { resolve: deps.resolveSource } : {}),
          ...(deps.checkUrl ? { check: deps.checkUrl } : {})
        });
        return json(200, { ...result, counts: await finder.sourceCounts(db) });
      }
      // POST /api/site/admin/sources/relookup { name_key } — a name ruled out before gets a fresh lookup after the next Drive check.
      if (method === 'POST' && path === '/admin/sources/relookup') {
        const input = await readJson(request);
        const n = await finder.lookUpAgain(db, input.name_key);
        return n ? json(200, { relookup: n, counts: await finder.sourceCounts(db) }) : json(404, { error: 'No ruled-out memes with that name.' });
      }
      // POST /api/site/admin/sources/decide { apply: [{ post_id, name?, person_name?, kind?, url? }], skip: [post_id] }
      if (method === 'POST' && path === '/admin/sources/decide') {
        const input = await readJson(request);
        const apply = Array.isArray(input.apply) ? input.apply.slice(0, 100) : [];
        const skip = Array.isArray(input.skip) ? input.skip.slice(0, 100) : [];
        return json(200, { ...(await finder.decideSources(db, { apply, skip })), counts: await finder.sourceCounts(db) });
      }
      // POST /api/site/admin/sources/registry/:id { name?, person_name?, kind?, url? } — fix a known source.
      // DELETE /api/site/admin/sources/registry/:id — forget it; its memes lose their credit.
      const regMatch = path.match(/^\/admin\/sources\/registry\/(\d+)$/);
      if (regMatch && method === 'POST') {
        const result = await sources.updateSource(db, regMatch[1], await readJson(request));
        return result.error ? json(result.status, { error: result.error }) : json(200, result.source);
      }
      if (regMatch && method === 'DELETE') {
        return (await sources.deleteSource(db, regMatch[1])) ? json(200, { deleted: Number(regMatch[1]) }) : json(404, { error: 'No such source.' });
      }
    } catch (err) {
      return json(500, { error: /no such table/i.test(err?.message || '') ? 'The source tables are missing. Run npm run db:migrate:remote, then try again.' : err?.message || String(err) });
    }
    return json(404, { error: 'Not found' });
  }

  // POST /api/site/admin/posts/:id { status: "hidden" | "published" }
  const postMatch = path.match(/^\/admin\/posts\/(\d+)$/);
  if (method === 'POST' && postMatch) {
    if (!isAdmin && !hasAdminKey(request, env)) return json(403, { error: 'Admins only.' });
    const status = (await readJson(request)).status;
    if (!['hidden', 'published'].includes(status)) return json(400, { error: 'status must be hidden or published' });
    const post = await data.getPostById(db, postMatch[1]);
    if (!post) return json(404, { error: 'No such post.' });
    await data.setPostStatus(db, post.id, status);
    if (env.MEDIA) await setImagesVisible(env.MEDIA, post, status === 'published');
    return json(200, { id: Number(postMatch[1]), status });
  }

  // POST /api/site/admin/pages/about { html } — saves the About page the admin wrote in the editor.
  if (method === 'POST' && path === '/admin/pages/about') {
    if (!isAdmin && !hasAdminKey(request, env)) return json(403, { error: 'Admins only.' });
    const raw = String((await readJson(request)).html ?? '');
    if (raw.length > MAX_RAW) return json(413, { error: 'That page is too long.' });
    const clean = sanitizeHtml(raw);
    if (clean.length > MAX_CLEAN) return json(413, { error: `That page is too long. The limit is ${MAX_CLEAN} characters including formatting.` });
    try {
      await savePage(db, 'about', clean);
    } catch (err) {
      return json(500, { error: /no such table/i.test(err?.message || '') ? 'The pages table is missing. Run npm run db:migrate:remote, then try again.' : 'Could not save the page.' });
    }
    return json(200, { html: clean });
  }

  /* ---- News (src/lib/news.js; written weekly from content/news/) ---- */
  // POST /api/site/admin/news { slug, title, description, summary[], items[], week_start, week_end } — create or replace a week.
  // DELETE /api/site/admin/news/:slug — take a week down.
  const newsMatch = path.match(/^\/admin\/news(?:\/([^/]+))?$/);
  if (newsMatch) {
    if (!isAdmin && !hasAdminKey(request, env) && !hasNewsKey(request, env)) return json(403, { error: 'Admins only.' });
    try {
      if (method === 'POST' && !newsMatch[1]) {
        const result = normalizeNews(await readJson(request));
        if (result.error) return json(400, { error: result.error });
        await saveNews(db, result.news);
        return json(200, { slug: result.news.slug, items: result.news.items.length, url: `/news/${result.news.slug}` });
      }
      if (method === 'DELETE' && newsMatch[1]) {
        if (!isNewsSlug(newsMatch[1])) return json(400, { error: 'Not a News post address.' });
        return (await deleteNews(db, newsMatch[1])) ? json(200, { deleted: newsMatch[1] }) : json(404, { error: 'No such post.' });
      }
    } catch (err) {
      return json(500, { error: /no such table/i.test(err?.message || '') ? 'The News table is missing. Run npm run db:migrate:remote, then try again.' : 'Could not save the post.' });
    }
    return json(405, { error: 'Use POST to publish or DELETE to remove.' });
  }

  /* ---- The Listings: the daily crossword (src/lib/listings/) ---- */
  // Players: the answers stay here; the browser asks to check, reveal or finish.
  //   GET  /api/site/listings/grid?date=YYYY-MM-DD        the grid and voice clues (no answers)
  //   GET  /api/site/listings/straight?date=&num=&dir=     one straight clue
  //   POST /api/site/listings/check  { date, num, dir, letters }   -> { wrong: [indexes] }
  //   POST /api/site/listings/reveal { date, num, dir, index? }    -> one letter, or the word
  //   POST /api/site/listings/finish { date, grid: rows, stats, giveUp? } -> { solved, wrong } or the end card
  //   GET  /api/site/listings/me                           a member's streak and totals
  //   GET  /api/site/listings/bonus?date=                  a special's 3x3 bonus (shape and clues)
  //   POST /api/site/listings/bonus { date, grid, giveUp? }  -> { solved, wrong: [[r, c]] }, and the answers when done
  // A date is today's game date (midnight-to-midnight Eastern); members may also open any past date.
  if (path.startsWith('/listings/')) {
    try {
      // Off the air: only admins can play (to try grids out).
      if (!isAdmin && !(await listings.isEnabled(db))) return json(404, { error: 'The Listings is off the air.', off: true });
      if (method === 'GET' && path === '/listings/me') {
        if (!session) return needSession();
        return json(200, await listings.memberStats(db, session.personId, listings.gameDate()));
      }
      const body = method === 'POST' ? await readJson(request) : {};
      const date = method === 'POST' ? body.date : url.searchParams.get('date');
      const past = listings.isDate(date) && date < listings.gameDate();
      if (!listings.allowedDate(date) && !(past && (session || isAdmin))) {
        return json(400, { error: listings.isDate(date) && past ? 'Log in to play past grids.' : 'Ask for today\'s date (YYYY-MM-DD).' });
      }
      const row = await listings.getByDate(db, date);
      if (!row) return json(404, { error: 'No grid for that day yet.' });
      const q = method === 'POST' ? body : Object.fromEntries(url.searchParams);
      // Each answer below also counts toward the play stats on /admin/stats.
      const count = (action, seconds = 0) => analytics.recordGame(env, request, date, action, seconds);
      if (method === 'GET' && path === '/listings/grid') {
        await count('open');
        return json(200, listings.publicView(row), { 'cache-control': 'private, max-age=300' });
      }
      if (method === 'GET' && path === '/listings/straight') {
        const clue = listings.straightClue(row, q.num, q.dir);
        if (!clue) return json(404, { error: 'No such clue.' });
        await count('straight');
        return json(200, { clue }, { 'cache-control': 'private, max-age=300' });
      }
      if (method === 'POST' && path === '/listings/check') {
        const result = listings.checkWord(row, q.num, q.dir, q.letters);
        if (!result) return json(404, { error: 'No such clue.' });
        await count('check');
        return json(200, result);
      }
      if (method === 'POST' && path === '/listings/reveal') {
        const result = listings.reveal(row, q.num, q.dir, q.index);
        if (!result) return json(404, { error: 'No such clue or square.' });
        await count(result.letters ? 'eject' : 'rewind');
        return json(200, result);
      }
      // A special's bonus grid: its shape and clues, then one check of the whole thing.
      if (method === 'GET' && path === '/listings/bonus') {
        const view = listings.bonusView(row);
        if (!view) return json(404, { error: 'No bonus grid today.' });
        return json(200, view, { 'cache-control': 'private, max-age=300' });
      }
      if (method === 'POST' && path === '/listings/bonus') {
        const result = listings.checkBonus(row, body.grid, { giveUp: body.giveUp === true });
        if (!result) return json(404, { error: 'No bonus grid today.' });
        if (result.solved) await count('bonus');
        return json(200, result);
      }
      if (method === 'POST' && path === '/listings/finish') {
        const giveUp = body.giveUp === true;
        // resend: a guest who solved, then logged in, saving the win. Already counted.
        const resend = body.resend === true;
        const result = listings.checkGrid(row, body.grid);
        if (!result.solved && !giveUp) {
          if (!resend) await count('wrong');
          return json(200, result);
        }
        if (session) await listings.recordPlay(db, session.personId, row.id, body.stats, result.solved);
        if (!resend) await count(result.solved ? 'solved' : 'gave_up', body.stats?.seconds);
        // Links to memes about each grid word, looked up once a week per grid. If that fails, no links.
        const card = await listings.refreshMemeLinks(db, row).catch(() => row);
        return json(200, { ...result, ...listings.endCard(card) });
      }
    } catch (err) {
      return json(500, { error: /no such table/i.test(err?.message || '') ? 'The Listings tables are missing. Run npm run db:migrate:remote, then try again.' : 'Something went wrong with the grid.' });
    }
    return json(404, { error: 'Not found' });
  }

  // Review (admins, or the admin key for scripts/listings.js):
  //   GET  /api/site/admin/listings                 proposed, scheduled and spare grids
  //   POST /api/site/admin/listings { listings: [grid, ...] }  add grids as proposed
  //   POST /api/site/admin/listings/:id { status?, air_date?, title?, clues? }  review decisions
  //   POST /api/site/admin/listings/switch { enabled: true|false }  turn the game on or off
  //   GET  /api/site/admin/listings/words[?special=id]   the two word lists (from R2), for filling grids in the browser
  //   POST /api/site/admin/listings/draft { pattern, rows, words, special?, bonus? }  a filled grid: Claude writes its clues,
  //        it's checked and saved as proposed
  if (path === '/admin/listings' || path === '/admin/listings/switch' || path === '/admin/listings/words' || path === '/admin/listings/draft' || /^\/admin\/listings\/\d+$/.test(path)) {
    if (!isAdmin && !hasAdminKey(request, env)) return json(403, { error: 'Admins only.' });
    try {
      if (path === '/admin/listings/words') {
        if (method !== 'GET') return json(405, { error: 'Use GET.' });
        // ?special=christmas: that special's theme words in place of the grid words.
        const specialId = url.searchParams.get('special');
        const special = specialId ? listings.specialById(specialId) : null;
        if (specialId && !special) return json(404, { error: `No special called ${specialId}.` });
        const [grid, everyday] = await Promise.all([env.MEDIA?.get(special ? special.list : listings.WORD_LIST_KEYS.grid), env.MEDIA?.get(listings.WORD_LIST_KEYS.everyday)]);
        if (!grid || !everyday) {
          return json(404, { error: `The ${special ? `${special.dayName} word list isn't` : "word lists aren't"} on the site yet. Run npm run voice:publish (it uploads them with the voice), then try again.` });
        }
        return json(200, { grid: await grid.text(), everyday: await everyday.text() }, { 'cache-control': 'private, max-age=600' });
      }
      if (path === '/admin/listings/draft') {
        if (method !== 'POST') return json(405, { error: 'Use POST.' });
        const checked = listings.checkDraftFill(await readJson(request));
        if (checked.error) return json(400, { error: checked.error });
        const { fill } = checked;
        const prompts = await loadPrompts(db);
        // One Claude call per grid; a reply that leaves out a clue gets one more try.
        const clue = async (grid) => {
          const { system, content, words } = cluePrompt(grid, prompts.voice);
          let last = null;
          for (let attempt = 1; attempt <= 2; attempt++) {
            const drafted = await callTool({
              apiKey: env.ANTHROPIC_API_KEY,
              model: modelFor(env),
              system,
              content,
              tool: CLUE_TOOL,
              maxTokens: 3000,
              cache: true,
              onUsage: usageRecorder(db, 'listings-clues')
            });
            last = toListing(grid, drafted, words);
            const check = listings.normalizeListing(last);
            if (!check.error) return { draft: last };
            last = check.error;
          }
          return { error: last };
        };
        const main = await clue(fill);
        if (main.error) return json(502, { error: `Claude's clues didn't fit the grid: ${main.error}` });
        const input = { ...main.draft, theme: fill.special || null };
        if (fill.bonus) {
          // The bonus is a 3x3; its clues are checked as one when the whole grid is.
          const bonusFill = fill.bonus;
          const { system, content, words } = cluePrompt(bonusFill, prompts.voice, { special: fill.special, bonus: true });
          let bonus = null;
          let problem = null;
          for (let attempt = 1; attempt <= 2 && !bonus; attempt++) {
            const drafted = await callTool({
              apiKey: env.ANTHROPIC_API_KEY,
              model: modelFor(env),
              system,
              content,
              tool: CLUE_TOOL,
              maxTokens: 1500,
              cache: true,
              onUsage: usageRecorder(db, 'listings-clues')
            });
            const b = toListing(bonusFill, drafted, words);
            const result = listings.normalizeListing({ ...input, bonus: { pattern: b.pattern, solution: b.solution, clues: b.clues } });
            if (result.error) problem = result.error;
            else bonus = { pattern: b.pattern, solution: b.solution, clues: b.clues };
          }
          if (!bonus) return json(502, { error: `Claude's clues didn't fit the bonus grid: ${problem}` });
          input.bonus = bonus;
        }
        const { listing, error } = listings.normalizeListing(input);
        if (error) return json(502, { error: `Claude's clues didn't fit the grid: ${error}` });
        const notes = listings.lintClues(listing, prompts.wornOut);
        if (listing.bonus) notes.push(...listings.lintClues({ ...listing, ...listing.bonus, blurbs: {} }, prompts.wornOut).map((n) => `Bonus ${n}`));
        const id = await listings.saveProposed(db, listing, notes);
        return json(200, { id, title: listing.title, notes });
      }
      if (path === '/admin/listings/switch') {
        if (method !== 'POST') return json(405, { error: 'Use POST.' });
        const { enabled } = await readJson(request);
        if (typeof enabled !== 'boolean') return json(400, { error: 'enabled must be true or false.' });
        await listings.setEnabled(db, enabled);
        return json(200, { enabled });
      }
      const idMatch = path.match(/^\/admin\/listings\/(\d+)$/);
      if (method === 'GET' && !idMatch) {
        const today = listings.gameDate();
        listings.resetSwitchCache();
        return json(200, {
          enabled: await listings.isEnabled(db),
          schedule: await listings.schedule(db, today),
          // Past grids drop off the page; their grid words still count as used.
          listings: await listings.listForReview(db, { since: listings.addDays(today, -1) }),
          usedWords: await listings.usedGridWords(db),
          // The specials, for the draft panel: what they're called and the next day each airs.
          specials: Object.values(listings.SPECIALS).map((sp) => ({ id: sp.id, name: sp.name, dayName: sp.dayName, next: listings.nextAirDate(sp, today) }))
        });
      }
      if (method === 'POST' && !idMatch) {
        const body = await readJson(request);
        const items = Array.isArray(body.listings) ? body.listings : [body];
        const saved = [];
        const refused = [];
        for (const [i, item] of items.entries()) {
          const result = listings.normalizeListing(item);
          if (result.error) {
            refused.push({ index: i, error: result.error });
            continue;
          }
          const notes = [...(Array.isArray(item.notes) ? item.notes.map(String) : []), ...listings.lintClues(result.listing)];
          saved.push({ index: i, id: await listings.saveProposed(db, result.listing, notes), notes });
        }
        return json(refused.length && !saved.length ? 400 : 200, { saved, refused });
      }
      if (method === 'POST' && idMatch) {
        const result = await listings.updateListing(db, idMatch[1], await readJson(request));
        return result.error ? json(result.status, { error: result.error }) : json(200, { id: result.listing.id, status: result.listing.status, air_date: result.listing.air_date });
      }
    } catch (err) {
      return json(500, { error: /no such table/i.test(err?.message || '') ? 'The Listings tables are missing. Run npm run db:migrate:remote, then try again.' : err?.message || String(err) });
    }
    return json(405, { error: 'Use GET or POST.' });
  }

  // POST /api/site/contact { name, email, message, about?, token, website } — the contact form. No login.
  if (method === 'POST' && path === '/contact') {
    const result = await handleContact(env, request, await readJson(request), deps.contact);
    return json(result.status, result.body, { 'cache-control': 'no-store' });
  }

  // POST /api/site/track/view { path, referrer } — a page loaded in a browser. No cookie, no login.
  if (method === 'POST' && path === '/track/view') {
    const input = await readJson(request);
    const target = String(input.path || '').replace(/(.)\/$/, '$1');
    const kind = analytics.kindOfPath(target);
    if (kind) await analytics.recordView(env, request, kind, target, String(input.referrer || '').slice(0, 500));
    return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
  }

  // POST /api/site/track/news { path, link } — a press on an article link in a News post. No cookie, no login.
  if (method === 'POST' && path === '/track/news') {
    const input = await readJson(request);
    const target = String(input.path || '');
    const link = analytics.cleanLink(input.link);
    if (/^\/news\/\d{4}-\d{2}-\d{2}$/.test(target) && link) await analytics.recordNewsClick(env, request, target, link);
    return new Response(null, { status: 204 });
  }

  // POST /api/site/track/share { channel, path } — the share buttons ping this when pressed. No cookie, no login.
  if (method === 'POST' && path === '/track/share') {
    const input = await readJson(request);
    const target = String(input.path || '');
    if (analytics.SHARE_CHANNELS.includes(input.channel) && /^\/p\/[a-z0-9-]{1,100}$/.test(target)) {
      await analytics.recordShare(env, request, input.channel, target);
    }
    return new Response(null, { status: 204 });
  }

  // GET /api/site/admin/usage?days=30 — Claude tokens by job, for the stats page.
  if (method === 'GET' && path === '/admin/usage') {
    if (!isAdmin && !hasAdminKey(request, env)) return json(403, { error: 'Admins only.' });
    return json(200, await usageReport(db, { days: Number(url.searchParams.get('days')) || 30 }), { 'cache-control': 'no-store' });
  }

  // GET /api/site/admin/duplicates — new files held back because they look like memes the site already has.
  if (method === 'GET' && path === '/admin/duplicates') {
    if (!isAdmin && !hasAdminKey(request, env)) return json(403, { error: 'Admins only.' });
    const [items, unhashed] = await Promise.all([listDuplicates(db), unhashedCount(db)]);
    return json(200, { items, unhashed, lookAlikes: !!env.IMAGES }, { 'cache-control': 'no-store' });
  }

  // POST /api/site/admin/duplicates/decide { id, action: "add" | "skip" }
  if (method === 'POST' && path === '/admin/duplicates/decide') {
    if (!isAdmin && !hasAdminKey(request, env)) return json(403, { error: 'Admins only.' });
    const input = await readJson(request);
    if (typeof input.id !== 'string' || !['add', 'skip'].includes(input.action)) return json(400, { error: 'Send { id, action: "add" or "skip" }.' });
    if (!(await decideDuplicate(db, input.id, input.action))) return json(404, { error: 'That file is no longer waiting for a decision.' });
    return json(200, { ok: true });
  }

  // GET /api/site/admin/alerts — what needs attention, with troubleshooting steps.
  if (method === 'GET' && path === '/admin/alerts') {
    if (!isAdmin && !hasAdminKey(request, env)) return json(403, { error: 'Admins only.' });
    const alerts = await collectAlerts(env);
    return json(200, { alerts, counts: summarize(alerts), checkedAt: new Date().toISOString() }, { 'cache-control': 'no-store' });
  }

  // POST /api/site/admin/alerts/retry-stuck — put files the ingest gave up on back in the queue.
  if (method === 'POST' && path === '/admin/alerts/retry-stuck') {
    if (!isAdmin && !hasAdminKey(request, env)) return json(403, { error: 'Admins only.' });
    return json(200, { requeued: await retryStuckFiles(db) });
  }

  // GET /api/site/admin/stats?days=30 — numbers for /admin/stats.
  if (method === 'GET' && path === '/admin/stats') {
    if (!isAdmin && !hasAdminKey(request, env)) return json(403, { error: 'Admins only.' });
    if (!deps.runAnalytics && !analytics.analyticsConfigured(env)) {
      return json(200, {
        configured: false,
        missing: [!env.ANALYTICS && 'the ANALYTICS binding (redeploy)', !env.CF_ACCOUNT_ID && 'CF_ACCOUNT_ID', !env.CF_ANALYTICS_TOKEN && 'CF_ANALYTICS_TOKEN'].filter(Boolean)
      });
    }
    try {
      const days = Number(url.searchParams.get('days')) || 30;
      return json(200, await analytics.buildStats(env, { days, ...(deps.runAnalytics ? { run: deps.runAnalytics } : {}) }));
    } catch (err) {
      return json(500, { error: err?.message || String(err) });
    }
  }

  // POST /api/site/admin/ingest?limit=n — check Drive now instead of waiting for the cron.
  if (method === 'POST' && path === '/admin/ingest') {
    if (!isAdmin && !hasAdminKey(request, env)) return json(403, { error: 'Admins only.' });
    const limit = url.searchParams.get('limit');
    try {
      const result = await deps.runIngest(env, { limit: limit ? Number(limit) : undefined });
      await recordJobRun(db, 'ingest', { ok: true, summary: { listed: result.listed ?? 0, created: result.created?.length || 0, failed: result.failed?.length || 0, pending: result.pending || 0, removed: result.removed || 0 } });
      return json(200, result);
    } catch (err) {
      await recordJobRun(db, 'ingest', { ok: false, error: err?.message || String(err) });
      return json(500, { error: err?.message || String(err) });
    }
  }

  /* ---- tag admin ---- */
  const tagAdmin = path.startsWith('/admin/tags');
  if (tagAdmin && method === 'POST' && !isAdmin && !hasAdminKey(request, env)) {
    return json(403, { error: 'Admins only.' });
  }

  // POST /api/site/admin/tags/upkeep — run the daily merge/categorize/describe job now.
  if (method === 'POST' && path === '/admin/tags/upkeep') {
    try {
      const result = await deps.runTagUpkeep(env);
      await recordJobRun(db, 'tag-upkeep', { ok: true });
      return json(200, result);
    } catch (err) {
      await recordJobRun(db, 'tag-upkeep', { ok: false, error: err?.message || String(err) });
      return json(500, { error: err?.message || String(err) });
    }
  }

  // POST /api/site/admin/tags/merge { from, to } — fold one tag into another by hand.
  if (method === 'POST' && path === '/admin/tags/merge') {
    const { from, to } = await readJson(request);
    if (!(await tags.getTag(db, from)) || !(await tags.getTag(db, to)) || from === to) {
      return json(400, { error: 'from and to must be two different existing tags' });
    }
    const posts = await tags.mergeTag(db, from, to, 'admin');
    return json(200, { from, to, posts });
  }

  // POST /api/site/admin/tags/examples/plan { offset?, taken? } — propose short examples for one batch of tags.
  // Writes nothing.
  if (method === 'POST' && path === '/admin/tags/examples/plan') {
    try {
      const body = await readJson(request);
      const options = { offset: body.offset, limit: body.limit, taken: Array.isArray(body.taken) ? body.taken : [] };
      return json(200, await (deps.planExamples || examples.planExamples)(env, options));
    } catch (err) {
      return json(500, { error: err?.message || String(err) });
    }
  }

  // POST /api/site/admin/tags/examples/apply { examples: [{ tag, example }] } — save examples ("" clears one).
  if (method === 'POST' && path === '/admin/tags/examples/apply') {
    const body = await readJson(request);
    const items = Array.isArray(body.examples) ? body.examples.slice(0, 100) : [];
    return json(200, { saved: await tags.setTagExamples(db, items) });
  }

  // POST /api/site/admin/tags/consolidate/plan { offset?, proposed? } — ask Claude how to fold one batch of
  // single-meme tags into broader ones.
  // Writes nothing; the plan is applied by the call below.
  if (method === 'POST' && path === '/admin/tags/consolidate/plan') {
    try {
      const body = await readJson(request);
      const options = { offset: body.offset, limit: body.limit, proposed: body.proposed };
      return json(200, await (deps.planConsolidation || consolidate.planConsolidation)(env, options));
    } catch (err) {
      return json(500, { error: err?.message || String(err) });
    }
  }

  // POST /api/site/admin/tags/consolidate/apply { groups, drop } — carry out a plan, or part of one.
  if (method === 'POST' && path === '/admin/tags/consolidate/apply') {
    const plan = await readJson(request);
    if (consolidate.planSize(plan) > consolidate.APPLY_MAX_OPERATIONS) {
      return json(400, { error: `Send at most ${consolidate.APPLY_MAX_OPERATIONS} changes at a time.` });
    }
    return json(200, await consolidate.applyConsolidation(db, plan));
  }

  // POST /api/site/admin/tags/<tag> { label?, category?, description? } — correct a tag.
  const tagMatch = path.match(/^\/admin\/tags\/([a-z0-9-]+)$/);
  if (method === 'POST' && tagMatch) {
    const tag = tagMatch[1];
    if (!(await tags.getTag(db, tag))) return json(404, { error: 'No such tag.' });
    const input = await readJson(request);
    if (input.category && !tags.CATEGORY_IDS.includes(input.category)) {
      return json(400, { error: `category must be one of ${tags.CATEGORY_IDS.join(', ')}` });
    }
    // Hand edits are marked reviewed so the upkeep job leaves them alone.
    await tags.updateTag(db, tag, { label: input.label, category: input.category, description: input.description, reviewed: true });
    return json(200, await tags.getTag(db, tag));
  }

  return json(404, { error: 'Not found' });
}
