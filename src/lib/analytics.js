/**
 * Cookie-free analytics on Cloudflare Workers Analytics Engine.
 *
 * Writing: each page the server sends, and each press of a share button,
 * becomes one data point. Nothing runs in the visitor's browser except the
 * share ping, no cookie is set, and no IP address or user agent is stored.
 * "Visitors" are estimated from a hash of the IP and user agent mixed with
 * the date and a server secret: it changes every day, is never stored
 * anywhere outside the data point's index, and can't be turned back into an
 * IP, so one person counts once per day at most.
 *
 * Reading: the admin stats page asks the Analytics Engine SQL API (needs
 * CF_ACCOUNT_ID and CF_ANALYTICS_TOKEN) plus a few D1 counts for favorites
 * and comments. Analytics Engine keeps 90 days.
 *
 * Data point layout (blobs are text):
 *   index1 visitor hash   blob1 'serve' | 'view' | 'share' | 'click'
 *   blob2 kind (home|post|tag|topics|news|page)
 *   blob3 path            blob4 referrer host ('' direct, 'internal')
 *   blob5 country         blob6 device            blob7 visitor hash
 *   blob8 share channel, or for a 'click' the article link (no query string)
 *   blob9 network number ('AS16509'), blob10 'dc' when that network is a
 *         hosting or cloud provider rather than a home or mobile ISP
 *
 * 'serve' is the server sending a page. 'view' is that page actually loading
 * in a browser: the page's script sends a one-line ping (see /track/view),
 * so scrapers that only download the HTML never become views. Views from
 * data-center networks ('dc') are left out of the stats as automated, and
 * counted separately so the stats page can say how many were dropped.
 * Data points from before Dec 2026 have no 'serve' rows and no network: their
 * 'view' rows are server-sent, and they are kept as they are.
 *
 * 'click' is a press on an article link in a News post (/news/<date>): the
 * page sends a one-line ping, like the share buttons do.
 *
 * 'game' is something a player did in The Listings, written by the server
 * as the game's API answers: blob2 'listings', blob3 '/listings/<date>',
 * blob8 the action ('open' | 'straight' | 'check' | 'rewind' | 'eject' |
 * 'wrong' | 'solved' | 'gave_up' | 'bonus', a special's bonus solved), double2 the seconds on the clock for
 * 'solved' and 'gave_up'.
 */
export const DATASET = 'xennialmemes_views';
export const SHARE_CHANNELS = ['bluesky', 'reddit', 'native', 'copy', 'download'];

const BOT_RE = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|fetch|monitor|uptime|headless|lighthouse|curl|wget|python|node-|axios|go-http|java\//i;

export const isBot = (ua) => !ua || BOT_RE.test(ua);

/*
 * Hosting and cloud networks. People browse from home and mobile ISPs; a page
 * request from one of these is almost always a script on a rented server, even
 * when it sends a normal browser user agent. Left out on purpose: Cloudflare
 * (13335), Akamai (36183) and Fastly (54113), which carry iCloud Private Relay
 * and WARP users, who are real people.
 */
const HOSTING_ASNS = new Set([
  16509, 14618, 8987, // Amazon / AWS
  15169, 396982, 19527, // Google, Google Cloud
  8075, // Microsoft / Azure
  45102, 37963, 24429, // Alibaba Cloud
  132203, 45090, 132591, // Tencent Cloud
  136907, 55990, 131444, // Huawei Cloud
  135377, // UCloud
  138915, // Kaopu Cloud
  14061, // DigitalOcean
  16276, // OVH
  24940, 213230, // Hetzner
  63949, // Linode
  20473, // Vultr / Choopa
  31898, // Oracle Cloud
  60781, 28753, // Leaseweb
  51167, 141995, // Contabo
  9009, // M247
  212238, 60068, // Datacamp / CDN77
  12876, // Scaleway
  197540, // netcup
  49981, // WorldStream
  36352, // ColoCrossing
  53667, // FranTech / BuyVM
  62240, // Clouvider
  396356, // Latitude.sh
  8100, // QuadraNet
  46606, // Unified Layer
  26496, // GoDaddy
  210644 // Aeza
]);
const HOSTING_ORG_RE =
  /amazon|\baws\b|google cloud|microsoft|azure|alibaba|aliyun|tencent|huawei cloud|digitalocean|\bovh|hetzner|linode|vultr|choopa|oracle|leaseweb|contabo|m247|datacamp|scaleway|hosting|data ?cent(er|re)|\bvps\b|dedicated server|colocation/i;

