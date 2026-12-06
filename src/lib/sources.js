/**
 * Meme source links: crediting a meme's maker (a webcomic, an artist, an
 * author, a publication) with a link to their own site, or a historical
 * figure's quote with their Wikipedia article.
 *
 * This file holds the registry of known sources, matching a meme's source
 * hint against it, checking links, and the credit line shown on meme pages.
 * Finding sources with Claude lives in src/ingest/sources.js.
 *
 * Tables (migrations-site/0012_sources.sql):
 *   xm_source           one row per source, reused for every meme from it
 *   xm_post_source      which source a meme is credited to
 *   xm_source_proposal  what the finder found per meme, reviewed at /admin/sources
 */

export const KINDS = ['webcomic', 'artist', 'author', 'historical', 'publication', 'other'];

/** The words before the name in a credit line. */
export const CREDIT_VERB = {
  webcomic: 'Comic by',
  artist: 'Art by',
  author: 'Words by',
  historical: 'Quote attributed to',
  publication: 'From',
  other: 'From'
};

export const normalizeKind = (kind) => (KINDS.includes(kind) ? kind : 'other');

/**
 * Hosts the site never links to and Claude's web search skips: reposting
 * sites, meme aggregators, meme-maker sites, stores and shorteners (never a
 * creator's own site), plus X, which the site chooses not to link to.
 */
export const BLOCKED_HOSTS = [
  'pinterest.com',
  'reddit.com',
  'redd.it',
  '9gag.com',
  'ifunny.co',
  'imgur.com',
  'knowyourmeme.com',
  'memedroid.com',
  'imgflip.com',
  'me.me',
  'quotefancy.com',
  'brainyquote.com',
  'goodreads.com',
  'amazon.com',
  'etsy.com',
  'ebay.com',
  'redbubble.com',
  'teepublic.com',
  'bit.ly',
  'tinyurl.com',
  't.co',
  'linktr.ee',
  'fandom.com',
  'tumblr.com',
  // Meme makers: anyone makes memes there, so they are never the maker.
  'makeameme.org',
  'memegenerator.net',
  'kapwing.com',
  'mematic.app',
  'quickmeme.com',
  'livememe.com',
  'memecrunch.com',
  'supermeme.ai',
  'canva.com',
  'cheezburger.com',
  'memebase.com',
  'funnyjunk.com',
  'giphy.com',
  'tenor.com',
  'imgflip.io',
  'memecreator.org',
  'iloveimg.com',
  // Stock photo sites: their watermark says where a photo was licensed, not who made the meme.
  'shutterstock.com',
  'gettyimages.com',
  'istockphoto.com',
  'stock.adobe.com',
  'alamy.com',
  'dreamstime.com',
  '123rf.com',
  'depositphotos.com',
  'bigstockphoto.com',
  'canstockphoto.com',
  'pond5.com',
  'stocksy.com',
  'unsplash.com',
  'pexels.com',
  'pixabay.com',
  'freepik.com',
  'vecteezy.com',
  'envato.com',
  'storyblocks.com',
  'westend61.de',
  'agefotostock.com',
  'superstock.com',
  'fotolia.com',
  'corbisimages.com',
  'wirestock.io',
  // X (formerly Twitter): by choice, never linked, including its old address.
  'x.com',
  'twitter.com'
];

/**
 * Personal social media and profile pages: never linked. A credit links a
 * maker's own site (or Wikipedia for a historical figure), not their accounts.
 * Claude's web search may still read them to find that site. Fediverse
 * profiles on any server are caught by their /@name address (see cleanUrl).
 */
export const SOCIAL_HOSTS = [
  'bsky.app',
  'bsky.social',
  'instagram.com',
  'facebook.com',
  'fb.com',
  'fb.me',
  'threads.net',
  'threads.com',
  'tiktok.com',
  'youtube.com',
  'youtu.be',
  'linkedin.com',
  'snapchat.com',
  'mastodon.social',
  'mastodon.online',
  'mstdn.social',
  'twitch.tv',
  'discord.gg',
  'discord.com',
  'vk.com',
  'weibo.com',
  'cara.app',
  'deviantart.com',
  'patreon.com',
  'ko-fi.com',
  'buymeacoffee.com',
  'beacons.ai',
  'carrd.co',
  'about.me',
  'lnk.bio',
  'bio.link'
];

