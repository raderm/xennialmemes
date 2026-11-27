import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1 } from './helpers.js';
import { handleSite } from '../src/site/routes.js';
import { handleContact, oneLine, readMessage, SUBJECT_PREFIX, missingSettings } from '../src/lib/contact.js';

const SECRET_ADDRESS = 'owner@example.net';

function setup(extra = {}) {
  const sent = [];
  const env = {
    DB: createD1(),
    SITE_URL: 'https://xennialmemes.com',
    EMAIL: { send: async (m) => sent.push(m) },
    CONTACT_TO: SECRET_ADDRESS,
    TURNSTILE_SITE_KEY: 'site-key',
    TURNSTILE_SECRET: 'secret-key',
    ...extra
  };
  const deps = { loginEnabled: false, verifySession: () => null, contact: { verifyTurnstile: async (_e, token) => token === 'good' } };
  const post = (body, headers = {}) =>
    handleSite(
      new Request('https://xennialmemes.com/api/site/contact', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://xennialmemes.com', ...headers },
        body: JSON.stringify(body)
      }),
      env,
      deps
    );
  return { env, deps, sent, post };
}

const valid = { name: 'Pat', email: 'pat@example.org', message: 'Please remove my meme, I made it.', about: 'vhs-tape-3', token: 'good' };

test('a valid message is emailed with the required subject prefix and a reply-to', async () => {
  const { sent, post } = setup();
  const res = await post(valid);
  assert.equal(res.status, 200);
  assert.equal(sent.length, 1);
  const [mail] = sent;
  assert.equal(mail.to, SECRET_ADDRESS);
  assert.ok(mail.subject.startsWith(SUBJECT_PREFIX));
  assert.equal(mail.replyTo.email, 'pat@example.org');
  assert.match(mail.text, /About: https:\/\/xennialmemes.com\/p\/vhs-tape-3/);
  assert.match(mail.text, /Please remove my meme/);
  assert.doesNotMatch(mail.text, /\n\n\n/);
});

test('the owner address is not in the repo source or served pages', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const scan = (dir) =>
    readdirSync(new URL(dir, import.meta.url), { withFileTypes: true }).flatMap((d) =>
      d.isDirectory() ? (d.name === 'vendor' ? [] : scan(`${dir}${d.name}/`)) : [`${dir}${d.name}`]
    );
  const files = [...scan('../src/'), ...scan('../public/assets/')];
  assert.ok(files.length > 10);
  for (const f of files) assert.doesNotMatch(readFileSync(new URL(f, import.meta.url), 'utf8'), /rader\.m@gmail\.com/, f);
  const { env, deps } = setup();
  for (const path of ['/contact', '/privacy', '/']) {
    const html = await (await handleSite(new Request(`https://xennialmemes.com${path}`), env, deps)).text();
    assert.doesNotMatch(html, new RegExp(SECRET_ADDRESS.replace('.', '\\.')));
  }
});

test('header injection is neutralised', async () => {
  const { sent, post } = setup();
  await post({ ...valid, name: 'Pat\r\nBcc: evil@example.com', about: 'x' });
  assert.doesNotMatch(sent[0].subject, /[\r\n]/);
  assert.equal(oneLine('a\r\nb c', 20), 'a b c');
  assert.equal((await post({ ...valid, email: 'a@example.org\r\nBcc: x@example.org' })).status, 400);
  assert.equal(sent.length, 1);
});

test('bad input, failed spam check, wrong origin, and honeypot send nothing', async () => {
  const { sent, post } = setup();
  assert.equal((await post({ ...valid, name: '' })).status, 400);
  assert.equal((await post({ ...valid, email: 'nope' })).status, 400);
  assert.equal((await post({ ...valid, message: 'short' })).status, 400);
  assert.equal((await post({ ...valid, message: 'x'.repeat(5001) })).status, 400);
  assert.equal((await post({ ...valid, token: 'bad' })).status, 400);
  assert.equal((await post({ ...valid, token: '' })).status, 400);
  assert.equal((await post(valid, { origin: 'https://evil.example' })).status, 403);
  const trap = await post({ ...valid, website: 'http://spam.example' });
  assert.equal(trap.status, 200, 'bots are told it worked');
  assert.equal(sent.length, 0);
});

test('an unusable "about" is dropped, and a send failure is a clean 502', async () => {
  assert.equal(readMessage({ ...valid, about: '../etc' }).about, '');
  const { env, post } = setup();
  env.EMAIL.send = async () => {
    throw Object.assign(new Error('boom'), { code: 'E_DELIVERY_FAILED' });
  };
  const res = await post(valid);
  assert.equal(res.status, 502);
  assert.doesNotMatch(JSON.stringify(await res.json()), /boom|owner@/);
});

test('hourly cap stops a flood', async () => {
  const { sent, post } = setup();
  for (let i = 0; i < 10; i++) assert.equal((await post(valid)).status, 200);
  assert.equal((await post(valid)).status, 429);
  assert.equal(sent.length, 10);
});

test('missing settings fail closed', async () => {
  const { env, sent, post } = setup({ CONTACT_TO: undefined });
  assert.deepEqual(missingSettings(env), ['CONTACT_TO']);
  assert.equal((await post(valid)).status, 503);
  assert.equal(sent.length, 0);
  const res = await handleContact({ ...env, CONTACT_TO: 'x@example.org', EMAIL: null }, new Request('https://xennialmemes.com/'), valid);
  assert.equal(res.status, 503);
});

test('contact page: form when set up, notice when not, always noindex and out of the sitemap', async () => {
  const { env, deps } = setup();
  const res = await handleSite(new Request('https://xennialmemes.com/contact?post=vhs-tape-3'), env, deps);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('x-robots-tag'), /noindex/);
  const html = await res.text();
  assert.match(html, /<meta name="robots" content="noindex">/);
  assert.match(html, /data-contact-form/);
  assert.match(html, /name="about" value="vhs-tape-3"/);
  assert.match(html, /data-sitekey="site-key"/);
  assert.match(html, /challenges\.cloudflare\.com\/turnstile\/v0\/api\.js/);
  const bad = await (await handleSite(new Request('https://xennialmemes.com/contact?post=%22%3E%3Cx'), env, deps)).text();
  assert.doesNotMatch(bad, /name="about"/);
  const off = await (await handleSite(new Request('https://xennialmemes.com/contact'), { ...env, TURNSTILE_SECRET: '' }, deps)).text();
  assert.doesNotMatch(off, /data-contact-form|turnstile\/v0/);
  assert.match(off, /not switched on/);
  const sitemap = await (await handleSite(new Request('https://xennialmemes.com/sitemap.xml'), env, deps)).text();
  assert.doesNotMatch(sitemap, /\/contact/);
});

test('footer and privacy policy link to the form; policy covers authorship and takedowns', async () => {
  const { env, deps } = setup();
  const home = await (await handleSite(new Request('https://xennialmemes.com/'), env, deps)).text();
  assert.match(home, /<footer[\s\S]*href="\/contact"/);
  const policy = await (await handleSite(new Request('https://xennialmemes.com/privacy'), env, deps)).text();
  assert.match(policy, /href="\/contact"/);
  assert.match(policy, /don't claim authorship of the vast majority/);
  assert.match(policy, /honor any legitimate takedown request/);
  assert.match(policy, /Turnstile/);
});