/** The request's network as 'AS12345', or '' when Cloudflare didn't say. */
export function networkOf(request) {
  const asn = Number(request.cf?.asn);
  return Number.isInteger(asn) && asn > 0 ? `AS${asn}` : '';
}

/** True when the request comes from a hosting or cloud provider's network. */
export function isDataCenter(request) {
  const asn = Number(request.cf?.asn);
  if (HOSTING_ASNS.has(asn)) return true;
  if ([13335, 36183, 54113].includes(asn)) return false;
  return HOSTING_ORG_RE.test(String(request.cf?.asOrganization || ''));
}

export function deviceClass(ua = '') {
  if (/iPad|Tablet|PlayBook|Silk/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) return 'tablet';
  if (/Mobi|iPhone|iPod|Android/i.test(ua)) return 'phone';
  return 'desktop';
}

/** Referring site as a bare host: '' for none, 'internal' for this site. */
export function referrerHost(referer, ownHost) {
  if (!referer) return '';
  try {
    const host = new URL(referer).hostname.replace(/^www\./, '').toLowerCase();
    if (host === String(ownHost).replace(/^www\./, '').toLowerCase()) return 'internal';
    return host.slice(0, 60);
  } catch {
    return '';
  }
}

export async function visitorHash(env, request, now = new Date()) {
  const secret = env.SESSION_SECRET || env.E9_ADMIN_API_KEY || 'xennialmemes';
  const day = now.toISOString().slice(0, 10);
  const ip = request.headers.get('cf-connecting-ip') || '';
  const ua = request.headers.get('user-agent') || '';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${day}|${secret}|${ip}|${ua}`));
  return [...new Uint8Array(digest)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function write(env, request, event, kind, path, channel = '', referer = request.headers.get('referer'), seconds = 0) {
  if (!env.ANALYTICS?.writeDataPoint) return;
  try {
    const ua = request.headers.get('user-agent') || '';
    if (isBot(ua)) return;
    const visitor = await visitorHash(env, request);
    env.ANALYTICS.writeDataPoint({
      indexes: [visitor],
      blobs: [
        event,
        kind,
        String(path).slice(0, 120),
        referrerHost(referer, new URL(request.url).hostname),
        request.cf?.country || request.headers.get('cf-ipcountry') || '',
        deviceClass(ua),
        visitor,
        channel,
        networkOf(request),
        isDataCenter(request) ? 'dc' : ''
      ],
      doubles: [1, Math.max(0, Math.min(86400, Number(seconds) || 0))]
    });
  } catch {
    // Analytics must never break a page.
  }
}

/** The server sent a page. Not a view until the page's script says it loaded. */
export const recordServe = (env, request, kind, path) => write(env, request, 'serve', kind, path);
/** A page loaded in a browser. `referrer` is the page's document.referrer. */
export const recordView = (env, request, kind, path, referrer = '') => write(env, request, 'view', kind, path, '', referrer);
export const recordShare = (env, request, channel, path) => write(env, request, 'share', 'post', path, channel);
/**
 * What kind of page a path is, for the view ping; null for anything the
 * server wouldn't count (admin pages, feeds, unknown shapes).
 */
export function kindOfPath(path) {
  const p = String(path || '');
  if (p === '/') return 'home';
  if (/^\/p\/[a-z0-9-]{1,100}$/.test(p)) return 'post';
  if (/^\/tag\/[a-z0-9-]{1,100}$/.test(p)) return 'tag';
  if (p === '/tags') return 'topics';
  if (p === '/news' || /^\/news\/\d{4}-\d{2}-\d{2}$/.test(p)) return 'news';
  if (p === '/about' || p === '/search' || p === '/listings') return 'page';
  return null;
}

export const recordNewsClick = (env, request, path, link) => write(env, request, 'click', 'news', path, link);

/** Something a player did in The Listings (see the 'game' data points above). */
export const GAME_ACTIONS = ['open', 'straight', 'check', 'rewind', 'eject', 'wrong', 'solved', 'gave_up', 'bonus'];
export const recordGame = (env, request, date, action, seconds = 0) =>
  GAME_ACTIONS.includes(action) ? write(env, request, 'game', 'listings', `/listings/${date}`, action, request.headers.get('referer'), seconds) : undefined;

/**
 * An article link as the stats keep it: scheme, host and path only. The query
 * string and fragment are dropped, so gift-link codes and tracking tags are
 * never stored. '' for anything that isn't an http(s) link.
 */
export function cleanLink(href) {
  try {
    const u = new URL(String(href));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    return `${u.protocol}//${u.hostname.replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}`.slice(0, 200);
  } catch {
    return '';
  }
}

