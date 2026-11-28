/**
 * Alerts for failures that would otherwise be silent: a cron job that stopped or
 * keeps failing, files stuck in the ingest queue, a Claude account problem, a contact
 * form that cannot send, a token spike, missing settings. Each alert says what
 * happened, why it usually happens and what to do about it.
 *
 * Nothing here calls Claude or any outside service. Alerts are worked out from
 * the site's own records when /admin/alerts is opened, and from the cron job
 * after each run (to send one email when something new breaks).
 */
import { analyticsConfigured } from './analytics.js';
import { missingSettings } from './contact.js';
import { getState, setState } from './db.js';
import { countReviews } from './dupes.js';

export const SEVERITY_ORDER = { critical: 0, warning: 1, info: 2 };
const MIN = 60_000;
const HOUR = 60 * MIN;

/** Jobs that report in, with how late they may be before they count as stalled. */
export const JOB_SCHEDULE = {
  ingest: { label: 'Drive ingest', every: '10 minutes', stalledAfter: 35 * MIN },
  'tag-upkeep': { label: 'Daily tag upkeep', every: 'day at 08:23 UTC', stalledAfter: 27 * HOUR }
};

const MIGRATE = 'Run `npm run db:migrate:remote`, then deploy.';
const TAIL = 'Run `npx wrangler tail` and reproduce the problem to see the live error.';

/* ---- recording ---------------------------------------------------------- */

/** Notes the outcome of one scheduled run. Never throws: reporting must not break a job. */
export async function recordJobRun(db, job, { ok, error, summary } = {}, now = new Date()) {
  const at = now.toISOString();
  try {
    await db
      .prepare(
        `INSERT INTO xm_job_run (job, last_run_at, last_ok_at, last_error, last_error_at, failures, summary)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (job) DO UPDATE SET
           last_run_at = excluded.last_run_at,
           last_ok_at = COALESCE(excluded.last_ok_at, last_ok_at),
           last_error = excluded.last_error,
           last_error_at = COALESCE(excluded.last_error_at, last_error_at),
           failures = CASE WHEN excluded.failures = 0 THEN 0 ELSE failures + 1 END,
           summary = COALESCE(excluded.summary, summary)`
      )
      .bind(job, at, ok ? at : null, ok ? null : String(error || 'unknown error').slice(0, 1000), ok ? null : at, ok ? 0 : 1, ok && summary ? JSON.stringify(summary).slice(0, 2000) : null)
      .run();
  } catch {
    // Not migrated yet: the alerts page says so.
  }
}

/** Notes a problem seen while serving a request. Never throws. */
export async function recordIssue(db, key, detail, now = new Date()) {
  const at = now.toISOString();
  try {
    await db
      .prepare(
        `INSERT INTO xm_issue (key, first_at, last_at, count, detail) VALUES (?, ?, ?, 1, ?)
         ON CONFLICT (key) DO UPDATE SET last_at = excluded.last_at, count = count + 1, detail = excluded.detail`
      )
      .bind(key, at, at, String(detail || '').slice(0, 500))
      .run();
  } catch {
    // Ignored on purpose.
  }
}

/** The thing works again: forget the problem. */
export async function clearIssue(db, key) {
  try {
    await db.prepare('DELETE FROM xm_issue WHERE key = ?').bind(key).run();
  } catch {
    // Ignored on purpose.
  }
}

/* ---- explaining errors -------------------------------------------------- */

