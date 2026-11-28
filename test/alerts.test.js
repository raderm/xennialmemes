import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1, request } from './helpers.js';
import { handleSite } from '../src/site/routes.js';
import { handleContact, verifyTurnstile } from '../src/lib/contact.js';
import { checkAndNotify, collectAlerts, explainError, notifyAlerts, recordIssue, recordJobRun, retryStuckFiles, summarize } from '../src/lib/alerts.js';

const NOW = new Date('2026-11-28T12:00:00Z');
const minutesAgo = (n) => new Date(NOW.getTime() - n * 60_000);

/** An env with every setting present, so only the thing a test breaks shows up. */
function healthy(extra = {}) {
  const sent = [];
  const env = {
    DB: createD1(),
    ANTHROPIC_API_KEY: 'k',
    DRIVE_FOLDER_ID: 'f',
    GOOGLE_SERVICE_ACCOUNT_JSON: 'j',
    MEDIA: {},
    SESSION_SECRET: 's',
    EMAIL: { send: async (m) => sent.push(m) },
    CONTACT_TO: 'owner@example.net',
    TURNSTILE_SITE_KEY: 'a',
    TURNSTILE_SECRET: 'b',
    ANALYTICS: {},
    CF_ACCOUNT_ID: 'c',
    CF_ANALYTICS_TOKEN: 'd',
    CLAUDE_MODEL: 'main',
    CLAUDE_MODEL_LIGHT: 'light',
    ...extra
  };
  return { env, sent };
}
const ids = (alerts) => alerts.map((a) => a.id);
const run = (env, job, outcome, at = NOW) => recordJobRun(env.DB, job, outcome, at);
async function allGood(env) {
  await run(env, 'ingest', { ok: true, summary: { listed: 3, pending: 0 } }, minutesAgo(4));
  await run(env, 'tag-upkeep', { ok: true }, minutesAgo(60));
}

test('a healthy site has no alerts', async () => {
  const { env } = healthy();
  await allGood(env);
  assert.deepEqual(await collectAlerts(env, { now: NOW }), []);
});

test('explainError gives a cause and steps for the errors people actually hit', () => {
  const cases = {
    'Claude API error (401): invalid x-api-key': 'auth',
    'Claude API error (400): Your credit balance is too low to access the Anthropic API': 'credit',
    'Claude API error (404): model: claude-nope': 'model',
    'Claude API error (429): rate limited': 'ratelimit',
    'Claude API error (529): Overloaded (tried 3 times)': 'transient',
    "Couldn't reach the Claude API: timed out": 'transient',
    'Claude declined to describe this image': 'refusal',
    'file is larger than 20 MB': 'toolarge',
    'unsupported image type image/tiff': 'unsupported',
    'Drive list failed (404): File not found': 'folder',
    'Google token exchange failed (400): invalid_grant': 'googleauth',
    'GOOGLE_SERVICE_ACCOUNT_JSON is empty.': 'drivekey',
    'D1_ERROR: no such table: xm_job_run': 'migrate',
    'something nobody has seen before': 'unknown'
  };
  for (const [text, kind] of Object.entries(cases)) {
    const x = explainError(text);
    assert.equal(x.kind, kind, text);
    assert.ok(x.cause && x.steps.length, text);
  }
});

test('job runs count failures in a row and reset on success', async () => {
  const { env } = healthy();
  await run(env, 'ingest', { ok: false, error: 'boom' }, minutesAgo(30));
  await run(env, 'ingest', { ok: false, error: 'boom again' }, minutesAgo(20));
  let row = await env.DB.prepare("SELECT * FROM xm_job_run WHERE job = 'ingest'").first();
  assert.equal(row.failures, 2);
  assert.equal(row.last_error, 'boom again');
  await run(env, 'ingest', { ok: true, summary: { listed: 1 } }, minutesAgo(10));
  row = await env.DB.prepare("SELECT * FROM xm_job_run WHERE job = 'ingest'").first();
  assert.equal(row.failures, 0);
  assert.equal(row.last_error, null);
  assert.equal(JSON.parse(row.summary).listed, 1);
});

test('a stalled ingest is critical and says how to check the cron', async () => {
  const { env } = healthy();
  await run(env, 'ingest', { ok: true }, minutesAgo(120));
  await run(env, 'tag-upkeep', { ok: true }, minutesAgo(60));
  const [a] = await collectAlerts(env, { now: NOW });
  assert.equal(a.id, 'ingest-stalled');
  assert.equal(a.severity, 'critical');
  assert.match(a.detail, /2 hours ago/);
  assert.ok(a.steps.some((s) => /cron/i.test(s)));
});