/* ---- leaving out the admin's own visits ---------------------------------- */

const ADMIN_KEEP_DAYS = 95; // a little past the 90 days Analytics Engine keeps

/**
 * Remembers today's visitor code for a logged-in admin, so the stats page can
 * leave those visits out. Page views are counted before any login check is
 * possible (no cookie says who is asking), so this works after the fact: the
 * page's own script asks /api/site/me, which lands here, and every data point
 * with this code, before or after, is filtered out when stats are read.
 * Only the admin's anonymous daily code is kept, never an IP or an email.
 */
export async function markAdminVisitor(env, request, now = new Date()) {
  try {
    const hash = await visitorHash(env, request, now);
    const today = now.toISOString().slice(0, 10);
    const added = await env.DB.prepare('INSERT OR IGNORE INTO xm_state (key, value) VALUES (?, ?)').bind(`admin_hash:${hash}`, today).run();
    if (added?.meta?.changes) {
      const cutoff = new Date(now.getTime() - ADMIN_KEEP_DAYS * 86400000).toISOString().slice(0, 10);
      await env.DB.prepare("DELETE FROM xm_state WHERE key LIKE 'admin_hash:%' AND value < ?").bind(cutoff).run();
    }
  } catch {
    // Missing cache table or a hiccup: the only cost is an admin visit staying in the numbers.
  }
}

/** Visitor codes to leave out of the stats (hex only, so they are safe to put in SQL). */
export async function adminHashes(db) {
  try {
    const rows = (await db.prepare("SELECT key FROM xm_state WHERE key LIKE 'admin_hash:%'").all()).results;
    return rows.map((r) => String(r.key).slice('admin_hash:'.length)).filter((h) => /^[0-9a-f]{16}$/.test(h));
  } catch {
    return [];
  }
}

/* ---- reading ------------------------------------------------------------ */

export const analyticsConfigured = (env) => !!(env.ANALYTICS && env.CF_ACCOUNT_ID && env.CF_ANALYTICS_TOKEN);

