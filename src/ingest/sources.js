/**
 * Finding who made a meme, and their site.
 *
 *   1. Detect: the caption call for each new meme (src/ingest/caption.js)
 *      returns a source hint when the image names its maker. Older memes get
 *      one from scanSources: first a free scan of their alt text, then a quick
 *      look at the image, on Workers AI (WORKERS_AI_VISION_MODEL) when it is
 *      bound, else with the light Claude model.
 *   2. Match: a hint that names a source already in the registry is credited
 *      right away (recordHint).
 *   3. Look up: other hints wait as `pending`. resolvePending (run after each
 *      Drive ingest) first tries a web address the image itself shows (no AI
 *      at all when it loads); otherwise it asks Claude, with web search, for the maker's own site, a
 *      profile they link to themselves, or a Wikipedia article for a historical
 *      figure; the link is then checked (src/lib/sources.js checkUrl).
 *   4. Review: lookups become `proposed` and wait at /admin/sources. Applying
 *      one adds the source to the registry and credits every meme waiting
 *      with the same name (decideSources).
 *
 * The registry, link checks and credit line are in src/lib/sources.js.
 */
import {
  BLOCKED_HOSTS,
  SHARED_HOSTS,
  SOURCE_HINT_SCHEMA,
  SOURCE_RULES,
  checkUrl,
  cleanUrl,
  domainsIn,
  hostOf,
  isSocialUsername,
  isUgcName,
  isWikipediaArticle,
  listSources,
  matchSource,
  normalizeHint,
  normalizeKind,
  onHost,
  saveSource,
  setPostSource,
  sourceKey
} from '../lib/sources.js';
import { bytesToBase64 } from '../lib/util.js';
import { usageRecorder } from '../lib/usage.js';
import { ATTEMPT_TIMEOUT_MS, DEFAULT_MODEL, RETRY_STATUS, callWithFallback, modelFor, parseJson } from './claude.js';
import { callWorkersAi } from '../lib/workersAi.js';
import { imageFor } from './rewrite.js';

export const SCAN_BATCH_MAX = 10;
export const RESOLVE_BATCH_MAX = 5;
const LINK_CHECKS_PER_DAY = 20;
/** Web searches per lookup. Search results are billed as input tokens, and most makers turn up on the first search. */
const SEARCHES_PER_LOOKUP = 2;
/** Times a paused lookup (stop_reason pause_turn) is sent back; each resend repeats the whole conversation, search results included. */
const LOOKUP_CONTINUATIONS = 2;

const now = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const SOCIAL_REASON = 'A social media username, not a maker the site credits.';
const missingTable = (err) => /no such table/i.test(String(err?.message || err));

/* ---- 1. detect ------------------------------------------------------------ */

/**
 * A source hint from a meme's alt text, which already transcribes every word
 * in the image (watermarks and signatures included). Free, so it runs before
 * any image look. Finds web addresses, copyright lines, and a quote followed
 * by a name. Returns null when the text names no one.
 */
export function textHint(altText) {
  const text = String(altText || '');
  const domain = domainsIn(text).find((d) => {
    const host = d.replace(/^www\./, '');
    return host !== 'xennialmemes.com' && !isUgcName(host) && !BLOCKED_HOSTS.some((b) => host === b || host.endsWith(`.${b}`));
  });
  if (domain) return { name: domain, kind: 'other', evidence: `the image shows the address ${domain}` };
  const copyright = text.match(/(?:©|\(c\)|copyright)\s*(?:\d{4}\s*)?([A-Z][\w.'&-]*(?:\s+[A-Z][\w.'&-]*){0,3})/);
  if (copyright) return { name: copyright[1].replace(/[.,]+$/, ''), kind: 'other', evidence: `copyright line "${copyright[0].trim()}"` };
  const quote = text.match(/["”]\s*[—–-]{1,2}\s*([A-Z][a-zA-Z.'-]+(?:\s+[A-Z][a-zA-Z.'-]+){0,3})/);
  if (quote) return { name: quote[1].replace(/[.]+$/, ''), kind: 'historical', evidence: `quote followed by "— ${quote[1]}"` };
  return null;
}

const DETECT_TOOL = {
  name: 'find_source',
  description: 'JSON with the source_hint for this one meme image.',
  input_schema: { type: 'object', properties: { source_hint: SOURCE_HINT_SCHEMA }, required: ['source_hint'] }
};

const DETECT_SYSTEM = `You look at memes on xennialmemes.com and say who made each one, only when the image itself names them.\n\n${SOURCE_RULES}`;
const detectContent = (bytes, mimeType, altText) => [
  { type: 'image', source: { type: 'base64', media_type: mimeType, data: bytesToBase64(bytes) } },
  { type: 'text', text: `The meme's alt text, a transcription of its words: ${String(altText || '').slice(0, 600)}` }
];

/** One quick Claude look at an older meme's image: does it name its maker? */
export async function detectSource({ bytes, mimeType, altText, apiKey, model = DEFAULT_MODEL, fallbackModel, fetchImpl = fetch, onUsage }) {
  const out = await callWithFallback({
    apiKey,
    model,
    fallbackModel,
    system: DETECT_SYSTEM,
    content: detectContent(bytes, mimeType, altText),
    tool: DETECT_TOOL,
    maxTokens: 400,
    fetchImpl,
    onUsage
  });
  return normalizeHint(out?.source_hint);
}

/**
 * True when the alt text, which transcribes every word in the image, also
 * contains the hint's name (or a domain or handle from it). A smaller model
 * is more likely to "recognize" a famous comic from its style, so its hints
 * are only trusted when the words are really there.
 */
const plainWords = (text) =>
  String(text ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9.]+/g, ' ')
    .replace(/\.(?=\s|$)/g, '')
    .trim();

