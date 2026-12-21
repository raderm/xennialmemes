import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1, createR2, fakePng, request } from './helpers.js';
import { handleSite } from '../src/site/routes.js';
import { adminStatus } from '../src/site/api.js';
import { runIngest } from '../src/ingest/index.js';
import { normalizeCaption } from '../src/ingest/caption.js';
import { usedTags } from '../src/lib/tags.js';

const ADMIN_ROLE = '11111111-2222-5333-8444-555555555555';

/** Sessions in these tests: "p<id>[:L<level>][:admin][:email]" */
function verify(token) {
  const m = /^p(\d+)((?::[^:]+)*)$/.exec(token || '');
  if (!m) return null;
  const parts = m[2].split(':').filter(Boolean);
  const level = parts.find((x) => /^L\d$/.test(x));
  return {
    personId: Number(m[1]),
    level: level ? Number(level.slice(1)) : 1,
    roles: parts.includes('admin') ? [ADMIN_ROLE] : [],
    email: parts.find((x) => x.includes('@'))
  };
}
const deps = { verifySession: verify, adminRoleId: ADMIN_ROLE, loginEnabled: true };
const caption = async ({ hint }) =>
  normalizeCaption({ title: `Title ${hint}`, alt_text: `Alt ${hint}`, description: 'desc', filename: hint, tags: [{ tag: 'pogs', label: 'Pogs', category: 'toys' }] });

async function site() {
  const env = { DB: createD1(), MEDIA: createR2(), DRIVE_FOLDER_ID: 'f', ADMIN_EMAILS: 'boss@example.com' };
  const drive = { files: [{ id: 'a', name: 'a meme.png', mimeType: 'image/png' }], async listImages() { return this.files; }, download: async (id) => fakePng(800, 600, id) };
  await runIngest(env, { drive, caption });
  return env;
}
const call = (env, path, opts = {}, d = deps) => handleSite(request(path, opts), env, d);

test('admin = the engine9 admin role at Level 3, or a verified ADMIN_EMAILS address', () => {
  const env = { ADMIN_EMAILS: 'boss@example.com' };
  assert.equal(adminStatus(verify('p1:L3:admin'), env, deps).isAdmin, true);
  assert.deepEqual(adminStatus(verify('p1:L1:admin'), env, deps), { isAdmin: false, hasRole: true, levelOk: false });
  assert.equal(adminStatus(verify('p1:L1:boss@example.com'), env, deps).isAdmin, true);
  assert.equal(adminStatus(verify('p1:L3'), env, deps).isAdmin, false);
  assert.equal(adminStatus(null, env, deps).isAdmin, false);
});

test('/me reports admin status and explains a role held at too low a level', async () => {
  const env = await site();
  const admin = await (await call(env, '/api/site/me', { session: 'p1:L3:admin' })).json();
  assert.equal(admin.isAdmin, true);
  assert.equal(admin.adminNote, null);
  const low = await (await call(env, '/api/site/me', { session: 'p1:L1:admin' })).json();
  assert.equal(low.isAdmin, false);
  assert.match(low.adminNote, /Google/);
});

test('401s say why there is no session', async () => {
  const env = await site();
  let res = await call(env, '/api/site/me');
  assert.equal((await res.json()).reason, 'no_session');
  res = await call(env, '/api/site/me', { session: 'garbage' });
  assert.equal((await res.json()).reason, 'invalid_session');
  res = await call(env, '/api/site/me', { session: 'p1' }, { ...deps, loginEnabled: false });
  const body = await res.json();
  assert.equal(body.reason, 'login_disabled');
  assert.match(body.error, /SESSION_SECRET/);
});