/** Run one SQL query against the dataset; returns the rows. */
export async function queryAnalytics(env, sql, fetchImpl = fetch) {
  const res = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/analytics_engine/sql`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}` },
    body: sql
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Analytics query failed (${res.status}): ${body.errors?.[0]?.message || body.error || 'unknown error'}`);
  return (body.data || []).map((row) => ({ ...row }));
}

const SOURCE_NAMES = [
  [/^(.+\.)?google\./, 'Google'],
  [/^(.+\.)?bing\.com$/, 'Bing'],
  [/^(.+\.)?duckduckgo\.com$/, 'DuckDuckGo'],
  [/^(.+\.)?facebook\.com$|^fb\.com$|^l\.instagram\.com$/, 'Facebook'],
  [/^(.+\.)?reddit\.com$/, 'Reddit'],
  [/^bsky\.app$|^(.+\.)?bsky\.social$/, 'Bluesky'],
  [/^t\.co$|^(.+\.)?twitter\.com$|^x\.com$/, 'X'],
  [/^(.+\.)?pinterest\./, 'Pinterest']
];
export function sourceName(host) {
  if (!host) return 'Direct';
  return SOURCE_NAMES.find(([re]) => re.test(host))?.[1] || host;
}

const CHANNEL_NAMES = { native: 'Phone share', copy: 'Copy link', download: 'Download', reddit: 'Reddit', bluesky: 'Bluesky' };

function regionName(code) {
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(String(code).toUpperCase()) || code;
  } catch {
    return code;
  }
}

const num = (v) => Number(v) || 0;
const group = (rows, key) => {
  const out = new Map();
  for (const r of rows) out.set(key(r), (out.get(key(r)) || 0) + num(r.n));
  return [...out].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n);
};
const percentages = (rows, keep) => {
  const total = rows.reduce((s, r) => s + r.n, 0) || 1;
  const top = rows.slice(0, keep).map((r) => ({ name: r.name, pct: Math.round((r.n / total) * 100) }));
  const rest = 100 - top.reduce((s, r) => s + r.pct, 0);
  return rest > 0 && rows.length > keep ? [...top, { name: 'Other', pct: rest }] : top;
};

/**
 * Everything the stats page shows, for the last `days` days (7, 30 or 90)
 * and the same-length period before it.
 */
export async function buildStats(env, { days = 30, run = (sql) => queryAnalytics(env, sql) } = {}) {
  const N = [7, 30, 90].includes(Number(days)) ? Number(days) : 30;
  const T = DATASET;
  const since = (n) => `timestamp > NOW() - INTERVAL '${n}' DAY`;
  const mine = await adminHashes(env.DB);
  const notMine = mine.length ? ` AND blob7 NOT IN (${mine.map((h) => `'${h}'`).join(', ')})` : '';
  const human = `${notMine} AND blob10 != 'dc'`;
  const views = `blob1 = 'view' AND ${since(N)}${human}`;
  const shareRows = `blob1 = 'share' AND ${since(N)}${human}`;

  const news = `blob2 = 'news' AND ${since(N)}${human}`;
  const newsPrev = `blob2 = 'news' AND ${since(N * 2)} AND timestamp <= NOW() - INTERVAL '${N}' DAY${human}`;
  const [filtered, daily, totals, pages, topics, referrers, countries, devices, shares, sharesByPost, newsCur, newsPrior, newsPages, newsClicks, newsRefs, gameRows, gamePeriods] = await Promise.all([
    run(`SELECT blob1 AS event, IF(blob10 = 'dc', 'dc', 'ok') AS net, SUM(_sample_interval) AS n FROM ${T} WHERE blob1 IN ('serve', 'view') AND ${since(N)}${notMine} GROUP BY event, net`),
    run(`SELECT toStartOfInterval(timestamp, INTERVAL '1' DAY) AS day, SUM(_sample_interval) AS views, COUNT(DISTINCT blob7) AS visitors FROM ${T} WHERE ${views} GROUP BY day ORDER BY day`),
    run(`SELECT IF(${since(N)}, 'cur', 'prev') AS period, blob1 AS event, SUM(_sample_interval) AS n, COUNT(DISTINCT blob7) AS visitors FROM ${T} WHERE ${since(N * 2)}${human} GROUP BY period, event`),
    run(`SELECT blob3 AS path, SUM(_sample_interval) AS n FROM ${T} WHERE ${views} AND blob2 = 'post' GROUP BY path ORDER BY n DESC LIMIT 10`),
    run(`SELECT blob3 AS path, SUM(_sample_interval) AS n FROM ${T} WHERE ${views} AND blob2 = 'tag' GROUP BY path ORDER BY n DESC LIMIT 8`),
    run(`SELECT blob4 AS name, SUM(_sample_interval) AS n FROM ${T} WHERE ${views} AND blob4 != 'internal' GROUP BY name ORDER BY n DESC LIMIT 60`),
    run(`SELECT blob5 AS name, SUM(_sample_interval) AS n FROM ${T} WHERE ${views} GROUP BY name ORDER BY n DESC LIMIT 12`),
    run(`SELECT blob6 AS name, SUM(_sample_interval) AS n FROM ${T} WHERE ${views} GROUP BY name ORDER BY n DESC`),
    run(`SELECT blob8 AS name, SUM(_sample_interval) AS n FROM ${T} WHERE ${shareRows} GROUP BY name ORDER BY n DESC`),
    run(`SELECT blob3 AS path, SUM(_sample_interval) AS n FROM ${T} WHERE ${shareRows} GROUP BY path ORDER BY n DESC LIMIT 200`),
    run(`SELECT blob1 AS event, SUM(_sample_interval) AS n, COUNT(DISTINCT blob7) AS visitors FROM ${T} WHERE ${news} GROUP BY event`),
    run(`SELECT blob1 AS event, SUM(_sample_interval) AS n, COUNT(DISTINCT blob7) AS visitors FROM ${T} WHERE ${newsPrev} GROUP BY event`),
    run(`SELECT blob3 AS path, SUM(_sample_interval) AS n, COUNT(DISTINCT blob7) AS visitors FROM ${T} WHERE blob1 = 'view' AND ${news} GROUP BY path ORDER BY n DESC LIMIT 60`),
    run(`SELECT blob3 AS path, blob8 AS link, SUM(_sample_interval) AS n FROM ${T} WHERE blob1 = 'click' AND ${news} GROUP BY path, link ORDER BY n DESC LIMIT 300`),
    run(`SELECT blob4 AS name, SUM(_sample_interval) AS n FROM ${T} WHERE blob1 = 'view' AND ${news} AND blob4 != 'internal' GROUP BY name ORDER BY n DESC LIMIT 40`),
    run(`SELECT blob3 AS path, blob8 AS action, SUM(_sample_interval) AS n, COUNT(DISTINCT blob7) AS visitors, SUM(_sample_interval * double2) AS secs FROM ${T} WHERE blob1 = 'game' AND ${since(N)}${human} GROUP BY path, action ORDER BY path DESC LIMIT 2000`),
    run(`SELECT IF(${since(N)}, 'cur', 'prev') AS period, blob8 AS action, SUM(_sample_interval) AS n, COUNT(DISTINCT blob7) AS visitors, SUM(_sample_interval * double2) AS secs FROM ${T} WHERE blob1 = 'game' AND ${since(N * 2)}${human} GROUP BY period, action`)
  ]);

  const pick = (period, event, field = 'n') => num(totals.find((r) => r.period === period && r.event === event)?.[field]);
  const period = (p) => {
    const v = pick(p, 'view');
    const visitors = pick(p, 'view', 'visitors');
    return { views: v, visitors, pagesPerVisit: visitors ? Math.round((v / visitors) * 10) / 10 : 0, shares: pick(p, 'share') };
  };

  // D1: favorites and comments in each period, and favorites for the top memes.
  const db = env.DB;
  const ago = (n) => new Date(Date.now() - n * 86400000).toISOString();
  const count = async (table, where, from, to) =>
    num((await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}created_at >= ? AND created_at < ?`).bind(from, to).first())?.n);
  const now = new Date(Date.now() + 1000).toISOString();
  const [favCur, favPrev, comCur, comPrev] = await Promise.all([
    count('xm_favorite', '', ago(N), now),
    count('xm_favorite', '', ago(N * 2), ago(N)),
    count('xm_comment', "status = 'visible' AND ", ago(N), now),
    count('xm_comment', "status = 'visible' AND ", ago(N * 2), ago(N))
  ]);

  const slugOf = (path) => String(path).replace(/^\/(p|tag)\//, '');
  const postSlugs = pages.map((r) => slugOf(r.path));
  const posts = postSlugs.length
    ? (await db.prepare(`SELECT id, slug, title FROM xm_post WHERE slug IN (${postSlugs.map(() => '?').join(',')})`).bind(...postSlugs).all()).results
    : [];
  const favorites = posts.length
    ? (
        await db
          .prepare(`SELECT post_id, COUNT(*) AS n FROM xm_favorite WHERE created_at >= ? AND post_id IN (${posts.map(() => '?').join(',')}) GROUP BY post_id`)
          .bind(ago(N), ...posts.map((p) => p.id))
          .all()
      ).results
    : [];
  const sharesFor = new Map(sharesByPost.map((r) => [slugOf(r.path), num(r.n)]));
  const memes = pages.flatMap((r) => {
    const post = posts.find((p) => p.slug === slugOf(r.path));
    if (!post) return [];
    return [{ slug: post.slug, title: post.title, views: num(r.n), shares: sharesFor.get(post.slug) || 0, favorites: num(favorites.find((f) => f.post_id === post.id)?.n) }];
  });

  const tagSlugs = topics.map((r) => slugOf(r.path));
  const tagRows = tagSlugs.length
    ? (await db.prepare(`SELECT tag, label FROM xm_tag WHERE tag IN (${tagSlugs.map(() => '?').join(',')})`).bind(...tagSlugs).all()).results
    : [];
  const topicList = topics.map((r) => ({ slug: slugOf(r.path), label: tagRows.find((t) => t.tag === slugOf(r.path))?.label || slugOf(r.path).replace(/-/g, ' '), views: num(r.n) }));

  const newsSection = await buildNewsStats(db, { cur: newsCur, prev: newsPrior, pages: newsPages, clicks: newsClicks, refs: newsRefs });
  const listingsSection = await buildListingsStats(db, { rows: gameRows || [], periods: gamePeriods || [], days: N });

  // How much was left out as automated: pages served that never loaded in a
  // browser, and views from hosting networks.
  const f = (event, net) => num(filtered.find((r) => r.event === event && r.net === net)?.n);
  const automated = { neverLoaded: Math.max(0, f('serve', 'ok') - f('view', 'ok')), dataCenter: f('serve', 'dc') };

  const cur = { ...period('cur'), favorites: favCur, comments: comCur };
  const prev = { ...period('prev'), favorites: favPrev, comments: comPrev };
  return {
    configured: true,
    days: N,
    automated,
    totals: cur,
    prior: prev,
    daily: daily.map((r) => ({ day: String(r.day).slice(0, 10), views: num(r.views), visitors: num(r.visitors) })),
    memes,
    topics: topicList,
    sources: group(referrers, (r) => sourceName(r.name)).slice(0, 6),
    shares: group(shares, (r) => CHANNEL_NAMES[r.name] || r.name).filter((r) => r.name),
    devices: percentages(group(devices, (r) => (r.name || 'desktop')[0].toUpperCase() + (r.name || 'desktop').slice(1)), 3),
    countries: percentages(group(countries, (r) => (r.name ? regionName(r.name) : 'Unknown')), 4),
    news: newsSection,
    listings: listingsSection
  };
}