test('a failing ingest shows the error and the fix for it', async () => {
  const { env } = healthy();
  await run(env, 'ingest', { ok: false, error: 'Drive list failed (404): File not found' }, minutesAgo(5));
  await run(env, 'tag-upkeep', { ok: true }, minutesAgo(60));
  const alerts = await collectAlerts(env, { now: NOW });
  const a = alerts.find((x) => x.id === 'ingest-failing');
  assert.match(a.error, /Drive list failed/);
  assert.ok(a.steps.some((s) => /share/i.test(s)));
  assert.equal(a.action.type, 'ingest-now');
});

test('tag upkeep missing for over a day is a warning', async () => {
  const { env } = healthy();
  await run(env, 'ingest', { ok: true }, minutesAgo(3));
  await run(env, 'tag-upkeep', { ok: true }, minutesAgo(60 * 30));
  const a = (await collectAlerts(env, { now: NOW })).find((x) => x.id === 'tag-upkeep-stalled');
  assert.equal(a.severity, 'warning');
});

test('before any job has reported, that is information, not an alarm', async () => {
  const { env } = healthy();
  const alerts = await collectAlerts(env, { now: NOW });
  assert.deepEqual(ids(alerts).sort(), ['ingest-unseen', 'tag-upkeep-unseen']);
  assert.ok(alerts.every((a) => a.severity === 'info'));
});

test('missing tables say to run the migration', async () => {
  const { env } = healthy();
  await env.DB.prepare('DROP TABLE xm_job_run').run();
  const alerts = await collectAlerts(env, { now: NOW });
  assert.equal(alerts[0].id, 'migrate');
  assert.match(alerts[0].steps[0], /db:migrate:remote/);
});

test('missing settings are named, with the command to fix each', async () => {
  const { env } = healthy({ ANTHROPIC_API_KEY: '', TURNSTILE_SECRET: '', CF_ANALYTICS_TOKEN: '' });
  await allGood(env);
  const alerts = await collectAlerts(env, { now: NOW });
  assert.deepEqual(ids(alerts), ['config-claude-key', 'config-contact', 'config-analytics']);
  assert.match(alerts[0].steps.join(' '), /secret put ANTHROPIC_API_KEY/);
  assert.match(alerts[1].detail, /TURNSTILE_SECRET/);
  assert.match(alerts[1].steps.join(' '), /secret put TURNSTILE_SECRET/);
});

test('files that gave up are listed with a cause-based fix and can be requeued', async () => {
  const { env } = healthy();
  await allGood(env);
  const add = (id, name, attempts, err) => env.DB.prepare('INSERT INTO xm_ingest_error (drive_file_id, drive_name, attempts, last_error, updated_at) VALUES (?, ?, ?, ?, ?)').bind(id, name, attempts, err, NOW.toISOString()).run();
  await add('1', 'huge.png', 3, 'file is larger than 20 MB');
  await add('2', 'blurry.jpg', 3, 'file is larger than 20 MB');
  await add('3', 'retry.jpg', 1, 'Drive download failed (500) for 3');
  const alerts = await collectAlerts(env, { now: NOW });
  const stuck = alerts.find((a) => a.id === 'ingest-stuck');
  assert.equal(stuck.severity, 'warning');
  assert.match(stuck.title, /2 files are stuck/);
  assert.match(stuck.detail, /too big/);
  await env.DB.prepare("INSERT INTO xm_ingest_error (drive_file_id, drive_name, attempts, last_error) VALUES ('9', 'scan.tiff', 3, 'unsupported image type image/tiff')").run();
  const mixed = (await collectAlerts(env, { now: NOW })).find((a) => a.id === 'ingest-stuck');
  assert.match(mixed.detail, /2 different reasons/);
  assert.ok(mixed.steps.some((s) => /PNG, JPG/.test(s)));
  assert.equal(stuck.items.length, 2);
  assert.ok(alerts.some((a) => a.id === 'ingest-retrying'));
  assert.equal(await retryStuckFiles(env.DB), 3);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM xm_ingest_error').first()).n, 1);
});

test('a Claude account problem is one critical alert whichever job hit it', async () => {
  const { env } = healthy();
  await allGood(env);
  await env.DB.prepare("INSERT INTO xm_ingest_error (drive_file_id, drive_name, attempts, last_error, updated_at) VALUES ('1','a.png',1,'Claude API error (400): Your credit balance is too low',?)").bind(NOW.toISOString()).run();
  await run(env, 'tag-upkeep', { ok: false, error: 'Claude API error (400): Your credit balance is too low' }, minutesAgo(30));
  const alerts = await collectAlerts(env, { now: NOW });
  const credit = alerts.filter((a) => a.id === 'claude-credit');
  assert.equal(credit.length, 1);
  assert.equal(credit[0].severity, 'critical');
  assert.match(credit[0].detail, /2 times/);
  assert.match(credit[0].steps[0], /Billing/);
});