export function hintInText(hint, altText) {
  const hay = ` ${plainWords(altText)} `;
  const squashed = hay.replace(/[ .]/g, '');
  const needles = [hint?.name, ...domainsIn(`${hint?.name || ''} ${hint?.evidence || ''}`)].map(plainWords).filter((n) => n.length >= 3);
  // Whole words ("Sarah Andersen", "xkcd.com"), or, for longer names, run together ("poorlydrawnlines" in "Poorly Drawn Lines").
  return needles.some((n) => hay.includes(` ${n} `) || hay.includes(` ${n}.`) || (n.replace(/[ .]/g, '').length >= 6 && squashed.includes(n.replace(/[ .]/g, ''))));
}

/**
 * The image look for scanSources. With Workers AI bound and
 * WORKERS_AI_VISION_MODEL set, Workers AI looks first: "no source" is taken
 * as is, and a source is taken when hintInText confirms it. A source it can't
 * confirm, or any Workers AI failure, goes to Claude (detectSource) instead.
 */
export function imageDetector(env, { workers = callWorkersAi, claude = detectSource, log = console } = {}) {
  const model = env?.WORKERS_AI_VISION_MODEL;
  if (!env?.AI || !model) return claude;
  return async (args) => {
    try {
      const out = await workers({
        ai: env.AI,
        model,
        system: DETECT_SYSTEM,
        content: detectContent(args.bytes, args.mimeType, args.altText),
        tool: DETECT_TOOL,
        maxTokens: 400,
        onUsage: args.onUsage
      });
      const hint = normalizeHint(out?.source_hint);
      if (!hint || hintInText(hint, args.altText)) return hint;
      log.info?.(`Workers AI named "${hint.name}" but the alt text doesn't: asking Claude`);
    } catch (err) {
      log.warn?.(`Workers AI (${model}) failed to look for a source, using Claude: ${err?.message || err}`);
    }
    return claude(args);
  };
}

/* ---- 2. match ------------------------------------------------------------- */

/**
 * Note what the finder made of one meme: no source, a registry source
 * (credited at once), or a name to look up. Does nothing for a meme that
 * already has a row (a decision, a hand edit, a lookup in progress).
 * @returns {Promise<'none'|'applied'|'pending'|'exists'>}
 */
export async function recordHint(db, postId, hint, sources) {
  if (!hint) {
    const res = await db.prepare("INSERT OR IGNORE INTO xm_source_proposal (post_id, status) VALUES (?, 'none')").bind(Number(postId)).run();
    return Number(res.meta?.changes) ? 'none' : 'exists';
  }
  const match = matchSource(sources, hint);
  if (!match && isSocialUsername(hint)) {
    // A personal social media username (a Tumblr blog, a Reddit user...): never credited.
    const res = await db
      .prepare("INSERT OR IGNORE INTO xm_source_proposal (post_id, status, hint, name_key, name, reason) VALUES (?, 'none', ?, ?, ?, ?)")
      .bind(Number(postId), JSON.stringify(hint), sourceKey(hint.name), hint.name, SOCIAL_REASON)
      .run();
    return Number(res.meta?.changes) ? 'none' : 'exists';
  }
  const res = await db
    .prepare(
      `INSERT OR IGNORE INTO xm_source_proposal (post_id, status, hint, name_key, name, person_name, kind, url, reason, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${match ? now : 'NULL'})`
    )
    .bind(
      Number(postId),
      match ? 'applied' : 'pending',
      JSON.stringify(hint),
      sourceKey(hint.name),
      match ? match.name : hint.name,
      match ? match.person_name : null,
      match ? match.kind : hint.kind,
      match ? match.url : null,
      match ? 'Already a known source' : null
    )
    .run();
  if (!Number(res.meta?.changes)) return 'exists';
  if (match) await setPostSource(db, postId, match.id);
  return match ? 'applied' : 'pending';
}