/** Links never shown in a credit: blocked hosts and social profiles. */
const NO_LINK_HOSTS = [...BLOCKED_HOSTS, ...SOCIAL_HOSTS];

/**
 * Hosts shared by many people (Wikipedia, comic and blog platforms). The host
 * alone says nothing about whose page it is, so it is never used to match a
 * meme to a source.
 */
export const SHARED_HOSTS = [
  'wikipedia.org',
  'bsky.app',
  'instagram.com',
  'facebook.com',
  'threads.net',
  'tiktok.com',
  'youtube.com',
  'substack.com',
  'patreon.com',
  'mastodon.social',
  'deviantart.com',
  'artstation.com',
  'webtoons.com',
  'tapas.io',
  'gocomics.com',
  'medium.com',
  'blogspot.com',
  'wordpress.com',
  'github.io'
];

const PARKED = /(domain (name )?(is )?for sale|buy this domain|this domain may be for sale|parked free|sedoparking|hugedomains|dan\.com|afternic)/i;

export const onHost = (host, list) => list.some((h) => host === h || host.endsWith(`.${h}`));

/** Lowercase host without "www.", or '' when the text is not a URL. */
export function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** Comparable form of a name, handle or domain: "@PoorlyDrawnLines" → "poorlydrawnlines", "https://www.xkcd.com/" → "xkcd.com". */
export function sourceKey(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/^@/, '')
    .replace(/\/+$/, '')
    .replace(/[’']/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 120);
}

const DOMAIN_RE = /\b((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|org|co|io|art|me|info|biz|us|uk|ca|tv|ly|blog|comics?|ink|studio|design|xyz|online|site|club))\b/gi;
const HANDLE_RE = /(?:^|[\s(])@([a-z0-9_][a-z0-9_.]{2,29})\b/gi;

/** Domains written in a piece of text (a watermark, a transcription). */
export function domainsIn(text) {
  return [...new Set([...String(text || '').matchAll(DOMAIN_RE)].map((m) => m[1].toLowerCase().replace(/^www\./, '')))];
}

/** The keys a hint can match a source by: its name, and any handle or domain in its evidence. */
export function hintKeys(hint) {
  if (!hint) return [];
  const keys = new Set([sourceKey(hint.name)]);
  for (const d of domainsIn(`${hint.name} ${hint.evidence}`)) if (!onHost(d, SHARED_HOSTS) && !onHost(d, BLOCKED_HOSTS)) keys.add(d);
  for (const m of String(hint.evidence || '').matchAll(HANDLE_RE)) keys.add(sourceKey(m[1]));
  keys.delete('');
  return [...keys];
}

/**
 * Sites and apps where anyone makes or posts memes: their watermark or name
 * says where a meme was made or shared, not who made it, so it is never a
 * source. Matched on the name without its domain ending ("imgflip.com",
 * "Imgflip" and "made with Imgflip" all count).
 */
export const UGC_SITES = [
  'imgflip',
  'makeameme',
  'memegenerator',
  'meme generator',
  'mematic',
  'kapwing',
  'quickmeme',
  'livememe',
  'memecrunch',
  'meme arsenal',
  'supermeme',
  'canva',
  'ifunny',
  '9gag',
  'memedroid',
  'me.me',
  'imgur',
  'reddit',
  'tumblr',
  'pinterest',
  'knowyourmeme',
  'know your meme',
  'funnyjunk',
  'cheezburger',
  'memebase',
  'tiktok',
  'giphy',
  'tenor',
  // Stock photo sites and agencies
  'shutterstock',
  'getty images',
  'gettyimages',
  'getty',
  'istock',
  'istockphoto',
  'istock by getty images',
  'adobe stock',
  'stock.adobe',
  'alamy',
  'alamy stock photo',
  'dreamstime',
  '123rf',
  'depositphotos',
  'bigstock',
  'bigstockphoto',
  'can stock photo',
  'canstockphoto',
  'pond5',
  'stocksy',
  'unsplash',
  'pexels',
  'pixabay',
  'freepik',
  'vecteezy',
  'envato',
  'envato elements',
  'storyblocks',
  'westend61',
  'age fotostock',
  'superstock',
  'fotolia',
  'corbis',
  'wirestock'
];

/** Is this name a meme generator or sharing site rather than a maker? */
export function isUgcName(name) {
  const key = sourceKey(name)
    .replace(/^(made|created|generated)\s+(with|on|at|by)\s+/, '')
    .replace(/^(via|from)\s+/, '')
    .replace(/\.(com|net|org|co|io|app|ai|me)$/, '');
  return UGC_SITES.some((s) => key === s || key === s.replace(/ /g, '') || key === s.replace(/\./g, ''));
}

/**
 * Is this hint a username from a social media post (a Tumblr blog name, a
 * Reddit user, an Instagram or X handle on a screenshot)? Those are people's
 * personal accounts, not makers the site credits. A name that is a single
 * handle-like word (or starts with @) counts when the evidence places it on a
 * social network or a post. A watermark handle on a comic ("watermark
 * @poorlydrawnlines") does not count here: it goes to lookup like any name.
 */
const SOCIAL_POST = /\b(tumblr|reblog(?:ged|s)?|reddit|subreddit|u\/[\w-]+|r\/[\w-]+|tweet(?:ed|s)?|twitter|x\.com|facebook|instagram|insta|tiktok|threads|bluesky|bsky|mastodon|snapchat|discord|user ?name|posted by|post by|comment(?:ed)? by|reply by|op\b|original poster)/i;
export function isSocialUsername(hint) {
  if (!hint?.name) return false;
  const name = String(hint.name).trim();
  const handleLike = name.startsWith('@') || (/^(?:u\/|r\/)?[\w.-]+$/.test(name) && !/\.(com|net|org|co|io|art|me|ink|studio|blog|comics?)$/i.test(name));
  return handleLike && SOCIAL_POST.test(`${hint.evidence || ''} ${name}`);
}

/** A hint from Claude or the alt-text scan, cleaned up, or null when there is none (or it only names a meme generator or sharing site). */
export function normalizeHint(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const clip = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const name = clip(raw.name, 120);
  if (!name || /^(none|unknown|n\/a|null)$/i.test(name) || raw.kind === 'none' || isUgcName(name)) return null;
  return { name, kind: normalizeKind(raw.kind), evidence: clip(raw.evidence, 300) };
}

/** The aliases a source is matched by: its name, its own domain, and the keys of the hint it came from. */
export function aliasesFor({ name, url, hint }, existing = []) {
  const set = new Set(existing.map(sourceKey));
  set.add(sourceKey(name));
  const host = hostOf(url);
  if (host && !onHost(host, SHARED_HOSTS)) set.add(host);
  for (const k of hintKeys(hint)) set.add(k);
  set.delete('');
  return [...set].slice(0, 30);
}

/**
 * A link as typed or proposed, normalized, or null when it can't be shown:
 * https only (http is upgraded), no credentials, not a blocked host.
 */
export function cleanUrl(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return null;
  if (!/^[a-z]+:\/\//i.test(text)) text = `https://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol === 'http:') url.protocol = 'https:';
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname.includes('.')) return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (onHost(host, NO_LINK_HOSTS)) return null;
  // A profile on any Mastodon-style server: https://server/@name (blogs like Medium keep theirs).
  if (/^\/@[^/]+\/?$/.test(url.pathname) && !onHost(host, ['medium.com', 'substack.com'])) return null;
  url.hash = '';
  return url.toString().slice(0, 500);
}

export const isWikipediaArticle = (url) => /^https:\/\/en\.(m\.)?wikipedia\.org\/wiki\/[^/?#]+/.test(String(url || ''));

/**
 * Does the link really lead somewhere? Follows redirects, wants a 2xx page on
 * a host that isn't blocked, not a parked "domain for sale" page, and for
 * historical figures an English Wikipedia article.
 * @returns {Promise<{ ok: boolean, url?: string, reason?: string }>}
 */
export async function checkUrl(raw, { kind, fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  const url = cleanUrl(raw);
  if (!url) return { ok: false, reason: 'not an https link to their own site (social profiles, meme makers, reposting sites, stores and X are never linked)' };
  if (kind === 'historical' && !isWikipediaArticle(url)) return { ok: false, reason: 'historical figures link to their English Wikipedia article' };
  let res;
  try {
    res = await fetchImpl(url, {
      redirect: 'follow',
      headers: { 'user-agent': 'xennialmemes.com source-link check (+https://xennialmemes.com/privacy)', accept: 'text/html,*/*;q=0.5' },
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    return { ok: false, reason: `could not load it (${err?.name === 'TimeoutError' ? 'timed out' : err?.message || 'network error'})` };
  }
  const final = cleanUrl(res.url || url);
  if (!final) return { ok: false, reason: `it redirects to ${hostOf(res.url) || 'a site'}, which credits never link to` };
  // Some sites refuse robots (403/429) but load fine in a browser: that still counts as a real site.
  if (!res.ok && ![403, 429].includes(res.status)) return { ok: false, reason: `the site answered ${res.status}` };
  if (res.ok && /text\/html/i.test(res.headers.get('content-type') || '')) {
    const text = (await res.text().catch(() => '')).slice(0, 60000);
    if (PARKED.test(text)) return { ok: false, reason: 'it looks like a parked domain' };
  }
  // A Wikipedia redirect (e.g. a nickname) is fine; the article it lands on is the link.
  return { ok: true, url: kind === 'historical' ? final : url };
}

/* ---- registry ------------------------------------------------------------ */

const missing = (err) => /no such (table|column)/i.test(String(err?.message || err));

function shapeSource(row) {
  if (!row) return null;
  let aliases = [];
  try {
    aliases = JSON.parse(row.aliases || '[]');
  } catch {
    aliases = [];
  }
  return { ...row, aliases };
}

/** Every source, with how many memes credit it. The registry is small: dozens to a few hundred rows. */
export async function listSources(db) {
  try {
    const { results } = await db
      .prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM xm_post_source ps WHERE ps.source_id = s.id) AS posts
           FROM xm_source s ORDER BY s.name COLLATE NOCASE`
      )
      .all();
    return results.map(shapeSource);
  } catch (err) {
    if (missing(err)) return [];
    throw err;
  }
}

export async function getSource(db, id) {
  return shapeSource(await db.prepare('SELECT * FROM xm_source WHERE id = ?').bind(Number(id)).first());
}

/** The registry source a hint names, or null. `sources` is listSources() output, loaded once per run. */
export function matchSource(sources, hint) {
  const keys = hintKeys(hint);
  if (!keys.length) return null;
  for (const s of sources) {
    const known = new Set([sourceKey(s.name), ...s.aliases.map(sourceKey)]);
    const host = hostOf(s.url);
    if (host && !onHost(host, SHARED_HOSTS)) known.add(host);
    if (keys.some((k) => known.has(k))) return s;
  }
  return null;
}

/**
 * Create a source, or update the one with the same name (case-insensitive).
 * Fields left undefined keep their stored value; aliases are merged.
 * @returns {Promise<number>} the source id
 */
export async function saveSource(db, { name, person_name: personName, kind, url, hint } = {}) {
  const clean = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!clean) throw new Error('A source needs a name');
  const existing = shapeSource(await db.prepare('SELECT * FROM xm_source WHERE name = ? COLLATE NOCASE').bind(clean).first());
  const link = url === undefined ? existing?.url ?? null : cleanUrl(url);
  const aliases = JSON.stringify(aliasesFor({ name: clean, url: link, hint }, existing?.aliases || []));
  if (existing) {
    await db
      .prepare(
        `UPDATE xm_source SET name = ?, person_name = ?, kind = ?, url = ?, aliases = ?,
           link_status = CASE WHEN url IS ? THEN link_status ELSE 'ok' END,
           link_fails = CASE WHEN url IS ? THEN link_fails ELSE 0 END
         WHERE id = ?`
      )
      .bind(
        clean,
        personName === undefined ? existing.person_name : String(personName || '').trim().slice(0, 120) || null,
        kind === undefined ? existing.kind : normalizeKind(kind),
        link,
        aliases,
        link,
        link,
        existing.id
      )
      .run();
    return existing.id;
  }
  const res = await db
    .prepare('INSERT INTO xm_source (name, person_name, kind, url, aliases) VALUES (?, ?, ?, ?, ?)')
    .bind(clean, String(personName || '').trim().slice(0, 120) || null, normalizeKind(kind), link, aliases)
    .run();
  return res.meta.last_row_id;
}

/** Edit a source by id (from the registry list). Renaming onto another source's name is refused. */
export async function updateSource(db, id, { name, person_name: personName, kind, url } = {}) {
  const existing = await getSource(db, id);
  if (!existing) return { error: 'No such source.', status: 404 };
  const clean = name === undefined ? existing.name : String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!clean) return { error: 'A source needs a name.', status: 400 };
  const clash = await db.prepare('SELECT id FROM xm_source WHERE name = ? COLLATE NOCASE AND id != ?').bind(clean, existing.id).first();
  if (clash) return { error: 'Another source already has that name.', status: 409 };
  let link = existing.url;
  if (url !== undefined) {
    link = String(url ?? '').trim() ? cleanUrl(url) : null;
    if (String(url ?? '').trim() && !link) return { error: 'Use an https link to their own site: not a social media profile, a meme maker, a reposting site, a store or X.', status: 400 };
  }
  const k = kind === undefined ? existing.kind : normalizeKind(kind);
  if (k === 'historical' && link && !isWikipediaArticle(link)) return { error: 'Historical figures link to their English Wikipedia article.', status: 400 };
  await db
    .prepare(
      `UPDATE xm_source SET name = ?, person_name = ?, kind = ?, url = ?, aliases = ?, link_status = 'ok', link_fails = 0 WHERE id = ?`
    )
    .bind(
      clean,
      personName === undefined ? existing.person_name : String(personName || '').trim().slice(0, 120) || null,
      k,
      link,
      JSON.stringify(aliasesFor({ name: clean, url: link }, existing.aliases)),
      existing.id
    )
    .run();
  return { source: await getSource(db, existing.id) };
}

/** Remove a source: every meme credited to it goes back to no credit. */
export async function deleteSource(db, id) {
  const res = await db.prepare('DELETE FROM xm_source WHERE id = ?').bind(Number(id)).run();
  await db.prepare('DELETE FROM xm_post_source WHERE source_id NOT IN (SELECT id FROM xm_source)').run();
  return Number(res.meta?.changes) > 0;
}

/** Credit a meme to a source, or (sourceId null) remove its credit. */
export async function setPostSource(db, postId, sourceId) {
  if (sourceId == null) {
    await db.prepare('DELETE FROM xm_post_source WHERE post_id = ?').bind(Number(postId)).run();
    return;
  }
  await db
    .prepare('INSERT INTO xm_post_source (post_id, source_id) VALUES (?, ?) ON CONFLICT (post_id) DO UPDATE SET source_id = excluded.source_id')
    .bind(Number(postId), Number(sourceId))
    .run();
}

/** The source a meme is credited to, for the Edit dialog. */
export async function postSource(db, postId) {
  try {
    return shapeSource(
      await db.prepare('SELECT s.* FROM xm_post_source ps JOIN xm_source s ON s.id = ps.source_id WHERE ps.post_id = ?').bind(Number(postId)).first()
    );
  } catch (err) {
    if (missing(err)) return null;
    throw err;
  }
}

/* ---- the credit line ------------------------------------------------------ */

/** "instagram.com/sarahcandersen", "xkcd.com": a link's address as people read it. */
export function displayUrl(url) {
  try {
    const u = new URL(url);
    const path = u.pathname.replace(/\/+$/, '');
    const text = `${u.hostname.replace(/^www\./, '')}${path}`;
    return text.length > 42 ? `${text.slice(0, 41)}…` : text;
  } catch {
    return '';
  }
}

/**
 * What a meme page shows for its source, or null when it has none.
 * `source` = { name, person_name, kind, url } (url already dropped when the link is broken).
 * @returns {{ verb, who, url, linkText, historical } | null}
 */
export function creditFor(source) {
  if (!source?.name) return null;
  const kind = normalizeKind(source.kind);
  const who = (kind !== 'historical' && source.person_name) || source.name;
  const url = cleanUrl(source.url);
  const historical = kind === 'historical';
  // "Comic by Randall Munroe · xkcd": the link names the comic when the credit names its maker.
  const linkText = historical ? source.name : who !== source.name ? source.name : displayUrl(url);
  return { verb: CREDIT_VERB[kind], who, url, linkText, historical };
}

/** schema.org creator for an ImageObject, or null (a quoted historical figure did not make the image). */
export function creatorJsonLd(source) {
  if (!source?.name || source.kind === 'historical') return null;
  const url = cleanUrl(source.url);
  const person = source.person_name || (['artist', 'author'].includes(source.kind) ? source.name : null);
  const node = person ? { '@type': 'Person', name: person } : { '@type': 'Organization', name: source.name };
  if (url) node.url = url;
  const creditText = person && person !== source.name ? `${person} (${source.name})` : source.name;
  return { creator: node, creditText };
}

/* ---- what Claude is asked when it looks at an image ------------------------ */

/** Output schema for the source hint, shared by the caption call and the backfill's image look. */
export const SOURCE_HINT_SCHEMA = {
  type: 'object',
  description:
    'Who made this meme, only when the image itself says so. Otherwise name is "" and kind is "none".',
  properties: {
    name: {
      type: 'string',
      description: 'The maker as the image names them: a webcomic title, an artist or author, a handle, a site, or the person a quote is credited to. "" when the image names no one.'
    },
    kind: { type: 'string', enum: [...KINDS, 'none'] },
    evidence: {
      type: 'string',
      description: 'Where in the image it says so, e.g. "signature \'S. Andersen\' bottom right", "watermark xkcd.com", "quote ends — Mark Twain". "" when none.'
    }
  },
  required: ['name', 'kind', 'evidence']
};

export const SOURCE_RULES = `Source: fill in source_hint only when the image itself names who made it or who is quoted: a signature, a watermark, a handle, a web address, a copyright line, a webcomic's title panel, or a quote followed by a name. Copy the name as written. Never guess a maker from drawing style, a familiar template or what you know about a comic, and never name a person the image doesn't name. A screenshot of a social media post names its poster only when the poster is identifiable: a person's real name, or an established creator (a webcomic, a known artist or writer). A reaction image or stock photo with no credit names no one. Ignore these, they are not makers: watermarks or names of any meme maker or meme generator, app or sharing site where anyone makes or posts memes (Imgflip, Mematic, Kapwing, iFunny, 9GAG, Reddit, Imgur, Tumblr and the like), watermarks or credit lines of stock photo sites and agencies (Shutterstock, Getty Images, iStock, Adobe Stock, Alamy, Dreamstime, 123RF, Depositphotos, Unsplash, Pexels and the like, including a photographer credit that comes with one), and handles or page names of anonymous accounts that collect or repost memes (a Tumblr blog, Facebook page, Instagram or TikTok account such as "@dailymemedose" or "Sarcastic Moms Club"). Usernames on a screenshot of a Tumblr, Reddit, X, Facebook, Instagram or TikTok post or comment are never makers, even when the post is the whole meme; only a notable person shown by their real name counts. When the only name in the image is one of these, there is no source. Kinds: webcomic (a comic series), artist (an illustrator or cartoonist named as a person), author (a writer or poster), historical (a quote credited to a historical figure), publication (a newspaper, magazine, show or studio), other. When nothing in the image names a maker, use name "" and kind "none".`;
