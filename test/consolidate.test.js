import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1, createR2, fakePng, request } from './helpers.js';
import { handleSite } from '../src/site/routes.js';
import { runIngest } from '../src/ingest/index.js';
import { normalizeCaption } from '../src/ingest/caption.js';
import { planConsolidation, applyConsolidation, mergePlans } from '../src/ingest/consolidate.js';
import { usedTags } from '../src/lib/tags.js';

const TAGS = {
  a: ['pogs', 'slammers'],
  b: ['pogs', 'tazos'],
  c: ['aim', 'away-message'],
  d: ['aim', 'buddy-list'],
  e: ['aim', 'screen-names'],
  f: ['floppy-disk'],
  g: ['zip-disk', 'floppy-disk']
};
const caption = async ({ hint }) =>
  normalizeCaption({
    title: hint,
    alt_text: `Alt ${hint}`,
    description: 'plain',
    filename: hint,
    tags: TAGS[hint.split(' ')[0]].map((t) => ({ tag: t, label: t.replace(/-/g, ' '), category: 'tech' }))
  });

async function site() {
  const env = { DB: createD1(), MEDIA: createR2(), DRIVE_FOLDER_ID: 'f', ADMIN_EMAILS: 'boss@example.com', INGEST_BATCH: '10', E9_ADMIN_API_KEY: 'k' };
  const names = Object.keys(TAGS);
  const drive = { listImages: async () => names.map((n) => ({ id: n, name: `${n} meme.png`, mimeType: 'image/png' })), download: async (id) => fakePng(10, 10, id) };
  await runIngest(env, { drive, caption });
  return env;
}
const counts = async (env) => Object.fromEntries((await usedTags(env.DB)).map((t) => [t.tag, t.n]));

test('a plan folds single-meme tags into broader tags and drops the rest', async () => {
  const env = await site();
  // slammers, tazos, away-message, buddy-list, screen-names, zip-disk are single-meme tags.
  const asked = [];
  const ask = async ({ content }) => {
    asked.push(content[0].text);
    return {
      groups: [
        { existing_target: '', label: 'Playground Currency', category: 'toys', description: 'Flat, round and worth more than your lunch money.', fold: ['slammers', 'tazos', 'not-a-tag'] },
        { existing_target: 'aim', label: '', category: 'tech', description: '', fold: ['away-message', 'buddy-list'] },
        { existing_target: '', label: 'Lonely Tag', category: 'tech', description: 'x', fold: ['zip-disk'] }
      ],
      drop: ['screen-names', 'zip-disk', 'pogs']
    };
  };
  const plan = mergePlans([await planConsolidation(env, { ask })]);
  assert.match(asked[0], /slammers \| slammers \| "a meme"/);
  assert.equal(plan.singles, 6);
  assert.equal(plan.groups.length, 2, 'a new tag needs 2+ memes; the single-fold group is rejected');
  assert.deepEqual(plan.groups[0].fold, ['slammers', 'tazos']);
  assert.deepEqual(plan.groups[1].existing_target, 'aim');
  assert.deepEqual(plan.drop, ['screen-names']);
  assert.match(plan.problems[0], /zip-disk/, 'the rejected group\'s tag is left for review');
  assert.ok(!plan.drop.includes('pogs'), 'a popular tag can never be dropped');
  assert.equal(plan.problems.length, 1);
  // Planning changes nothing.
  assert.equal((await counts(env)).slammers, 1);

  const summary = await applyConsolidation(env.DB, plan);
  assert.equal(summary.folded, 4);
  assert.deepEqual(summary.created, ['playground-currency']);
  assert.equal(summary.dropped, 1, 'screen-names goes; its meme keeps another tag');
  const after = await counts(env);
  assert.equal(after['playground-currency'], 2);
  assert.equal(after.aim, 3);
  assert.equal(after.slammers, undefined);
  assert.equal(after['zip-disk'], 1, 'left for review');
  assert.ok(Object.entries(after).every(([t, n]) => n >= 2 || t === 'zip-disk'), JSON.stringify(after));
  const row = env.DB.raw.prepare("SELECT label, category, description FROM xm_tag WHERE tag='playground-currency'").get();
  assert.equal(row.label, 'Playground Currency');
  assert.match(row.description, /lunch money/);
  // The old address redirects and the post's own tag list follows.
  const res = await handleSite(request('/tag/slammers'), env, {});
  assert.equal(res.status, 301);
  assert.match(res.headers.get('location'), /playground-currency/);
  const tags = JSON.parse(env.DB.raw.prepare("SELECT tags FROM xm_post WHERE title LIKE 'a %'").get().tags);
  assert.deepEqual(tags, ['pogs', 'playground-currency']);
});

test('apply never touches a tag that has more than one meme', async () => {
  const env = await site();
  const summary = await applyConsolidation(env.DB, {
    groups: [{ existing_target: 'aim', fold: ['pogs'] }],
    drop: ['floppy-disk', 'zip-disk']
  });
  assert.equal(summary.folded, 0, 'pogs has two memes');
  assert.equal(summary.dropped, 1, 'zip-disk can go');
  assert.deepEqual(summary.kept, [], 'floppy-disk has two memes, so it is not touched at all');
  assert.equal((await counts(env))['floppy-disk'], 2);
});

test('the admin endpoints are protected and apply is capped per request', async () => {
  const env = await site();
  const deps = { verifySession: () => null, loginEnabled: false, planConsolidation: async () => ({ singles: 0, next: null, groups: [], drop: [] }) };
  const call = (path, body, auth) =>
    handleSite(request(path, { method: 'POST', body, headers: auth ? { authorization: 'Bearer k' } : {} }), env, deps);
  assert.equal((await call('/api/site/admin/tags/consolidate/plan', {})).status, 403);
  assert.equal((await call('/api/site/admin/tags/consolidate/apply', {})).status, 403);
  assert.equal((await call('/api/site/admin/tags/consolidate/plan', {}, true)).status, 200);
  const big = { groups: [], drop: Array.from({ length: 61 }, (_, i) => `t${i}`) };
  assert.equal((await call('/api/site/admin/tags/consolidate/apply', big, true)).status, 400);
  assert.equal((await call('/api/site/admin/tags/consolidate/apply', { groups: [], drop: [] }, true)).status, 200);
});

test('large vocabularies are planned in batches that can share new tags', async () => {
  const env = await site();
  const seen = [];
  const ask = async ({ content }) => {
    const text = content[0].text;
    seen.push(text);
    const mine = [...text.matchAll(/^([a-z-]+) \| [^|]+ \| "/gm)].map((m) => m[1]);
    return { groups: [{ existing_target: '', label: 'Burned CDs', category: 'music', description: 'd', fold: mine }], drop: [] };
  };
  const first = await planConsolidation(env, { ask, offset: 0, limit: 4 });
  assert.equal(first.next, 4);
  const second = await planConsolidation(env, { ask, offset: 4, limit: 4, proposed: [{ label: 'Burned CDs', category: 'music' }] });
  assert.equal(second.next, null);
  assert.match(seen[1], /Burned CDs \[music\]/, 'later batches see earlier new tags');
  const plan = mergePlans([first, second]);
  assert.equal(plan.groups.length, 1);
  assert.equal(plan.groups[0].fold.length, 6);
  assert.deepEqual(plan.problems, []);
});