/** Solve-rate targets by weekday, from The Listings' design (Sunday: the themed grids, later). */
export const SOLVE_TARGETS = { 1: [90, 90], 2: [80, 85], 3: [80, 85], 4: [70, 75], 5: [70, 75], 6: [60, 70], 0: [70, 80] };

/**
 * The Listings part of the stats: per grid (by air date) how many played,
 * solved or gave up, the average solving time and the hints used; and the
 * totals against the period before. Titles come from xm_listing.
 */
export async function buildListingsStats(db, { rows, periods, days }) {
  const sum = (list, action, field = 'n') => list.filter((r) => r.action === action).reduce((t, r) => t + num(r[field]), 0);
  const summary = (list) => {
    const plays = sum(list, 'open', 'visitors');
    const solved = sum(list, 'solved');
    const hints = ['straight', 'check', 'rewind', 'eject'].reduce((t, a) => t + sum(list, a), 0);
    return {
      plays,
      solved,
      gaveUp: sum(list, 'gave_up'),
      solveRate: plays ? Math.round((solved / plays) * 100) : 0,
      avgSeconds: solved ? Math.round(sum(list, 'solved', 'secs') / solved) : 0,
      hintsPerPlay: plays ? Math.round((hints / plays) * 10) / 10 : 0
    };
  };
  const cur = summary(periods.filter((r) => r.period === 'cur'));
  const prev = summary(periods.filter((r) => r.period === 'prev'));
  const dateOf = (path) => (String(path).match(/^\/listings\/(\d{4}-\d{2}-\d{2})$/) || [])[1];
  const dates = [...new Set(rows.map((r) => dateOf(r.path)).filter(Boolean))].sort().reverse();
  let titles = new Map();
  let members = { cur: 0 };
  try {
    if (dates.length) {
      const found = (await db.prepare(`SELECT air_date, title FROM xm_listing WHERE air_date IN (${dates.map(() => '?').join(',')})`).bind(...dates).all()).results;
      titles = new Map(found.map((r) => [r.air_date, r.title]));
    }
    const since = new Date(Date.now() - days * 86400000).toISOString();
    members.cur = num((await db.prepare(`SELECT COUNT(DISTINCT person_id) AS n FROM xm_listing_play WHERE finished_at >= ?`).bind(since).first())?.n);
  } catch {
    // The Listings tables aren't migrated yet.
  }
  const grids = dates.map((date) => {
    const list = rows.filter((r) => dateOf(r.path) === date);
    const s = summary(list);
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    return {
      date,
      title: titles.get(date) || '',
      ...s,
      target: SOLVE_TARGETS[weekday],
      hints: { straight: sum(list, 'straight'), check: sum(list, 'check'), rewind: sum(list, 'rewind'), eject: sum(list, 'eject') },
      wrong: sum(list, 'wrong')
    };
  });
  if (!grids.length && !cur.plays && !prev.plays) return null;
  return { totals: { ...cur, members: members.cur }, prior: prev, grids };
}