/** Credit every meme whose hint has `nameKey` and status in `from` to `source`. Returns how many. */
async function applyToKey(db, nameKey, source, from) {
  const marks = from.map(() => '?').join(', ');
  const { results } = await db
    .prepare(`SELECT post_id FROM xm_source_proposal WHERE name_key = ? AND status IN (${marks})`)
    .bind(nameKey, ...from)
    .all();
  for (const r of results) await setPostSource(db, r.post_id, source.id);
  await db
    .prepare(
      `UPDATE xm_source_proposal SET status = 'applied', name = ?, person_name = ?, kind = ?, url = ?, error = NULL, decided_at = ${now}
        WHERE name_key = ? AND status IN (${marks})`
    )
    .bind(source.name, source.person_name ?? null, source.kind, source.url ?? null, nameKey, ...from)
    .run();
  return results.length;
}

/* ---- 3. look up ----------------------------------------------------------- */

const RESOLVE_SYSTEM = `You find the official home on the web of the maker of a meme, so a meme site can credit them with a link. You get the name the meme's image shows, where in the image it appears, and what the image says.

Find the maker's OWN site:
1. A webcomic, publication or show: its official home page (a comic's page on its publisher, such as GoComics or Webtoon, counts).
2. An artist, cartoonist or author: their personal website.
3. A historical figure a quote is credited to: their article on English Wikipedia (https://en.wikipedia.org/wiki/...).
If none of these exists, give url null.

Never give a social media or profile link of any kind: no Instagram, Facebook, Bluesky, Threads, Mastodon, TikTok, YouTube, LinkedIn, Tumblr, Reddit, DeviantArt, Patreon, Ko-fi, link-in-bio pages, and never X (Twitter). You may read those to find the person's own site, but if social accounts are all they have, give url null. Never give a meme maker or meme generator site, or a stock photo site. Never give a fan wiki, an aggregator or reposting site, a store or merchandise listing, a quote collection, a news article about them, or a search page. Prefer the shortest URL that is clearly theirs (the home page, not one comic). Answer found false (which means: credit no one) when the name is too common or vague to tell who is meant; when the evidence doesn't really name a maker; when it is a meme generator, app or sharing site where anyone makes or posts memes (Imgflip, Mematic, Kapwing, iFunny, 9GAG, Reddit, Imgur and the like); when it is a stock photo site or agency (Shutterstock, Getty Images, iStock, Adobe Stock, Alamy, Unsplash, Pexels and the like) or a photographer credited through one; or when it is the handle or page of an anonymous account on Tumblr, Facebook, Instagram, TikTok, Reddit or similar that collects or reposts memes rather than an identifiable creator (a person known by name, or an established webcomic, artist or writer). A creator who simply posts on those networks under their own name or a well-known creator handle is fine. Use web search to confirm; don't rely on memory alone.

notable: true when the maker is widely known beyond their own followers: they have an English Wikipedia article, or are a well-known author, cartoonist, comedian, public figure, webcomic or publication. A maker with no site of their own is credited by name only when notable is true; otherwise no one is credited. Historical figures are notable.

kind is one of: webcomic, artist, author, historical, publication, other. name is how the credit names the source (the comic's title for a webcomic). person_name is the person behind a webcomic or publication when known, else null.

Reply with ONLY one JSON object, no other text:
{"found": true, "name": "...", "person_name": null, "kind": "webcomic", "url": "https://...", "notable": true, "confidence": "high", "reason": "one sentence on how you know"}
confidence is high, medium or low.`;

/**
 * Ask Claude, with web search, for a source's own site. Not callTool: that
 * forces a JSON-schema answer, which is not combined with web search here;
 * the answer is plain-text JSON read with the same lenient parser.
 * @returns {Promise<{ found, name, person_name, kind, url, notable, confidence, reason }>}
 */
export async function resolveSource({ hint, altText = '', apiKey, model = DEFAULT_MODEL, fetchImpl = fetch, onUsage, attempts = 2, retryDelayMs = 2000 }) {
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set');
  const messages = [
    {
      role: 'user',
      content: `Name in the image: ${hint.name}\nKind it looks like: ${hint.kind}\nWhere it appears: ${hint.evidence || '(not recorded)'}\nWhat the image says: ${String(altText).slice(0, 600)}`
    }
  ];
  const tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: SEARCHES_PER_LOOKUP, blocked_domains: BLOCKED_HOSTS }];
  let body;
  // A long search can pause the turn (stop_reason pause_turn): send it back to let Claude finish.
  for (let turn = 0; turn <= LOOKUP_CONTINUATIONS; turn++) {
    body = await post({ apiKey, fetchImpl, attempts, retryDelayMs, payload: { model, max_tokens: 2000, system: RESOLVE_SYSTEM, messages, tools } });
    try {
      await onUsage?.({ model, usage: body.usage });
    } catch {
      // Counting must never break a lookup.
    }
    if (body.stop_reason !== 'pause_turn') break;
    messages.push({ role: 'assistant', content: body.content });
  }
  if (body.stop_reason === 'refusal') throw new Error('Claude declined to look this up');
  const text = (body.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  if (!text) throw new Error('Claude returned no answer');
  return normalizeLookup(parseJson(text), hint);
}