const RULES = [
  [/credit balance|billing|insufficient (funds|credit)/i, 'credit', 'The Anthropic account has run out of credit.', ['Open console.anthropic.com, go to Billing and add credit (or raise the spending limit).', 'Jobs recover on their own on the next run; files that already gave up need "Retry stuck files".']],
  [/Claude API error \(401\)|invalid x-api-key|authentication_error|ANTHROPIC_API_KEY is not set/i, 'auth', 'Claude rejected the API key, or the key is not set.', ['Create or copy a key at console.anthropic.com, API keys.', 'Run `npx wrangler secret put ANTHROPIC_API_KEY` and paste it with no spaces or quotes. Secrets apply without a redeploy.', 'Check the key was not deleted or restricted to another workspace.']],
  [/Claude API error \(403\)|permission_error/i, 'permission', 'The API key is not allowed to use this model.', ['At console.anthropic.com check that the key\'s workspace has access to the models named in CLAUDE_MODEL and CLAUDE_MODEL_LIGHT (wrangler.jsonc).', 'Or switch to a model your account can use and deploy.']],
  [/Claude API error \(404\)|Claude API error \(400\).*\bmodel\b|not_found_error/i, 'model', 'The model name was not accepted.', ['Open wrangler.jsonc and check CLAUDE_MODEL and CLAUDE_MODEL_LIGHT against the model list at docs.claude.com.', 'Fix the name and deploy. If only the light model is wrong, the site retries on the main model, which works but costs more.']],
  [/Claude API error \(429\)|rate.?limit/i, 'ratelimit', 'Claude is rate limiting the site.', ['This usually clears by itself; the next run retries.', 'If it keeps happening, lower INGEST_BATCH in wrangler.jsonc so each run asks for less, or raise your rate limits at console.anthropic.com.']],
  [/Claude API error \((5\d\d)\)|overloaded|Couldn't reach the Claude API|timed out|aborted/i, 'transient', 'Claude (or the network path to it) had a temporary problem.', ['Nothing to do: the next run retries.', 'If it lasts more than an hour, check status.anthropic.com.']],
  [/ran out of room/i, 'toolong', 'Claude\'s answer for this image did not fit, even after a second try.', ['Retry the file once. If it fails again, the image is probably very dense; replace it with a simpler or smaller copy in Drive.']],
  [/declined to describe/i, 'refusal', 'Claude declined to describe this image.', ['Look at the image in Drive. If it is not something the site should publish, remove it from the folder.', 'Otherwise replace it with a cropped or re-saved copy and retry.']],
  [/not JSON|returned no .* output/i, 'badreply', 'Claude answered in a form the site could not read.', ['Retry; this is usually a one-off.', 'If it repeats for every file, check the model name in wrangler.jsonc, then run `npx wrangler tail` for the raw error.']],
  [/larger than \d+ MB|too large to caption/i, 'toolarge', 'The image file is too big to process.', ['Export a smaller copy (under about 7 MB) and upload it to the Drive folder in place of the big one.', 'Or add the Images binding in wrangler.jsonc so big files are shrunk automatically.']],
  [/unsupported image type/i, 'unsupported', 'The file type is not one the site handles.', ['Re-save the file as PNG, JPG, WebP or GIF and upload that copy to Drive.']],
  [/GOOGLE_SERVICE_ACCOUNT_JSON/i, 'drivekey', 'The Google service account key is missing or damaged.', ['In Google Cloud, create a new JSON key for the service account.', 'Run `npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON` and paste the whole key (or its base64) in one piece.']],
  [/Google token exchange failed|Drive list failed \(401\)/i, 'googleauth', 'Google would not sign the site in.', ['Check the service account still exists and its key was not deleted or rotated in Google Cloud.', 'If you made a new key, set it again with `npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON`.', 'Also check the Google Drive API is still enabled for the project.']],
  [/Drive list failed \((403|404)\)|DRIVE_FOLDER_ID/i, 'folder', 'The site cannot see the Drive folder.', ['Open the folder in Drive and share it (Viewer is enough) with the service account\'s email address.', 'Check DRIVE_FOLDER_ID in wrangler.jsonc is the last part of the folder\'s URL.']],
  [/Drive download failed/i, 'download', 'Drive would not hand over this file.', ['Make sure the file is not in the trash and is still inside the shared folder.', 'Usually temporary; the file is retried.']],
  [/MEDIA R2/i, 'r2', 'The MEDIA image bucket is not connected.', ['Check the `r2_buckets` entry named MEDIA in wrangler.jsonc, that the bucket exists, and deploy.']],
  [/no such (table|column)/i, 'migrate', 'The database is missing a table or column that this version needs.', [MIGRATE]]
];

/** What a raw error message means and what to do. Always returns something useful. */
export function explainError(text) {
  const t = String(text || '');
  for (const [pattern, kind, cause, steps] of RULES) if (pattern.test(t)) return { kind, cause, steps };
  return { kind: 'unknown', cause: 'An error this page does not recognise.', steps: [TAIL, 'Search for the message above, or paste it to Claude with the file or job it came from.'] };
}

/* ---- the checks --------------------------------------------------------- */

const ago = (ms) => {
  if (ms < 90 * MIN) {
    const m = Math.max(1, Math.round(ms / MIN));
    return `${m} minute${m === 1 ? '' : 's'} ago`;
  }
  if (ms < 48 * HOUR) return `${Math.round(ms / HOUR)} hours ago`;
  return `${Math.round(ms / (24 * HOUR))} days ago`;
};
const safe = async (fn, fallback) => {
  try {
    return await fn();
  } catch {
    return fallback;
  }
};
const clip = (s, n = 220) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
const SETTING_STEPS = {
  'the EMAIL send binding': 'Add `"send_email": [{ "name": "EMAIL" }]` to wrangler.jsonc and onboard the domain under Email Sending in the Cloudflare dashboard.',
  CONTACT_TO: 'Run `npx wrangler secret put CONTACT_TO` and enter the address messages should go to.',
  TURNSTILE_SITE_KEY: 'Create a Turnstile widget in the Cloudflare dashboard, then put its site key in wrangler.jsonc under vars and deploy.',
  TURNSTILE_SECRET: 'Run `npx wrangler secret put TURNSTILE_SECRET` with the widget\'s secret key.'
};

/** Everything that currently needs attention, most urgent first. */
export async function collectAlerts(env, { now = new Date() } = {}) {
  const db = env.DB;
  const alerts = [];
  const add = (a) => alerts.push({ steps: [], ...a });
  const nowMs = now.getTime();

  /* Settings that make a whole feature impossible. */
  if (!env.ANTHROPIC_API_KEY) add({ id: 'config-claude-key', severity: 'critical', title: 'No Claude API key', detail: 'New memes cannot be captioned and tag upkeep cannot run.', steps: explainError('ANTHROPIC_API_KEY is not set').steps });
  if (!env.DRIVE_FOLDER_ID || !env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    add({ id: 'config-drive', severity: 'critical', title: 'Google Drive is not set up', detail: `Missing: ${[!env.DRIVE_FOLDER_ID && 'DRIVE_FOLDER_ID', !env.GOOGLE_SERVICE_ACCOUNT_JSON && 'GOOGLE_SERVICE_ACCOUNT_JSON'].filter(Boolean).join(', ')}. No new memes will arrive.`, steps: ['Set DRIVE_FOLDER_ID in wrangler.jsonc (the last part of the folder\'s URL) and deploy.', 'Run `npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON` with the service account\'s JSON key, and share the folder with that account\'s email.'] });
  }
  if (!env.MEDIA) add({ id: 'config-media', severity: 'critical', title: 'The image bucket is not connected', detail: 'The MEDIA R2 binding is missing, so images cannot be stored or shown.', steps: explainError('MEDIA R2').steps });
  if (!env.SESSION_SECRET) add({ id: 'config-login', severity: 'critical', title: 'Login is turned off', detail: 'SESSION_SECRET is missing, so nobody (including you) can log in, favorite or comment.', steps: ['Run `npx e9core setup` (it writes SESSION_SECRET to .env), then `npx wrangler secret put SESSION_SECRET` with that value.', 'Check `/api/site/me` after logging in.'] });
  const contactMissing = missingSettings(env);
  if (contactMissing.length) {
    add({ id: 'config-contact', severity: 'warning', title: 'The contact form is switched off', detail: `Visitors see "not set up yet". Missing: ${contactMissing.join(', ')}. Takedown requests cannot reach you until this is fixed.`, steps: contactMissing.map((m) => SETTING_STEPS[m]).filter(Boolean) });
  }
  if (!analyticsConfigured(env)) {
    add({ id: 'config-analytics', severity: 'info', title: 'Stats are not fully connected', detail: `Missing: ${[!env.ANALYTICS && 'the ANALYTICS binding', !env.CF_ACCOUNT_ID && 'CF_ACCOUNT_ID', !env.CF_ANALYTICS_TOKEN && 'CF_ANALYTICS_TOKEN'].filter(Boolean).join(', ')}. Visits are still counted if the binding exists, but the Stats tab cannot read them.`, steps: ['Run `npx wrangler secret put CF_ACCOUNT_ID` and `npx wrangler secret put CF_ANALYTICS_TOKEN` (an API token with Account Analytics: Read). See "Site stats" in the README.'] });
  }

  /* Scheduled jobs. */
  const jobs = await safe(async () => new Map((await db.prepare('SELECT * FROM xm_job_run').all()).results.map((r) => [r.job, r])), null);
  if (!jobs) {
    add({ id: 'migrate', severity: 'critical', title: 'Alert tracking is not set up', detail: 'The database is missing the tables this tab reads, so nothing below can be trusted.', steps: [MIGRATE] });
  } else {
    for (const [job, { label, every, stalledAfter }] of Object.entries(JOB_SCHEDULE)) {
      const row = jobs.get(job);
      if (!row) {
        add({ id: `${job}-unseen`, severity: 'info', title: `${label} has not reported yet`, detail: `It runs every ${every}. This is normal for the first few minutes after a deploy.`, steps: ['If it is still here after an hour, check that the cron triggers in wrangler.jsonc are present and that the deploy finished (`npx wrangler deployments list`).'] });
        continue;
      }
      const age = nowMs - new Date(row.last_run_at).getTime();
      const why = row.last_error ? explainError(row.last_error) : null;
      if (age > stalledAfter) {
        add({ id: `${job}-stalled`, severity: job === 'ingest' ? 'critical' : 'warning', title: `${label} has stopped running`, detail: `Last run ${ago(age)}; it should run every ${every}.${row.last_error ? ` That run failed: ${why.cause}` : ''}`, error: row.last_error || undefined, steps: [...(why ? why.steps : []), 'In the Cloudflare dashboard open Workers, this Worker, Settings, Triggers and confirm the cron schedules are listed.', 'Check Workers Observability logs for errors, and that the account has not hit a Workers limit.', 'Redeploying (`npx wrangler deploy`) re-registers the schedules.'] });
      } else if (row.failures > 0) {
        add({ id: `${job}-failing`, severity: row.failures >= 3 || job === 'ingest' ? 'critical' : 'warning', title: `${label} is failing`, detail: `${row.failures} run${row.failures === 1 ? '' : 's'} in a row failed, most recently ${ago(nowMs - new Date(row.last_error_at || row.last_run_at).getTime())}. ${why.cause}`, error: row.last_error, steps: why.steps, action: job === 'ingest' ? { type: 'ingest-now', label: 'Run ingest now' } : undefined });
      }
    }

    // Drive suddenly looks empty while the site has memes: almost always a sharing mistake.
    const ingest = jobs.get('ingest');
    const summary = safe(() => JSON.parse(ingest?.summary || 'null'), null);
    const s = await summary;
    if (s && s.listed === 0) {
      const published = await safe(async () => (await db.prepare("SELECT COUNT(*) AS n FROM xm_post WHERE status = 'published'").first()).n, 0);
      if (published > 0) add({ id: 'drive-empty', severity: 'critical', title: 'Drive shows no images', detail: `The folder lists 0 images but ${published} memes are published. The site keeps them (an empty listing is never trusted), but new uploads will not be noticed.`, steps: ['Open the Drive folder and check images are still there and not in a subfolder.', 'Check the folder is still shared with the service account (Share, then look for its email).', 'Check DRIVE_FOLDER_ID in wrangler.jsonc still points at the right folder.'] });
    }
    if (s && s.pending >= 20) add({ id: 'ingest-backlog', severity: 'info', title: `${s.pending} memes are waiting to be added`, detail: 'The site adds a few every 10 minutes (INGEST_BATCH), so a big upload takes a while.', steps: ['Nothing to fix. To go faster use "Run ingest now" a few times, or raise INGEST_BATCH in wrangler.jsonc.'], action: { type: 'ingest-now', label: 'Run ingest now' } });
  }

  /* Files the ingest gave up on, or is retrying. */
  const errs = await safe(async () => (await db.prepare('SELECT drive_name, attempts, last_error, updated_at FROM xm_ingest_error ORDER BY updated_at DESC LIMIT 200').all()).results, []);
  const stuck = errs.filter((e) => e.attempts >= 3);
  const retrying = errs.filter((e) => e.attempts < 3);
  if (stuck.length) {
    const kinds = new Map();
    for (const e of stuck) {
      const x = explainError(e.last_error);
      if (!kinds.has(x.kind)) kinds.set(x.kind, { ...x, files: [] });
      kinds.get(x.kind).files.push(e);
    }
    const ranked = [...kinds.values()].sort((a, b) => b.files.length - a.files.length);
    const [first] = ranked;
    // One cause: give all its steps. Several: one lead step per cause, so each file's problem is covered.
    const fixes = ranked.length === 1 ? first.steps : ranked.slice(0, 3).map((x) => `${x.cause} ${x.steps[0]}`);
    add({
      id: 'ingest-stuck',
      severity: 'warning',
      title: `${stuck.length} file${stuck.length === 1 ? ' is' : 's are'} stuck and will not be retried`,
      detail: `Each failed 3 times, so the site stopped trying.${ranked.length === 1 ? ` Cause: ${first.cause}` : ` They failed for ${ranked.length} different reasons, listed below.`}`,
      items: stuck.slice(0, 8).map((e) => `${e.drive_name || '(unnamed file)'}: ${clip(e.last_error)}`),
      steps: [...fixes, 'After fixing the cause, use "Retry stuck files" to put them back in the queue. Replacing a file in Drive with a new upload also works on its own.'],
      action: { type: 'retry-stuck', label: 'Retry stuck files' }
    });
  }
  if (retrying.length) add({ id: 'ingest-retrying', severity: 'info', title: `${retrying.length} file${retrying.length === 1 ? ' hit' : 's hit'} an error and will be retried`, detail: 'Each file gets 3 tries on separate runs. This clears by itself if the cause was temporary.', items: retrying.slice(0, 5).map((e) => `${e.drive_name || '(unnamed file)'}: ${clip(e.last_error)}`) });

  /* New files held back as possible duplicates. */
  const waiting = await countReviews(db);
  if (waiting) {
    add({ id: 'duplicates-review', severity: 'warning', title: `${waiting} new file${waiting === 1 ? ' is' : 's are'} waiting for a duplicate check`, detail: 'They look almost the same as memes already on the site, so they were not captioned or published. Nothing is lost; they stay in Drive.', steps: ['Open Duplicates, compare each with the meme it resembles, and choose "Not a duplicate, add it" or "Skip it".'], link: { href: '/admin/duplicates', label: 'Open Duplicates' } });
  }

  /* Claude problems, whichever job ran into them. */
  const failedRewrites = await safe(async () => (await db.prepare("SELECT error, created_at FROM xm_rewrite WHERE status = 'failed' ORDER BY created_at DESC LIMIT 50").all()).results, []);
  if (failedRewrites.length) {
    add({ id: 'rewrites-failed', severity: 'info', title: `${failedRewrites.length} voice rewrite${failedRewrites.length === 1 ? '' : 's'} failed`, detail: clip(explainError(failedRewrites[0].error).cause), error: clip(failedRewrites[0].error, 300), steps: ['Open Voice rewrites, read "Why some failed", then use "Retry failed".'], link: { href: '/admin/rewrites', label: 'Open Voice rewrites' } });
  }
  const dayAgo = new Date(nowMs - 24 * HOUR).toISOString();
  const recentErrors = [
    ...errs.filter((e) => e.updated_at >= dayAgo).map((e) => e.last_error),
    ...[...(jobs?.values() || [])].filter((j) => j.last_error && (j.last_error_at || '') >= dayAgo).map((j) => j.last_error),
    ...failedRewrites.filter((r) => r.created_at >= dayAgo).map((r) => r.error)
  ];
  const accountKinds = { credit: 'critical', auth: 'critical', permission: 'critical', model: 'critical', ratelimit: 'warning' };
  const seen = new Map();
  for (const text of recentErrors) {
    const x = explainError(text);
    if (accountKinds[x.kind] && !seen.has(x.kind)) seen.set(x.kind, { ...x, error: text, n: 0 });
    if (seen.has(x.kind)) seen.get(x.kind).n++;
  }
  for (const [kind, x] of seen) {
    add({ id: `claude-${kind}`, severity: accountKinds[kind], title: { credit: 'Claude account is out of credit', auth: 'Claude rejected the API key', permission: 'Claude denied access to the model', model: 'Claude does not recognise the model name', ratelimit: 'Claude is rate limiting the site' }[kind], detail: `${x.cause} Seen ${x.n} time${x.n === 1 ? '' : 's'} in the last 24 hours.`, error: clip(x.error, 300), steps: x.steps });
  }

  /* Token use: a fallback that costs more, and sudden spikes. */
  const usage = await safe(async () => (await db.prepare('SELECT * FROM xm_usage WHERE day >= ?').bind(new Date(nowMs - 8 * 24 * HOUR).toISOString().slice(0, 10)).all()).results, []);
  const light = env.CLAUDE_MODEL_LIGHT;
  if (light && light !== env.CLAUDE_MODEL) {
    const threeDays = new Date(nowMs - 3 * 24 * HOUR).toISOString().slice(0, 10);
    const fell = usage.filter((r) => r.day >= threeDays && ['tag-intros', 'tag-examples'].includes(r.job) && r.model !== light && r.model !== 'estimate');
    if (fell.length) add({ id: 'light-fallback', severity: 'info', title: 'The cheaper model is not being used', detail: `Tag intros or examples ran on ${[...new Set(fell.map((r) => r.model))].join(', ')} instead of ${light}, so the site is paying for the larger model and a wasted first try.`, steps: ['Check CLAUDE_MODEL_LIGHT in wrangler.jsonc is a valid model name for your account; it may not support structured outputs.', 'Or set CLAUDE_MODEL_LIGHT to the same value as CLAUDE_MODEL to stop the wasted retry.'] });
  }
  const today = now.toISOString().slice(0, 10);
  const perDay = new Map();
  for (const r of usage) if (r.model !== 'estimate') perDay.set(r.day, (perDay.get(r.day) || 0) + r.input_tokens + r.output_tokens + r.cache_write_tokens + r.cache_read_tokens);
  const history = [...perDay].filter(([d]) => d < today).map(([, n]) => n);
  const todayTotal = perDay.get(today) || 0;
  if (history.length >= 3) {
    const avg = history.reduce((a, b) => a + b, 0) / history.length;
    if (todayTotal > 200_000 && todayTotal > avg * 3) {
      add({ id: 'usage-spike', severity: 'warning', title: 'Claude use is far above normal today', detail: `${Math.round(todayTotal / 1000).toLocaleString('en-US')}k tokens so far today against a ${Math.round(avg / 1000).toLocaleString('en-US')}k daily average over the last ${history.length} days.`, steps: ['Open Stats, then "Claude usage", to see which job is responsible.', 'Captions: a large upload is the usual reason, and is fine. Rewrites and tag jobs: check nobody left "Propose 5 more" or a consolidation running.', 'If it looks like a loop, remove the Drive folder\'s sharing or unset ANTHROPIC_API_KEY (`npx wrangler secret delete ANTHROPIC_API_KEY`) until you find it.'], link: { href: '/admin/stats', label: 'Open Stats' } });
    }
  }

  /* Problems the site noticed while serving visitors. */
  const issues = await safe(async () => (await db.prepare('SELECT * FROM xm_issue WHERE last_at >= ?').bind(dayAgo).all()).results, []);
  for (const i of issues) {
    if (i.key === 'contact-send') {
      add({ id: 'contact-send', severity: 'critical', title: 'Contact form messages are not being delivered', detail: `${i.count} message${i.count === 1 ? '' : 's'} could not be sent since ${i.first_at.slice(0, 16).replace('T', ' ')} UTC. Visitors see "could not be sent", and the message is lost. Last error: ${i.detail}`, steps: ['In the Cloudflare dashboard open Email, Email Sending and check the domain is onboarded and its DNS records (SPF, DKIM) show as verified.', 'The sender is CONTACT_FROM, or contact@ your domain: it must be on the onboarded domain.', 'On a free plan the destination (CONTACT_TO) must be a verified address; check its verification email was confirmed.', 'Run `npx wrangler tail`, send a test from /contact and read the `contact: send failed` line for the error code.'], link: { href: '/contact', label: 'Send a test message' } });
    } else if (i.key === 'turnstile-secret') {
      add({ id: 'turnstile-secret', severity: 'critical', title: 'The spam check is rejecting every visitor', detail: `Turnstile says the secret key is wrong or missing, so nobody can send a message. Last response: ${i.detail}`, steps: ['In the Cloudflare dashboard open Turnstile, your widget, and copy its Secret key.', 'Run `npx wrangler secret put TURNSTILE_SECRET` and paste it.', 'Check TURNSTILE_SITE_KEY in wrangler.jsonc belongs to the same widget and that the widget lists your domain.'] });
    }
  }

  return alerts.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
}

/** Counts by severity, for the tab and nav badges. */
export function summarize(alerts) {
  const counts = { critical: 0, warning: 0, info: 0 };
  for (const a of alerts) counts[a.severity]++;
  return { ...counts, attention: counts.critical + counts.warning };
}

/* ---- email -------------------------------------------------------------- */

const REMIND_AFTER = { critical: 24 * HOUR, warning: 72 * HOUR };
export const ALERT_SUBJECT_PREFIX = '[XennialMemes alert]';

/**
 * Emails the owner about critical and warning alerts, at most once per alert per day (critical) or
 * three days (warning), in one message. Alerts that clear are forgotten, so a recurrence emails
 * again. Needs the EMAIL binding and CONTACT_TO; ALERT_EMAILS = "off" turns it off.
 */
export async function notifyAlerts(env, alerts, { now = new Date() } = {}) {
  const db = env.DB;
  const live = alerts.filter((a) => a.severity !== 'info');
  try {
    const rows = (await db.prepare("SELECT key FROM xm_state WHERE key LIKE 'alert-mail:%'").all()).results;
    for (const r of rows) {
      if (!live.some((a) => `alert-mail:${a.id}` === r.key)) await db.prepare('DELETE FROM xm_state WHERE key = ?').bind(r.key).run();
    }
  } catch {
    return { sent: 0 };
  }
  if (env.ALERT_EMAILS === 'off' || !env.EMAIL || !env.CONTACT_TO || !live.length) return { sent: 0 };

  const due = [];
  for (const a of live) {
    const last = await getState(db, `alert-mail:${a.id}`);
    if (!last || now.getTime() - new Date(last).getTime() >= REMIND_AFTER[a.severity]) due.push(a);
  }
  if (!due.length) return { sent: 0 };

  const site = String(env.SITE_URL || 'https://xennialmemes.com').replace(/\/$/, '');
  const text = [
    ...due.flatMap((a) => [`${a.severity.toUpperCase()}: ${a.title}`, a.detail, ...(a.error ? [`Error: ${a.error}`] : []), ...a.steps.map((s, i) => `  ${i + 1}. ${s.replace(/`/g, '')}`), '']),
    `Everything is listed at ${site}/admin/alerts`,
    `To stop these emails set ALERT_EMAILS to "off" in wrangler.jsonc.`
  ].join('\n');
  try {
    await env.EMAIL.send({
      to: env.CONTACT_TO,
      from: { email: env.CONTACT_FROM || `contact@${new URL(site).hostname}`, name: 'Xennial Memes site' },
      subject: `${ALERT_SUBJECT_PREFIX} ${due[0].title}${due.length > 1 ? ` (+${due.length - 1} more)` : ''}`.slice(0, 200),
      text
    });
  } catch (err) {
    console.error('alerts: email failed', err?.code || '', err?.message || err);
    return { sent: 0 };
  }
  for (const a of due) await setState(db, `alert-mail:${a.id}`, now.toISOString());
  return { sent: due.length };
}

/** After a cron run: look for problems and email new ones. Checks at most every 30 minutes. */
export async function checkAndNotify(env, { now = new Date(), force = false } = {}) {
  try {
    const last = await getState(env.DB, 'alert-check-at');
    if (!force && last && now.getTime() - new Date(last).getTime() < 30 * MIN) return null;
    await setState(env.DB, 'alert-check-at', now.toISOString());
    const alerts = await collectAlerts(env, { now });
    await notifyAlerts(env, alerts, { now });
    return summarize(alerts);
  } catch (err) {
    console.error('alerts: check failed', err?.message || err);
    return null;
  }
}

/** Puts files the ingest gave up on back in the queue. Returns how many. */
export async function retryStuckFiles(db) {
  const res = await db.prepare('DELETE FROM xm_ingest_error WHERE attempts >= 3').run();
  // The folder fingerprint is only saved after a clean run, but clearing it makes sure the next run looks.
  await db.prepare("DELETE FROM xm_state WHERE key = 'drive_fp'").run();
  return res.meta?.changes || 0;
}
