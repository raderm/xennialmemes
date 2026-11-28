import { clearIssue, recordIssue } from './alerts.js';

/**
 * Contact form: checks a message and emails it to the site owner.
 *
 * The recipient is never in the code or the repo. It comes from the
 * CONTACT_TO secret (`npx wrangler secret put CONTACT_TO`), and mail goes
 * out through the EMAIL send binding (Cloudflare Email Service). Messages are
 * not stored on the site.
 *
 * Spam defences, lightest first: a hidden field only bots fill in, Cloudflare
 * Turnstile (invisible unless it has doubts), and a cap on messages per hour.
 */
export const SUBJECT_PREFIX = '[XennialMemes site message]';
export const LIMITS = { name: 80, email: 254, message: 5000, minMessage: 10, perHour: 10 };

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]{2,}$/;
const SLUG_RE = /^[a-z0-9-]{1,100}$/;
const TURNSTILE_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

/** One line of plain text: control characters (including line breaks) become spaces. */
export const oneLine = (value, max) =>
  String(value ?? '')
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

export const isSlug = (value) => SLUG_RE.test(String(value || ''));

/** Which settings are missing for the form to work. Empty when it is ready. */
export function missingSettings(env) {
  return [!env.EMAIL && 'the EMAIL send binding', !env.CONTACT_TO && 'CONTACT_TO', !env.TURNSTILE_SITE_KEY && 'TURNSTILE_SITE_KEY', !env.TURNSTILE_SECRET && 'TURNSTILE_SECRET'].filter(Boolean);
}

export async function verifyTurnstile(env, token, ip, fetchImpl = fetch) {
  if (!token) return false;
  const body = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: String(token).slice(0, 2048) });
  if (ip) body.set('remoteip', ip);
  try {
    const res = await fetchImpl(TURNSTILE_URL, { method: 'POST', body });
    const result = await res.json();
    // A wrong secret rejects every visitor: say so on /admin/alerts. A bad token alone is just a bot.
    const codes = result['error-codes'] || [];
    if (codes.some((c) => /input-secret/.test(c))) await recordIssue(env.DB, 'turnstile-secret', codes.join(', '));
    else if (result.success) await clearIssue(env.DB, 'turnstile-secret');
    return !!result.success;
  } catch {
    return false;
  }
}

/** Counts this hour's messages in xm_state; false once the cap is reached. */
async function underHourlyCap(db, now = new Date()) {
  const bucket = `contact:${now.toISOString().slice(0, 13)}`;
  try {
    const row = await db
      .prepare(
        `INSERT INTO xm_state (key, value) VALUES (?, '1')
         ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1
         RETURNING value`
      )
      .bind(bucket)
      .first();
    // Old hours are no use; keep the table tidy.
    await db.prepare("DELETE FROM xm_state WHERE key LIKE 'contact:%' AND key < ?").bind(bucket).run();
    return Number(row?.value) <= LIMITS.perHour;
  } catch {
    return true; // A missing cache table must not block a real person.
  }
}

/** Validated fields from the form, or { error }. */
export function readMessage(input) {
  const name = oneLine(input.name, LIMITS.name);
  const email = oneLine(input.email, LIMITS.email);
  const message = String(input.message ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  const about = isSlug(input.about) ? String(input.about) : '';
  if (!name) return { error: 'Add your name.' };
  if (!EMAIL_RE.test(email)) return { error: 'Add an email address where we can reach you.' };
  if (message.length < LIMITS.minMessage) return { error: 'Write a little more so we know how to help.' };
  if (message.length > LIMITS.message) return { error: `Keep the message under ${LIMITS.message} characters.` };
  return { name, email, message, about };
}

/**
 * Handles one submission. Returns { status, body }; the API route sends it as JSON.
 * deps.verifyTurnstile and deps.now exist so tests need no network.
 */
export async function handleContact(env, request, input, deps = {}) {
  const missing = missingSettings(env);
  if (missing.length) return { status: 503, body: { error: 'The contact form is not set up yet.' } };

  // A filled-in hidden field means a bot. Say thanks and send nothing.
  if (String(input.website || '').trim()) return { status: 200, body: { ok: true } };

  const origin = request.headers.get('origin');
  if (origin && new URL(origin).host !== new URL(request.url).host) return { status: 403, body: { error: 'Send this from the site.' } };

  const fields = readMessage(input);
  if (fields.error) return { status: 400, body: { error: fields.error } };

  const ip = request.headers.get('cf-connecting-ip') || '';
  const human = await (deps.verifyTurnstile || verifyTurnstile)(env, input.token, ip);
  if (!human) return { status: 400, body: { error: 'The spam check did not pass. Reload the page and try again.' } };

  if (!(await underHourlyCap(env.DB, deps.now?.()))) {
    return { status: 429, body: { error: 'A lot of messages came in just now. Try again in an hour.' } };
  }

  const site = String(env.SITE_URL || 'https://xennialmemes.com').replace(/\/$/, '');
  const host = new URL(site).hostname;
  const subject = `${SUBJECT_PREFIX} ${fields.about ? `Re: ${fields.about} ` : ''}from ${fields.name}`.slice(0, 200);
  const text = [
    `From: ${fields.name} <${fields.email}>`,
    ...(fields.about ? [`About: ${site}/p/${fields.about}`] : []),
    '',
    fields.message,
    '',
    '--',
    `Sent from the contact form at ${site}/contact. Reply to answer ${fields.name}.`
  ].join('\n');
  try {
    await env.EMAIL.send({
      to: env.CONTACT_TO,
      from: { email: env.CONTACT_FROM || `contact@${host}`, name: 'Xennial Memes site' },
      replyTo: { email: fields.email, name: fields.name },
      subject,
      text
    });
  } catch (err) {
    console.error('contact: send failed', err?.code || '', err?.message || err);
    await recordIssue(env.DB, 'contact-send', `${err?.code ? `${err.code}: ` : ''}${String(err?.message || err).slice(0, 300)}`);
    return { status: 502, body: { error: 'The message could not be sent. Please try again later.' } };
  }
  await clearIssue(env.DB, 'contact-send');
  return { status: 200, body: { ok: true } };
}