async function post({ apiKey, fetchImpl, attempts, retryDelayMs, payload }) {
  const request = JSON.stringify(payload);
  for (let attempt = 1; ; attempt++) {
    let failure;
    try {
      const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: request,
        signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS)
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok) return body;
      failure = `Claude API error (${res.status}): ${body.error?.message || 'unknown error'}`;
      if (!RETRY_STATUS.has(res.status)) throw new Error(failure);
    } catch (err) {
      if (String(err?.message || '').startsWith('Claude API error')) throw err;
      failure = err?.name === 'TimeoutError' ? 'Claude API timed out' : `Couldn't reach the Claude API: ${err?.message || err}`;
    }
    if (attempt >= attempts) throw new Error(`${failure} (tried ${attempts} times)`);
    await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
  }
}

/**
 * A link straight from the image: when the hint's name or evidence shows a web
 * address (a watermark like "xkcd.com"), and that site loads and passes the
 * usual checks, it is the maker's site and no Claude lookup is needed. Shared
 * hosts (social sites, Wikipedia) and historical quotes still go to Claude,
 * because a host alone doesn't say whose page it is.
 * @returns {Promise<null | { found, name, person_name, kind, url, confidence, reason }>}
 */
export async function directLink(hint, { check = checkUrl } = {}) {
  if (!hint || hint.kind === 'historical') return null;
  // Same link rules as lookups: never social or profile sites, meme makers, stock photo sites or stores.
  const domains = domainsIn(`${hint.name} ${hint.evidence || ''}`).filter(
    (d) => d !== 'xennialmemes.com' && !onHost(d, SHARED_HOSTS) && !onHost(d, BLOCKED_HOSTS) && !isUgcName(d) && cleanUrl(`https://${d}`)
  );
  for (const domain of domains.slice(0, 2)) {
    const ok = await check(`https://${domain}`, { kind: hint.kind });
    if (!ok.ok) continue;
    return {
      found: true,
      name: hint.name,
      person_name: null,
      kind: normalizeKind(hint.kind),
      url: ok.url,
      confidence: 'high',
      reason: `The image shows the address ${domain}, and the site loads.`
    };
  }
  return null;
}

/** Claude's lookup answer, cleaned up. A missing or unusable link becomes null (credit by name only). */
export function normalizeLookup(raw, hint) {
  const clip = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const found = raw?.found !== false;
  const kind = normalizeKind(raw?.kind || hint.kind);
  let url = found ? cleanUrl(raw?.url) : null;
  if (url && kind === 'historical' && !isWikipediaArticle(url)) url = null;
  return {
    found,
    name: clip(found && raw?.name ? raw.name : hint.name, 120),
    person_name: clip(raw?.person_name, 120) || null,
    kind,
    url,
    notable: kind === 'historical' || raw?.notable === true,
    confidence: ['high', 'medium', 'low'].includes(raw?.confidence) ? raw.confidence : found ? 'low' : null,
    reason: clip(raw?.reason, 400) || (found ? '' : 'Not an identifiable maker.')
  };
}

/**
 * The model for web-search lookups: SOURCE_LOOKUP_MODEL when set (a cheaper
 * one, since every result is reviewed), else CLAUDE_MODEL.
 */
export const lookupModel = (env) => env.SOURCE_LOOKUP_MODEL || modelFor(env);

/**
 * One lookup on lookupModel(env). If the API rejects that model (or web
 * search with it), the lookup is tried once more on CLAUDE_MODEL.
 */
export async function lookUp(env, resolve, args) {
  const model = lookupModel(env);
  try {
    return await resolve({ ...args, model });
  } catch (err) {
    const main = modelFor(env);
    if (model === main || !/Claude API error \((400|403|404)\)/.test(String(err?.message || err)) || /credit balance/i.test(String(err?.message))) throw err;
    console.warn(`source lookup on ${model} failed, using ${main}: ${err?.message || err}`);
    return resolve({ ...args, model: main });
  }
}

/* ---- names already ruled out -------------------------------------------- */

const RULED_OUT = 'Ruled out before: ';

/**
 * Why a name was turned down for another meme (a lookup found it isn't an
 * identifiable or notable maker, or it is a social username), or null. A name
 * that was ruled out once is ruled out again for free, instead of another web
 * search with the same answer. lookUpAgain() undoes it.
 */
export async function ruledOut(db, key, postId) {
  if (!key) return null;
  const row = await db
    .prepare(
      `SELECT reason FROM xm_source_proposal
        WHERE name_key = ? AND status = 'none' AND hint IS NOT NULL AND reason IS NOT NULL AND post_id != ? LIMIT 1`
    )
    .bind(key, Number(postId))
    .first();
  return row ? String(row.reason).replace(RULED_OUT, '') : null;
}

/** Names ruled out so far, most memes first, for the Sources page. */
export async function listRuledOut(db, { limit = 30 } = {}) {
  try {
    const { results } = await db
      .prepare(
        `SELECT name_key, MAX(name) AS name, COUNT(*) AS memes, MAX(reason) AS reason FROM xm_source_proposal
          WHERE status = 'none' AND hint IS NOT NULL AND name_key IS NOT NULL AND reason IS NOT NULL
          GROUP BY name_key ORDER BY memes DESC, name LIMIT ?`
      )
      .bind(limit)
      .all();
    return results.map((r) => ({ ...r, reason: String(r.reason || '').replace(RULED_OUT, '') }));
  } catch (err) {
    if (missingTable(err)) return [];
    throw err;
  }
}