test('a Drive listing of zero images while memes are published is critical', async () => {
  const { env } = healthy();
  await run(env, 'ingest', { ok: true, summary: { listed: 0 } }, minutesAgo(2));
  await run(env, 'tag-upkeep', { ok: true }, minutesAgo(60));
  await env.DB.prepare("INSERT INTO xm_post (slug,title,alt_text,image_key,mime_type,drive_file_id) VALUES ('a','A','a','a.png','image/png','x')").run();
  const alerts = await collectAlerts(env, { now: NOW });
  assert.equal(alerts[0].id, 'drive-empty');
  assert.equal(alerts[0].severity, 'critical');
});

test('a token spike warns, a normal day does not', async () => {
  const { env } = healthy();
  await allGood(env);
  const put = (day, tokens, model = 'main', job = 'captions') => env.DB.prepare('INSERT INTO xm_usage (day, job, model, calls, input_tokens, output_tokens) VALUES (?, ?, ?, 1, ?, 0)').bind(day, job, model, tokens).run();
  for (const d of ['2026-11-25', '2026-11-26', '2026-11-27']) await put(d, 50_000);
  await put('2026-11-28', 90_000);
  assert.ok(!ids(await collectAlerts(env, { now: NOW })).includes('usage-spike'));
  await put('2026-11-28', 900_000, 'main', 'rewrites');
  const spike = (await collectAlerts(env, { now: NOW })).find((a) => a.id === 'usage-spike');
  assert.equal(spike.severity, 'warning');
  assert.match(spike.detail, /990k tokens/);
});

test('the cheaper model quietly falling back to the main one is flagged', async () => {
  const { env } = healthy();
  await allGood(env);
  await env.DB.prepare("INSERT INTO xm_usage (day, job, model, calls, input_tokens, output_tokens) VALUES ('2026-11-28', 'tag-intros', 'main', 1, 100, 10)").run();
  assert.ok(ids(await collectAlerts(env, { now: NOW })).includes('light-fallback'));
});

test('failed sends and a bad Turnstile secret are recorded, shown, and cleared when fixed', async () => {
  const { env } = healthy({ SITE_URL: 'https://xennialmemes.com' });
  await allGood(env);
  const input = { name: 'Pat', email: 'pat@example.org', message: 'Please remove my meme.', token: 't' };
  const req = new Request('https://xennialmemes.com/api/site/contact', { method: 'POST' });
  env.EMAIL = {
    send: async () => {
      throw Object.assign(new Error('sender domain not verified'), { code: 'E_SENDER' });
    }
  };
  const res = await handleContact(env, req, input, { verifyTurnstile: async () => true, now: () => NOW });
  assert.equal(res.status, 502);
  const a = (await collectAlerts(env, { now: new Date() })).find((x) => x.id === 'contact-send');
  assert.equal(a.severity, 'critical');
  assert.match(a.detail, /E_SENDER: sender domain not verified/);
  assert.ok(a.steps.some((s) => /Email Sending/.test(s)));

  env.EMAIL = { send: async () => {} };
  await handleContact(env, req, input, { verifyTurnstile: async () => true, now: () => NOW });
  assert.ok(!ids(await collectAlerts(env, { now: new Date() })).includes('contact-send'));

  const bad = async () => ({ json: async () => ({ success: false, 'error-codes': ['invalid-input-secret'] }) });
  assert.equal(await verifyTurnstile(env, 'tok', '', bad), false);
  assert.ok(ids(await collectAlerts(env, { now: new Date() })).includes('turnstile-secret'));
  const good = async () => ({ json: async () => ({ success: true }) });
  await verifyTurnstile(env, 'tok', '', good);
  assert.ok(!ids(await collectAlerts(env, { now: new Date() })).includes('turnstile-secret'));
  // An ordinary failed token (a bot) is not an alert.
  await verifyTurnstile(env, 'tok', '', async () => ({ json: async () => ({ success: false, 'error-codes': ['invalid-input-response'] }) }));
  assert.ok(!ids(await collectAlerts(env, { now: new Date() })).includes('turnstile-secret'));
});

test('alerts are sorted most urgent first and summarized', async () => {
  const { env } = healthy({ TURNSTILE_SECRET: '', ANTHROPIC_API_KEY: '' });
  await allGood(env);
  const alerts = await collectAlerts(env, { now: NOW });
  assert.equal(alerts[0].severity, 'critical');
  assert.deepEqual(summarize(alerts), { critical: 1, warning: 1, info: 0, attention: 2 });
});