/**
 * The News part of the stats: views of /news and the weekly posts, clicks
 * through to the articles, and where News readers came from. Week titles and
 * article titles come from xm_news; a click whose link no longer matches an
 * article in its week is left out of the article list.
 */
async function buildNewsStats(db, { cur, prev, pages, clicks, refs }) {
  const sum = (rows, event, field = 'n') => num(rows.find((r) => r.event === event)?.[field]);
  const summary = (rows) => {
    const views = sum(rows, 'view');
    const clicked = sum(rows, 'click');
    return { views, visitors: sum(rows, 'view', 'visitors'), clicks: clicked, clicksPerView: views ? Math.round((clicked / views) * 100) / 100 : 0 };
  };
  const slugOf = (path) => (String(path).match(/^\/news\/(\d{4}-\d{2}-\d{2})$/) || [])[1];
  const slugs = [...new Set([...pages.map((r) => slugOf(r.path)), ...clicks.map((r) => slugOf(r.path))].filter(Boolean))];
  let posts = [];
  if (slugs.length) {
    try {
      posts = (await db.prepare(`SELECT slug, title, items FROM xm_news WHERE slug IN (${slugs.map(() => '?').join(',')})`).bind(...slugs).all()).results;
    } catch {
      posts = []; // News table not migrated yet.
    }
  }
  const bySlug = new Map(posts.map((p) => [p.slug, { title: p.title, items: JSON.parse(p.items || '[]') }]));

  const clicksBySlug = new Map();
  const articles = [];
  for (const r of clicks) {
    const slug = slugOf(r.path);
    if (!slug) continue;
    clicksBySlug.set(slug, (clicksBySlug.get(slug) || 0) + num(r.n));
    const item = bySlug.get(slug)?.items.find((i) => cleanLink(i.url) === r.link);
    if (!item) continue;
    const found = articles.find((a) => a.week === slug && a.title === item.title);
    if (found) found.clicks += num(r.n);
    else articles.push({ title: item.title, source: item.source || '', week: slug, clicks: num(r.n) });
  }
  articles.sort((a, b) => b.clicks - a.clicks);

  const weeks = slugs
    .filter((slug) => bySlug.has(slug))
    .map((slug) => {
      const row = pages.find((r) => slugOf(r.path) === slug);
      return { slug, title: bySlug.get(slug).title, views: num(row?.n), visitors: num(row?.visitors), clicks: clicksBySlug.get(slug) || 0 };
    })
    .sort((a, b) => b.views - a.views || b.clicks - a.clicks || (a.slug < b.slug ? 1 : -1));

  const listing = pages.find((r) => r.path === '/news');
  return {
    totals: summary(cur),
    prior: summary(prev),
    listing: { views: num(listing?.n), visitors: num(listing?.visitors) },
    weeks: weeks.slice(0, 12),
    articles: articles.slice(0, 10),
    sources: group(refs, (r) => sourceName(r.name)).slice(0, 6)
  };
}