/** Send a ruled-out name back for a fresh lookup (all its memes). Returns how many memes. */
export async function lookUpAgain(db, key) {
  const res = await db
    .prepare("UPDATE xm_source_proposal SET status = 'pending', reason = NULL, error = NULL WHERE name_key = ? AND status = 'none' AND hint IS NOT NULL")
    .bind(String(key || ''))
    .run();
  return Number(res.meta?.changes) || 0;
}

/**
 * Look up names that are waiting (status `pending`), one Claude call per
 * distinct name however many memes share it. Names that have since joined the
 * registry are credited without a lookup, and names already ruled out for
 * another meme are ruled out again without one. Runs after each Drive ingest
 * and from the review page.
 */
export async function resolvePending(env, { limit = 3, retryFailed = false, resolve = resolveSource, check = checkUrl } = {}) {
  const db = env.DB;
  const summary = { looked_up: 0, direct: 0, reused: 0, proposed: 0, credited: 0, dropped: 0, failed: [] };
  try {
    if (retryFailed) {
      await db.prepare("UPDATE xm_source_proposal SET status = 'pending', error = NULL WHERE status = 'failed' AND hint IS NOT NULL").run();
      // Scan failures (no hint yet) go back to the scan queue.
      await db.prepare("DELETE FROM xm_source_proposal WHERE status = 'failed' AND hint IS NULL").run();
    }
    const { results: names } = await db
      .prepare(
        `SELECT name_key, MIN(post_id) AS post_id FROM xm_source_proposal
          WHERE status = 'pending' GROUP BY name_key ORDER BY MIN(created_at), MIN(post_id) LIMIT ?`
      )
      .bind(Math.max(1, Math.min(Number(limit) || 3, RESOLVE_BATCH_MAX)))
      .all();
    if (!names.length) return summary;
    const sources = await listSources(db);
    for (const { name_key: key, post_id: postId } of names) {
      const row = await db
        .prepare('SELECT r.hint, p.alt_text FROM xm_source_proposal r LEFT JOIN xm_post p ON p.id = r.post_id WHERE r.post_id = ?')
        .bind(postId)
        .first();
      const hint = normalizeHint(JSON.parse(row?.hint || 'null'));
      if (!hint) {
        await db.prepare("UPDATE xm_source_proposal SET status = 'none' WHERE name_key IS ? AND status = 'pending'").bind(key).run();
        continue;
      }
      const known = matchSource(sources, hint);
      if (known) {
        summary.credited += await applyToKey(db, key, known, ['pending']);
        continue;
      }
      if (isSocialUsername(hint)) {
        await db.prepare("UPDATE xm_source_proposal SET status = 'none', reason = ? WHERE name_key = ? AND status = 'pending'").bind(SOCIAL_REASON, key).run();
        summary.dropped++;
        continue;
      }
      const before = await ruledOut(db, key, postId);
      if (before) {
        await db
          .prepare("UPDATE xm_source_proposal SET status = 'none', reason = ?, confidence = NULL, error = NULL WHERE name_key = ? AND status = 'pending'")
          .bind(`${RULED_OUT}${before}`.slice(0, 500), key)
          .run();
        summary.reused++;
        continue;
      }
      try {
        // A web address in the image itself, when it checks out, saves the Claude web search.
        const direct = await directLink(hint, { check });
        if (direct) summary.direct++;
        else summary.looked_up++;
        const found =
          direct ||
          (await lookUp(env, resolve, {
            hint,
            altText: row.alt_text,
            apiKey: env.ANTHROPIC_API_KEY,
            onUsage: usageRecorder(db, 'sources')
          }));
        if (!found.found) {
          // Not an identifiable maker (an anonymous meme page, a generator, too vague): credit no one.
          await db
            .prepare("UPDATE xm_source_proposal SET status = 'none', reason = ?, confidence = NULL, error = NULL WHERE name_key = ? AND status = 'pending'")
            .bind(found.reason || 'Not an identifiable maker.', key)
            .run();
          summary.dropped++;
          continue;
        }
        let { url, reason } = found;
        if (url && !direct) {
          const ok = await check(url, { kind: found.kind });
          if (ok.ok) url = ok.url;
          else {
            reason = `${reason ? `${reason} ` : ''}The link Claude found (${hostOf(url) || url}) was left out: ${ok.reason}.`.trim();
            url = null;
          }
        }
        if (!url && !found.notable) {
          // No site of their own and not notable: an unlinked name would mean nothing to readers.
          await db
            .prepare("UPDATE xm_source_proposal SET status = 'none', reason = ?, confidence = NULL, error = NULL WHERE name_key = ? AND status = 'pending'")
            .bind(`${reason ? `${reason} ` : ''}No site of their own, and not notable enough to credit by name alone.`.slice(0, 500), key)
            .run();
          summary.dropped++;
          continue;
        }
        const res = await db
          .prepare(
            `UPDATE xm_source_proposal SET status = 'proposed', name = ?, person_name = ?, kind = ?, url = ?, confidence = ?, reason = ?, error = NULL
              WHERE name_key = ? AND status = 'pending'`
          )
          .bind(found.name, found.person_name, found.kind, url, found.confidence, reason || null, key)
          .run();
        summary.proposed += Number(res.meta?.changes) || 0;
      } catch (err) {
        const error = String(err?.message || err).slice(0, 500);
        summary.failed.push({ name: hint.name, error });
        await db.prepare("UPDATE xm_source_proposal SET status = 'failed', error = ? WHERE name_key = ? AND status = 'pending'").bind(error, key).run();
      }
    }
    return summary;
  } catch (err) {
    if (missingTable(err)) return summary; // before migration 0012
    throw err;
  }
}

