import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1, createR2, fakePng } from './helpers.js';
import { runIngest } from '../src/ingest/index.js';
import { normalizeCaption } from '../src/ingest/caption.js';
import { directLink, hintInText, imageDetector, normalizeLookup, resolvePending, scanSources } from '../src/ingest/sources.js';

const VISION = '@cf/meta/llama-4-scout-17b-16e-instruct';
const quiet = { info() {}, warn() {} };

/** Memes by Drive file name; HINTS[name] is what the caption call says about the maker. */
const HINTS = {
  watermark: { name: 'xkcd', kind: 'webcomic', evidence: 'watermark xkcd.com bottom right' },
  insta: { name: 'Some Artist', kind: 'artist', evidence: 'watermark instagram.com/someartist' },
  broken: { name: 'Gone Comic', kind: 'webcomic', evidence: 'url gonecomic.com in the corner' },
  twain: { name: 'Mark Twain', kind: 'historical', evidence: 'quote ends — Mark Twain (twain.com)' }
};
async function site(names, extra = {}) {
  const env = { DB: createD1(), MEDIA: createR2(), DRIVE_FOLDER_ID: 'f', INGEST_BATCH: '20', ANTHROPIC_API_KEY: 'k', ...extra };
  const caption = async ({ hint }) =>
    normalizeCaption({
      title: `Title ${hint}`,
      alt_text: `Alt ${hint}`,
      description: 'desc',
      filename: hint,
      tags: [{ tag: 'pogs', label: 'Pogs', category: 'toys' }],
      source_hint: HINTS[hint] || { name: '', kind: 'none', evidence: '' }
    });
  const files = names.map((n) => ({ id: n, name: `${n}.png`, mimeType: 'image/png' }));
  await runIngest(env, { drive: { listImages: async () => files, download: async (id) => fakePng(800, 600, id) }, caption });
  return env;
}
const proposals = async (env) =>
  Object.fromEntries((await env.DB.prepare('SELECT p.slug, r.status, r.url, r.reason, r.confidence FROM xm_source_proposal r JOIN xm_post p ON p.id = r.post_id').all()).results.map((r) => [r.slug, { ...r }]));

/* ---- a web address in the image skips the Claude lookup -------------------- */

test('a web address shown in the image becomes the link without a Claude lookup, when it checks out', async () => {
  const env = await site(['watermark', 'insta', 'broken', 'twain']);
  const lookups = [];
  const resolve = async ({ hint }) => (lookups.push(hint.name), normalizeLookup({ found: true, name: hint.name, kind: hint.kind, url: null, reason: 'Looked up.' }, hint));
  const checks = [];
  const check = async (url) => (checks.push(url), /gonecomic/.test(url) ? { ok: false, reason: 'the site answered 404' } : { ok: true, url: url.endsWith('/') ? url : `${url}/` });

  const run = await resolvePending(env, { limit: 5, resolve, check });
  assert.equal(run.direct, 1);
  assert.equal(run.looked_up, 3);
  assert.deepEqual(lookups.sort(), ['Gone Comic', 'Mark Twain', 'Some Artist'], 'shared hosts, failed checks and historical quotes still go to Claude');
  assert.ok(!checks.includes('https://instagram.com'), 'a shared host is never tried as the maker’s site');
  assert.ok(!checks.includes('https://twain.com'), 'historical quotes link to Wikipedia, never a domain from the image');

  const p = (await proposals(env))['watermark'];
  assert.equal(p.status, 'proposed', 'still waits for review');
  assert.equal(p.url, 'https://xkcd.com/');
  assert.equal(p.confidence, 'high');
  assert.match(p.reason, /The image shows the address xkcd\.com, and the site loads\./);
});

test('directLink ignores the site itself and blocked hosts', async () => {
  const check = async (url) => ({ ok: true, url });
  assert.equal(await directLink({ name: 'x', kind: 'other', evidence: 'xennialmemes.com and imgur.com and 9gag.com' }, { check }), null);
  assert.equal(await directLink(null, { check }), null);
  assert.equal((await directLink({ name: 'poorlydrawnlines.com', kind: 'other', evidence: '' }, { check })).url, 'https://poorlydrawnlines.com');
});

/* ---- the image look runs on Workers AI ----------------------------------------- */