test('emails go out once per alert, again after the reminder period, and again after a recurrence', async () => {
  const { env, sent } = healthy({ ANTHROPIC_API_KEY: '' });
  await allGood(env);
  const check = async (at) => {
    await run(env, 'ingest', { ok: true, summary: { listed: 3 } }, at);
    await run(env, 'tag-upkeep', { ok: true }, at);
    return notifyAlerts(env, await collectAlerts(env, { now: at }), { now: at });
  };
  assert.equal((await check(NOW)).sent, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /^\[XennialMemes alert\] No Claude API key/);
  assert.match(sent[0].text, /ANTHROPIC_API_KEY/);
  assert.equal(sent[0].to, 'owner@example.net');
  assert.equal((await check(new Date(NOW.getTime() + 3600_000))).sent, 0);
  assert.equal((await check(new Date(NOW.getTime() + 25 * 3600_000))).sent, 1);
  env.ANTHROPIC_API_KEY = 'fixed';
  await notifyAlerts(env, await collectAlerts(env, { now: NOW }), { now: NOW });
  env.ANTHROPIC_API_KEY = '';
  assert.equal((await check(new Date(NOW.getTime() + 26 * 3600_000))).sent, 1);
});

test('info alerts never email, and ALERT_EMAILS=off silences everything', async () => {
  const a = healthy();
  assert.equal((await notifyAlerts(a.env, await collectAlerts(a.env, { now: NOW }), { now: NOW })).sent, 0);
  const b = healthy({ ANTHROPIC_API_KEY: '', ALERT_EMAILS: 'off' });
  assert.equal((await notifyAlerts(b.env, await collectAlerts(b.env, { now: NOW }), { now: NOW })).sent, 0);
  assert.equal(b.sent.length, 0);
});

test('checkAndNotify is throttled to every 30 minutes unless forced', async () => {
  const { env, sent } = healthy({ ANTHROPIC_API_KEY: '' });
  await allGood(env);
  assert.ok(await checkAndNotify(env, { now: NOW }));
  assert.equal(await checkAndNotify(env, { now: new Date(NOW.getTime() + 5 * 60_000) }), null);
  assert.ok(await checkAndNotify(env, { now: new Date(NOW.getTime() + 5 * 60_000), force: true }));
  assert.equal(sent.length, 1);
});

test('the alerts API is for admins only, and the page is noindex', async () => {
  const { env } = healthy();
  await run(env, 'ingest', { ok: true, summary: { listed: 3 } }, new Date());
  await run(env, 'tag-upkeep', { ok: true }, new Date());
  const deps = { verifySession: (t) => (t === 'admin' ? { personId: 1, level: 3, roles: ['r'] } : null), adminRoleId: 'r', loginEnabled: true };
  const call = (path, opts) => handleSite(request(path, opts), env, deps);
  assert.equal((await call('/api/site/admin/alerts')).status, 403);
  const asAdmin = await call('/api/site/admin/alerts', { session: 'admin' });
  assert.equal(asAdmin.status, 200);
  const body = await asAdmin.json();
  assert.deepEqual(body.alerts, []);
  assert.equal(body.counts.attention, 0);
  const retry = await call('/api/site/admin/alerts/retry-stuck', { method: 'POST', session: 'admin' });
  assert.equal((await retry.json()).requeued, 0);
  const page = await call('/admin/alerts');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<meta name="robots" content="noindex/);
});

test('manual ingest and upkeep runs update the job record', async () => {
  const { env } = healthy();
  const deps = {
    verifySession: () => ({ personId: 1, level: 3, roles: ['r'] }),
    adminRoleId: 'r',
    loginEnabled: true,
    runIngest: async () => ({ listed: 4, created: [{}], failed: [], pending: 0, removed: 0 }),
    runTagUpkeep: async () => {
      throw new Error('Claude API error (401): invalid x-api-key');
    }
  };
  await handleSite(request('/api/site/admin/ingest', { method: 'POST', session: 'x' }), env, deps);
  await handleSite(request('/api/site/admin/tags/upkeep', { method: 'POST', session: 'x' }), env, deps);
  const ingest = await env.DB.prepare("SELECT * FROM xm_job_run WHERE job = 'ingest'").first();
  assert.equal(JSON.parse(ingest.summary).created, 1);
  const upkeep = await env.DB.prepare("SELECT * FROM xm_job_run WHERE job = 'tag-upkeep'").first();
  assert.equal(upkeep.failures, 1);
});