/* ---- backfill --------------------------------------------------------------- */

/**
 * Find sources for published memes the finder hasn't looked at yet (memes
 * from before this feature). Alt text first; the image only when the text
 * names no one. Credits registry matches at once; other names wait for lookup.
 */
export async function scanSources(env, { limit = SCAN_BATCH_MAX, detect = imageDetector(env) } = {}) {
  const db = env.DB;
  const { results: posts } = await db
    .prepare(
      `SELECT p.id, p.alt_text, p.thumb_key, p.image_key FROM xm_post p
        WHERE p.status = 'published' AND NOT EXISTS (SELECT 1 FROM xm_source_proposal r WHERE r.post_id = p.id)
        ORDER BY p.id DESC LIMIT ?`
    )
    .bind(Math.max(1, Math.min(Number(limit) || SCAN_BATCH_MAX, SCAN_BATCH_MAX)))
    .all();
  const sources = await listSources(db);
  const out = { scanned: 0, found: 0, credited: 0, failed: [] };
  await Promise.all(
    posts.map(async (p) => {
      try {
        let hint = normalizeHint(textHint(p.alt_text));
        if (!hint) {
          const image = await imageFor(env, p);
          if (image) {
            hint = await detect({
              ...image,
              altText: p.alt_text,
              apiKey: env.ANTHROPIC_API_KEY,
              model: modelFor(env, 'light'),
              fallbackModel: modelFor(env),
              onUsage: usageRecorder(db, 'sources')
            });
          }
        }
        const result = await recordHint(db, p.id, hint, sources);
        out.scanned++;
        if (hint) out.found++;
        if (result === 'applied') out.credited++;
      } catch (err) {
        const error = String(err?.message || err).slice(0, 500);
        out.failed.push({ id: p.id, error });
        await db.prepare("INSERT OR IGNORE INTO xm_source_proposal (post_id, status, error) VALUES (?, 'failed', ?)").bind(p.id, error).run();
      }
    })
  );
  return out;
}

/* ---- 4. review -------------------------------------------------------------- */

export async function sourceCounts(db) {
  const counts = { none: 0, pending: 0, proposed: 0, applied: 0, skipped: 0, failed: 0, manual: 0, remaining: 0 };
  try {
    const { results } = await db.prepare('SELECT status, COUNT(*) AS n FROM xm_source_proposal GROUP BY status').all();
    for (const r of results) counts[r.status] = r.n;
    const left = await db
      .prepare(
        `SELECT COUNT(*) AS n FROM xm_post p
          WHERE p.status = 'published' AND NOT EXISTS (SELECT 1 FROM xm_source_proposal r WHERE r.post_id = p.id)`
      )
      .first();
    counts.remaining = left?.n || 0;
  } catch (err) {
    if (!missingTable(err)) throw err;
  }
  return counts;
}

/** Lookups waiting for review, with the meme and the evidence beside each. */
export async function listSourceProposals(db, { limit = 60 } = {}) {
  const { results } = await db
    .prepare(
      `SELECT r.post_id, r.hint, r.name_key, r.name, r.person_name, r.kind, r.url, r.confidence, r.reason,
              p.slug, p.title, p.alt_text, p.thumb_key, p.image_key
         FROM xm_source_proposal r JOIN xm_post p ON p.id = r.post_id
        WHERE r.status = 'proposed' ORDER BY r.name_key, r.post_id DESC LIMIT ?`
    )
    .bind(limit)
    .all();
  return results.map((r) => ({ ...r, hint: JSON.parse(r.hint || 'null') }));
}

export async function listSourceFailures(db, { limit = 20 } = {}) {
  const { results } = await db
    .prepare(
      `SELECT r.post_id, r.error, r.name, p.slug, p.title FROM xm_source_proposal r JOIN xm_post p ON p.id = r.post_id
        WHERE r.status = 'failed' ORDER BY r.created_at DESC LIMIT ?`
    )
    .bind(limit)
    .all();
  return results;
}