test('hintInText only trusts a name the alt text really contains', () => {
  const alt = 'A cat on a keyboard. Signature in the corner: Sarah Andersen. Small text: poorlydrawnlines.com';
  assert.ok(hintInText({ name: 'Sarah Andersen', evidence: 'signature' }, alt));
  assert.ok(hintInText({ name: 'sarah andersen', evidence: '' }, alt), 'case does not matter');
  assert.ok(hintInText({ name: 'Poorly Drawn Lines', evidence: '' }, alt), 'run-together names');
  assert.ok(hintInText({ name: 'PDL', evidence: 'watermark poorlydrawnlines.com' }, alt), 'a domain from the evidence counts');
  assert.ok(!hintInText({ name: 'xkcd', evidence: 'drawing style' }, alt), 'a guess from style does not');
  assert.ok(!hintInText({ name: 'Cat', evidence: '' }, 'A category of memes'), 'short names must be whole words');
  assert.ok(hintInText({ name: 'Andersen', evidence: '' }, `${'filler words '.repeat(30)}signed Andersen`), 'long alt text is read to the end');
});

function fakeAi(answer) {
  const calls = [];
  return { calls, run: async (model, input) => (calls.push({ model, input }), answer(input)) };
}
const image = { bytes: new Uint8Array([1, 2, 3]), mimeType: 'image/png' };

test('the image look asks Workers AI first and Claude only when it must', async () => {
  const claudeCalls = [];
  const claude = async (args) => (claudeCalls.push(args.altText), { name: 'From Claude', kind: 'artist', evidence: 'x' });
  const withAi = (answer) => {
    const AI = fakeAi(answer);
    return { AI, detect: imageDetector({ AI, WORKERS_AI_VISION_MODEL: VISION }, { claude, log: quiet }) };
  };

  assert.equal(imageDetector({}, { claude }), claude, 'no binding: Claude');
  assert.equal(imageDetector({ AI: fakeAi(() => ({})), WORKERS_AI_VISION_MODEL: '' }, { claude }), claude, 'no model: Claude');

  // No source: taken as is.
  let { AI, detect } = withAi(() => ({ response: '{"source_hint": {"name": "", "kind": "none", "evidence": ""}}' }));
  assert.equal(await detect({ ...image, altText: 'A cat.' }), null);
  assert.equal(AI.calls[0].model, VISION);
  const sent = AI.calls[0].input.messages[1].content;
  assert.deepEqual(sent[0], { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } }, 'the image goes as a data: URI');
  assert.match(sent[1].text, /alt text, a transcription of its words: A cat\./);
  assert.deepEqual(claudeCalls, []);

  // A source the alt text confirms: taken.
  ({ detect } = withAi(() => ({ response: { source_hint: { name: 'Sarah Andersen', kind: 'artist', evidence: 'signature bottom right' } } })));
  assert.equal((await detect({ ...image, altText: 'Signed Sarah Andersen.' })).name, 'Sarah Andersen');
  assert.deepEqual(claudeCalls, []);

  // A source the alt text doesn't show: Claude decides.
  ({ detect } = withAi(() => ({ response: { source_hint: { name: 'xkcd', kind: 'webcomic', evidence: 'stick figures' } } })));
  assert.equal((await detect({ ...image, altText: 'Two stick figures talk.' })).name, 'From Claude');
  assert.deepEqual(claudeCalls, ['Two stick figures talk.']);

  // Workers AI failing: Claude.
  ({ detect } = withAi(() => {
    throw new Error('3040: capacity');
  }));
  assert.equal((await detect({ ...image, altText: 'boom' })).name, 'From Claude');
  assert.equal(claudeCalls.length, 2);
});

test('the backfill scan uses Workers AI for the image look when it is bound', async () => {
  const env = await site(['plain-1', 'plain-2']);
  await env.DB.prepare('DELETE FROM xm_source_proposal').run(); // as if these memes predate the finder
  env.AI = fakeAi(() => ({ response: { source_hint: { name: '', kind: 'none', evidence: '' } }, usage: { prompt_tokens: 900, completion_tokens: 12 } }));
  env.WORKERS_AI_VISION_MODEL = VISION;
  env.ANTHROPIC_API_KEY = ''; // Claude would throw: proves it isn't called
  const out = await scanSources(env);
  assert.deepEqual({ scanned: out.scanned, found: out.found, failed: out.failed }, { scanned: 2, found: 0, failed: [] });
  assert.equal(env.AI.calls.length, 2);
  const usage = { ...(await env.DB.prepare('SELECT job, model, calls, input_tokens FROM xm_usage').first()) };
  assert.deepEqual(usage, { job: 'sources', model: VISION, calls: 2, input_tokens: 1800 });
});