test('admins can read and edit every text field and the tags of a post', async () => {
  const env = await site();
  const id = env.DB.raw.prepare('SELECT id FROM xm_post').get().id;
  const admin = { session: 'p1:L3:admin' };

  assert.equal((await call(env, `/api/site/admin/posts/${id}`, { session: 'p2:L3' })).status, 403);
  const before = await (await call(env, `/api/site/admin/posts/${id}`, admin)).json();
  assert.equal(before.title, 'Title a meme');
  assert.deepEqual(before.tags.map((t) => t.tag), ['pogs']);

  const res = await call(env, `/api/site/admin/posts/${id}/edit`, {
    method: 'POST',
    ...admin,
    body: {
      title: '  Pogs:   the   playground  economy ',
      description: 'Slammers, kini and trading on the blacktop.',
      alt_text: 'A stack of Pogs with a gold slammer on top.',
      tags: ['POGS', 'Saved by the Bell', 'pog'] // existing (case), new, and a variant of existing
    }
  });
  assert.equal(res.status, 200);
  const after = await res.json();
  assert.equal(after.title, 'Pogs: the playground economy');
  assert.equal(after.alt_text, 'A stack of Pogs with a gold slammer on top.');
  assert.deepEqual(after.tags.map((t) => t.tag), ['pogs', 'saved-by-the-bell']);
  assert.deepEqual(after.created_tags, ['saved-by-the-bell']);
  assert.equal(env.DB.raw.prepare("SELECT category FROM xm_tag WHERE tag='saved-by-the-bell'").get().category, 'other');
  assert.deepEqual(JSON.parse(env.DB.raw.prepare('SELECT tags FROM xm_post WHERE id = ?').get(id).tags), ['pogs', 'saved-by-the-bell']);
  assert.deepEqual((await usedTags(env.DB)).map((t) => t.tag).sort(), ['pogs', 'saved-by-the-bell'], 'tag counts refreshed');

  // The post page shows the edits.
  const slug = env.DB.raw.prepare('SELECT slug FROM xm_post WHERE id = ?').get(id).slug;
  const html = await (await call(env, `/p/${slug}`)).text();
  assert.match(html, /<h1 class="post-title">Pogs: the playground economy<\/h1>/);
  assert.match(html, />Saved by the Bell<\/a>/);

  // Partial edits leave other fields alone; validation; removing all tags.
  await call(env, `/api/site/admin/posts/${id}/edit`, { method: 'POST', ...admin, body: { description: '' } });
  assert.equal(env.DB.raw.prepare('SELECT title FROM xm_post WHERE id = ?').get(id).title, 'Pogs: the playground economy');
  assert.equal((await call(env, `/api/site/admin/posts/${id}/edit`, { method: 'POST', ...admin, body: { title: ' ' } })).status, 400);
  assert.equal((await call(env, `/api/site/admin/posts/${id}/edit`, { method: 'POST', ...admin, body: { alt_text: 'x'.repeat(2001) } })).status, 400);
  assert.equal((await call(env, `/api/site/admin/posts/${id}/edit`, { method: 'POST', ...admin, body: { tags: [] } })).status, 200);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM xm_post_tag WHERE post_id = ?').get(id).n, 0);
  assert.equal((await call(env, `/api/site/admin/posts/9999/edit`, { method: 'POST', ...admin, body: {} })).status, 404);
  assert.equal((await call(env, `/api/site/admin/posts/${id}/edit`, { method: 'POST', session: 'p1:L1:admin', body: { title: 'x' } })).status, 403);
});

test('admin pages are refused without an admin page cookie, and /me hands that cookie to admins only', async () => {
  const env = await site();
  const pages = ['/admin', '/admin/', '/admin/stats', '/admin/rewrites', '/admin/sources', '/admin/alerts', '/admin/duplicates', '/admin/listings', '/admin/anything-new'];
  for (const path of pages) {
    const res = await call(env, path);
    assert.equal(res.status, 403, path);
    const body = await res.text();
    assert.match(body, /Staff only/);
    assert.doesNotMatch(body, /data-stats|data-rewrites|data-switch|admin-tabs/, `${path} leaks admin markup`);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.match(res.headers.get('x-robots-tag'), /noindex/);
  }
  // The session header alone (what a script's fetch sends) doesn't open a page; members' and forged cookies don't either.
  assert.equal((await call(env, '/admin/stats', { session: 'p1:L3:admin' })).status, 403);
  assert.equal((await call(env, '/admin/stats', { headers: { cookie: 'xm_admin=p2:L3' } })).status, 403);
  assert.equal((await call(env, '/admin/stats', { headers: { cookie: 'xm_admin=p1:L1:admin' } })).status, 403, 'admin role below Level 3');
  assert.equal((await call(env, '/admin/stats', { headers: { cookie: 'xm_admin=garbage' } })).status, 403);
  const ok = await call(env, '/admin/stats', { headers: { cookie: 'other=1; xm_admin=p1%3AL3%3Aadmin' } });
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /data-stats/);

  const asAdmin = await call(env, '/api/site/me', { session: 'p1:L3:admin' });
  const cookie = asAdmin.headers.get('set-cookie');
  assert.match(cookie, /^xm_admin=p1%3AL3%3Aadmin;/);
  for (const attr of ['Path=/admin', 'HttpOnly', 'SameSite=Strict', 'Secure', 'Max-Age=']) assert.ok(cookie.includes(attr), attr);
  const asMember = await call(env, '/api/site/me', { session: 'p2:L3' });
  assert.match(asMember.headers.get('set-cookie'), /^xm_admin=; Max-Age=0;/);
  const out = await call(env, '/api/site/logout', { method: 'POST' });
  assert.match(out.headers.get('set-cookie'), /^xm_admin=; Max-Age=0;.*Path=\/admin/);
});

test('every /api/site/admin route refuses callers who are not admins, including ones no route handles', async () => {
  const env = await site();
  const paths = ['/admin', '/admin/stats', '/admin/usage', '/admin/rewrites', '/admin/sources', '/admin/tags', '/admin/tags/pogs', '/admin/listings/words', '/admin/no-such-thing'];
  for (const path of paths) {
    for (const method of ['GET', 'POST']) {
      assert.equal((await call(env, `/api/site${path}`, { method })).status, 403, `${method} ${path} logged out`);
      assert.equal((await call(env, `/api/site${path}`, { method, session: 'p2:L3' })).status, 403, `${method} ${path} as member`);
    }
  }
  assert.notEqual((await call(env, '/api/site/admin/stats', { session: 'p1:L3:admin' })).status, 403);
});