/**
 * Apply or skip proposals. An applied item may carry edited fields. Applying
 * one saves the source to the registry and credits every proposed meme with
 * the same name.
 * @param {{ apply?: Array<{post_id, name?, person_name?, kind?, url?}>, skip?: number[] }} decisions
 */
export async function decideSources(db, { apply = [], skip = [] } = {}) {
  let applied = 0;
  let skipped = 0;
  const errors = [];
  for (const item of apply) {
    const row = await db
      .prepare("SELECT * FROM xm_source_proposal WHERE post_id = ? AND status = 'proposed'")
      .bind(Number(item.post_id))
      .first();
    if (!row) continue;
    const name = String(item.name ?? row.name ?? '').replace(/\s+/g, ' ').trim();
    const kind = normalizeKind(item.kind ?? row.kind);
    const typed = String(item.url ?? row.url ?? '').trim();
    const url = typed ? cleanUrl(typed) : null;
    if (!name) {
      errors.push({ post_id: row.post_id, error: 'Give the source a name, or skip it.' });
      continue;
    }
    if (typed && !url) {
      errors.push({ post_id: row.post_id, error: `${typed} isn't a link that can be shown: use https, and not a site the credits never link to (reposting sites, stores, X).` });
      continue;
    }
    if (kind === 'historical' && url && !isWikipediaArticle(url)) {
      errors.push({ post_id: row.post_id, error: 'Historical figures link to their English Wikipedia article.' });
      continue;
    }
    const personName = item.person_name !== undefined ? item.person_name : row.person_name;
    const id = await saveSource(db, { name, person_name: personName, kind, url, hint: JSON.parse(row.hint || 'null') });
    const source = await db.prepare('SELECT * FROM xm_source WHERE id = ?').bind(id).first();
    applied += await applyToKey(db, row.name_key, source, ['proposed']);
  }
  for (const raw of skip) {
    const res = await db
      .prepare(`UPDATE xm_source_proposal SET status = 'skipped', decided_at = ${now} WHERE post_id = ? AND status = 'proposed'`)
      .bind(Number(raw))
      .run();
    skipped += Number(res?.meta?.changes) || 0;
  }
  return { applied, skipped, errors };
}

/** The Edit button calls this so the finder never overrides a source set by hand. */
export async function markSourceManual(db, postId) {
  await db
    .prepare(
      `INSERT INTO xm_source_proposal (post_id, status, decided_at) VALUES (?, 'manual', ${now})
       ON CONFLICT (post_id) DO UPDATE SET status = 'manual', decided_at = excluded.decided_at`
    )
    .bind(Number(postId))
    .run();
}

/* ---- re-check credits made under earlier rules ------------------------------ */

const RULES_VERSION = 'sources:rules:2';
const RECHECK_REASON = 'Re-checked under the current rules: no site of its own and not notable, or not an identifiable maker.';

/**
 * Bring credits made under earlier rules in line with the current ones. Runs
 * only when an admin presses the button on the Sources page (manual, to save
 * Claude tokens); once everything has been re-checked it costs a few cheap queries.
 *
 *   - Names waiting for lookup or review: social usernames, meme generators
 *     and stock sites are dropped; once, every name-only proposal goes back
 *     for a fresh lookup, so the notable rule applies to it.
 *   - Known sources: generators, stock sites and social usernames are removed
 *     (their memes lose the credit); links the site no longer shows (social,
 *     X, stock, meme makers) are dropped; then each source left with no link
 *     is looked up again, `limit` per run, and removed unless notable.
 *   - Sources on a meme set by hand with the Edit button are left alone.
 */
