import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1, createR2, fakePng, request } from './helpers.js';
import { handleSite } from '../src/site/routes.js';
import { runIngest } from '../src/ingest/index.js';
import { normalizeCaption } from '../src/ingest/caption.js';
import { planExamples } from '../src/ingest/examples.js';
import { mergeTag, setTagExamples, usedTags } from '../src/lib/tags.js';

const caption = async ({ hint }) =>
  normalizeCaption({
    title: hint,
    alt_text: `Alt ${hint}`,
    description: 'plain',
    filename: hint,
    tags: [
      { tag: 'saved-by-the-bell', label: 'Saved by the Bell', category: 'tv-movies' },
      { tag: hint.startsWith('a') ? 'vhs' : 'oregon-trail', label: hint.startsWith('a') ? 'VHS' : 'Oregon Trail', category: 'tech' }
    ]
  });

async function site() {
  const env = { DB: createD1(), MEDIA: createR2(), DRIVE_FOLDER_ID: 'f', ADMIN_EMAILS: 'boss@example.com', INGEST_BATCH: '10', E9_ADMIN_API_KEY: 'k' };
  const drive = {
    listImages: async () => ['a one', 'a two', 'b one'].map((n) => ({ id: n, name: `${n}.png`, mimeType: 'image/png' })),
    download: async (id) => fakePng(10, 10, id)
  };
  await runIngest(env, { drive, caption });
  return env;
}

test('examples are proposed in batches, kept unique, and change nothing until applied', async () => {
  const env = await site();
  const ask = async ({ content }) => ({
    examples: [
      { tag: 'saved-by-the-bell', example: 'Time out!' },
      { tag: 'vhs', example: 'Be kind, rewind' },
      { tag: 'oregon-trail', example: '"Time out!"' }, // repeats another tag's example
      { tag: 'not-a-tag', example: 'x' }
    ]
  });
  const plan = await planExamples(env, { ask });
  assert.equal(plan.total, 3);
  const bySlug = Object.fromEntries(plan.proposals.map((p) => [p.tag, p.example]));
  assert.equal(bySlug['saved-by-the-bell'], 'Time out!');
  assert.equal(bySlug['oregon-trail'], '', 'a repeated example is not used');
  assert.ok(plan.problems.some((p) => /oregon-trail/.test(p)));
  assert.equal((await usedTags(env.DB))[0].example, null, 'planning saves nothing');

  const second = await planExamples(env, { ask: async () => ({ examples: [{ tag: 'oregon-trail', example: 'Time out!' }] }), taken: ['Time out!'], limit: 80 });
  assert.equal(second.proposals.find((p) => p.tag === 'oregon-trail').example, '', 'earlier batches count as taken');
});

test('chips show the example while the tag page keeps its plain name', async () => {
  const env = await site();
  const call = (path, opts = {}) => handleSite(request(path, opts), env, { verifySession: () => null, loginEnabled: false });
  const res = await call('/api/site/admin/tags/examples/apply', {
    method: 'POST',
    headers: { authorization: 'Bearer k' },
    body: { examples: [{ tag: 'saved-by-the-bell', example: ' Time   out! ' }, { tag: 'nope', example: 'x' }] }
  });
  assert.deepEqual(await res.json(), { saved: 1 });

  const home = await (await call('/')).text();
  assert.match(home, /aria-label="Time out!: Saved by the Bell" title="Saved by the Bell">Time out!<\/a>/);
  assert.doesNotMatch(home, />Saved by the Bell<\/a>/);

  const tagPage = await (await call('/tag/saved-by-the-bell')).text();
  assert.match(tagPage, /<h1 class="page-title">Saved by the Bell<\/h1>/);
  assert.match(tagPage, /class="tag-example">“Time out!”/);
  assert.match(tagPage, /<title>Saved by the Bell memes/);

  const post = await (await call('/p/a-one')).text();
  assert.match(post, />Time out!<\/a>/);
  const topics = await (await call('/tags')).text();
  assert.match(topics, /data-topic="saved by the bell time out! saved-by-the-bell"/);
  assert.match(topics, /<span class="topic-name">Saved by the Bell<\/span>/);

  // Clearing goes back to the name; examples follow a merge; unauthenticated calls are refused.
  await setTagExamples(env.DB, [{ tag: 'saved-by-the-bell', example: '' }]);
  assert.match(await (await call('/')).text(), />Saved by the Bell<\/a>/);
  await setTagExamples(env.DB, [{ tag: 'vhs', example: 'Rewind' }]);
  await mergeTag(env.DB, 'vhs', 'oregon-trail');
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM xm_tag_example WHERE tag = 'vhs'").get().n, 0);
  assert.equal((await call('/api/site/admin/tags/examples/apply', { method: 'POST', body: { examples: [] } })).status, 403);
});