export async function auditSources(env, { limit = 2, resolve = resolveSource, check = checkUrl } = {}) {
  const db = env.DB;
  const out = { dropped: 0, removed: 0, delinked: 0, rechecked: 0, remaining: 0 };
  try {
    // Waiting names.
    const { results: waiting } = await db
      .prepare("SELECT post_id, hint, url, status FROM xm_source_proposal WHERE status IN ('pending', 'proposed')")
      .all();
    const firstRun = !(await db.prepare('SELECT 1 FROM xm_state WHERE key = ?').bind(RULES_VERSION).first());
    for (const r of waiting) {
      const hint = normalizeHint(JSON.parse(r.hint || 'null'));
      if (!hint || isSocialUsername(hint)) {
        await db.prepare("UPDATE xm_source_proposal SET status = 'none', reason = ? WHERE post_id = ?").bind(hint ? SOCIAL_REASON : 'Not an identifiable maker.', r.post_id).run();
        out.dropped++;
      } else if (r.status === 'proposed' && (r.url ? !cleanUrl(r.url) : firstRun)) {
        await db.prepare("UPDATE xm_source_proposal SET status = 'pending', url = NULL WHERE post_id = ?").bind(r.post_id).run();
      }
    }
    if (firstRun) await db.prepare("INSERT OR REPLACE INTO xm_state (key, value) VALUES (?, '1')").bind(RULES_VERSION).run();

    // Known sources.
    const sources = await listSources(db);
    const candidates = [];
    for (const s of sources) {
      const manual = await db
        .prepare("SELECT 1 FROM xm_post_source ps JOIN xm_source_proposal r ON r.post_id = ps.post_id WHERE ps.source_id = ? AND r.status = 'manual' LIMIT 1")
        .bind(s.id)
        .first();
      if (manual) continue;
      const { results: hints } = await db
        .prepare('SELECT r.hint FROM xm_post_source ps JOIN xm_source_proposal r ON r.post_id = ps.post_id WHERE ps.source_id = ? AND r.hint IS NOT NULL LIMIT 5')
        .bind(s.id)
        .all();
      const evidence = hints.map((h) => JSON.parse(h.hint || 'null')?.evidence || '').join(' ');
      if (isUgcName(s.name) || isSocialUsername({ name: s.name, evidence })) {
        await removeSource(db, s.id, isUgcName(s.name) ? 'Not a maker: a meme generator, sharing or stock photo site.' : SOCIAL_REASON);
        out.removed++;
        continue;
      }
      let url = s.url;
      if (url && !cleanUrl(url)) {
        await db.prepare('UPDATE xm_source SET url = NULL WHERE id = ?').bind(s.id).run();
        url = null;
        out.delinked++;
      }
      if (url || s.kind === 'historical') continue;
      const checked = await db.prepare('SELECT 1 FROM xm_source_check WHERE source_id = ?').bind(s.id).first();
      if (!checked) candidates.push({ ...s, evidence });
    }
    out.remaining = Math.max(0, candidates.length - limit);
    for (const s of candidates.slice(0, limit)) {
      const hint = { name: s.name, kind: s.kind, evidence: s.evidence.slice(0, 300) };
      let found;
      try {
        found = (await directLink(hint, { check })) || (await lookUp(env, resolve, { hint, altText: '', apiKey: env.ANTHROPIC_API_KEY, onUsage: usageRecorder(db, 'sources') }));
      } catch (err) {
        console.error('source re-check failed', s.name, err?.message || err);
        continue; // tried again next run
      }
      out.rechecked++;
      let url = found.found ? found.url : null;
      if (url) {
        const ok = await check(url, { kind: found.kind });
        url = ok.ok ? ok.url : null;
      }
      if (!found.found || (!url && !found.notable)) {
        await removeSource(db, s.id, RECHECK_REASON);
        out.removed++;
        continue;
      }
      if (url) await db.prepare("UPDATE xm_source SET url = ?, link_status = 'ok', link_fails = 0 WHERE id = ?").bind(url, s.id).run();
      await db.prepare('INSERT OR REPLACE INTO xm_source_check (source_id, notable) VALUES (?, ?)').bind(s.id, found.notable ? 1 : 0).run();
    }
    return out;
  } catch (err) {
    if (missingTable(err)) return out; // before migrations 0012 / 0014
    throw err;
  }
}

/** Remove a source and its credits; its memes' finder rows become `none` with the reason. */
async function removeSource(db, sourceId, reason) {
  await db
    .prepare(
      `UPDATE xm_source_proposal SET status = 'none', reason = ?, decided_at = ${now}
        WHERE status = 'applied' AND post_id IN (SELECT post_id FROM xm_post_source WHERE source_id = ?)`
    )
    .bind(reason, sourceId)
    .run();
  await db.prepare('DELETE FROM xm_post_source WHERE source_id = ?').bind(sourceId).run();
  await db.prepare('DELETE FROM xm_source_check WHERE source_id = ?').bind(sourceId).run();
  await db.prepare('DELETE FROM xm_source WHERE id = ?').bind(sourceId).run();
}

/* ---- daily link check -------------------------------------------------------- */

/**
 * Re-check the links checked longest ago. A link that fails twice in a row is
 * marked broken: the meme page keeps the name and drops the link until the
 * link works again or is fixed on /admin/sources.
 */
export async function checkSourceLinks(env, { limit = LINK_CHECKS_PER_DAY, check = checkUrl } = {}) {
  const db = env.DB;
  const out = { checked: 0, broken: 0 };
  let rows;
  try {
    ({ results: rows } = await db
      .prepare('SELECT id, url, kind, link_fails FROM xm_source WHERE url IS NOT NULL ORDER BY checked_at IS NOT NULL, checked_at LIMIT ?')
      .bind(limit)
      .all());
  } catch (err) {
    if (missingTable(err)) return out;
    throw err;
  }
  for (const s of rows) {
    const result = await check(s.url, { kind: s.kind });
    out.checked++;
    if (result.ok) {
      await db.prepare(`UPDATE xm_source SET link_status = 'ok', link_fails = 0, checked_at = ${now} WHERE id = ?`).bind(s.id).run();
    } else {
      const fails = (s.link_fails || 0) + 1;
      if (fails >= 2) out.broken++;
      await db
        .prepare(`UPDATE xm_source SET link_fails = ?, link_status = CASE WHEN ? >= 2 THEN 'broken' ELSE link_status END, checked_at = ${now} WHERE id = ?`)
        .bind(fails, fails, s.id)
        .run();
    }
  }
  return out;
}
