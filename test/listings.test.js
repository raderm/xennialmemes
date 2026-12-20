import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLexicon, fillPattern, bestFills, rng } from '../src/lib/listings/fill.js';
import { patternsFor, patternProblem, slotsOf, numberSlots } from '../src/lib/listings/patterns.js';
import { createD1, createR2, request } from './helpers.js';
import { handleSite } from '../src/site/routes.js';
import { normalizeListing, lintClues, fillFromSpares, gameDate, addDays, allowedDate, resetSwitchCache, memeLinkFor, refreshMemeLinks, getById, LINK_REFRESH_MS } from '../src/lib/listings/listing.js';
import { cluePrompt, gridWords, toListing, CLUE_TOOL } from '../src/lib/listings/clues.js';
import { callTool } from '../src/ingest/claude.js';

test('pattern libraries hold only usable shapes', () => {
  const list = patternsFor(5);
  assert.ok(list.length >= 5, '5x5 has shapes');
  for (const p of list) assert.equal(patternProblem(p), null, p.join('/'));
  assert.throws(() => patternsFor(6), /No pattern library/);
  assert.equal(patternProblem(['#....', '.....', '.....', '.....', '.....']), 'not symmetric');
  assert.equal(patternProblem(['..#..', '.....', '#...#', '.....', '..#..']), 'has a word shorter than 3 letters');
});

test('numbering follows crossword order: across first, then down', () => {
  const { slots } = numberSlots(['##...', '#....', '.....', '....#', '...##']);
  assert.deepEqual(
    slots.map((s) => `${s.num}${s.dir}`),
    ['1A', '4A', '5A', '6A', '7A', '1D', '2D', '3D', '4D', '5D']
  );
});

// A 3x3 double word square: BAT / ORE / WED across, BOW / ARE / TED down.
const SQUARE = ['...', '...', '...'];
const WORDS = [
  { entry: 'BAT', quality: 4, ours: true, from: 'Shelf A' },
  { entry: 'ORE', quality: 4, ours: true, from: 'Shelf B' },
  { entry: 'WED', quality: 4, ours: true, from: 'Shelf C' },
  { entry: 'BOW', quality: 3 },
  { entry: 'ARE', quality: 3 },
  { entry: 'TED', quality: 3 },
  { entry: 'ADE', quality: 1 }
];

function checkFill(pattern, fill, lexicon) {
  // Every slot reads a lexicon word that matches the grid letters.
  for (const w of fill.words) {
    assert.ok(lexicon.info.has(w.word), `${w.word} is a word`);
    assert.equal(w.cells.map(([r, c]) => fill.rows[r][c]).join(''), w.word);
  }
  // Black squares stay black.
  pattern.forEach((row, r) => [...row].forEach((ch, c) => assert.equal(ch === '#', fill.rows[r][c] === '#')));
  // No word twice.
  assert.equal(new Set(fill.words.map((w) => w.word)).size, fill.words.length);
}

test('a fill uses only lexicon words, consistently, with no word twice', () => {
  const lexicon = buildLexicon(WORDS);
  const fill = fillPattern(SQUARE, lexicon, { random: rng(1), minOurs: 0 });
  assert.ok(fill, 'the square fills');
  checkFill(SQUARE, fill, lexicon);
});

test('everyday words below the quality floor are never used', () => {
  const lexicon = buildLexicon(WORDS);
  assert.equal(lexicon.info.has('ADE'), false);
  assert.equal(buildLexicon(WORDS, { minEverydayQuality: 1 }).info.has('ADE'), true);
});

test('excluded words (used recently) stay out of the lexicon', () => {
  const lexicon = buildLexicon(WORDS, { exclude: ['bat'] });
  assert.equal(lexicon.info.has('BAT'), false);
});

test('a grid needs its minimum of grid words, or there is no fill', () => {
  const lexicon = buildLexicon(WORDS);
  const fill = fillPattern(SQUARE, lexicon, { random: rng(2), minOurs: 3 });
  assert.ok(fill, 'three grid words fit');
  assert.equal(fill.words.filter((w) => w.ours).length, 3);
  // Only three grid words exist, so asking for four can't work.
  assert.equal(fillPattern(SQUARE, lexicon, { random: rng(2), minOurs: 4 }), null);
});

test('two grid words cross only when both are easy', () => {
  const pattern = ['...', '...', '...'];
  const words = [
    { entry: 'ABC', quality: 2, ours: true, from: 'x' },
    { entry: 'ADG', quality: 2, ours: true, from: 'y' },
    { entry: 'DEF', quality: 3 },
    { entry: 'GHI', quality: 3 },
    { entry: 'BEH', quality: 3 },
    { entry: 'CFI', quality: 3 }
  ];
  // ABC across and ADG down share the A: both are hard grid words, so no fill.
  assert.equal(fillPattern(pattern, buildLexicon(words), { random: rng(3), minOurs: 2 }), null);
  // Make them easy and the same grid is allowed.
  const easy = words.map((w) => (w.ours ? { ...w, quality: 4 } : w));
  const fill = fillPattern(pattern, buildLexicon(easy), { random: rng(3), minOurs: 2 });
  assert.ok(fill);
  assert.deepEqual(fill.rows, ['ABC', 'DEF', 'GHI']);
});

test('a locked word stays where it was put', () => {
  const lexicon = buildLexicon(WORDS);
  const slots = slotsOf(SQUARE);
  const across0 = slots.findIndex((s) => s.dir === 'A' && s.cells[0][0] === 0);
  const fill = fillPattern(SQUARE, lexicon, { random: rng(4), minOurs: 0, locked: { [across0]: 'BAT' } });
  assert.ok(fill);
  assert.deepEqual(fill.rows, ['BAT', 'ORE', 'WED']);
});

test('the same seed gives the same grid', () => {
  const lexicon = buildLexicon(WORDS);
  const a = bestFills(lexicon, { patterns: [SQUARE], seed: 9, attempts: 3, minOurs: 0 });
  const b = bestFills(lexicon, { patterns: [SQUARE], seed: 9, attempts: 3, minOurs: 0 });
  assert.deepEqual(a.map((f) => f.rows), b.map((f) => f.rows));
});

/* ---- Storing, checking and serving grids ---- */

// The example puzzle from the design doc.
const EXAMPLE = {
  title: 'Tuesday: Rabbit Ears and Late Fees',
  pattern: ['##...', '#....', '.....', '....#', '...##'],
  solution: ['##MTV', '#YEAH', 'BEANS', 'BANG#', 'CRT##'],
  clues: [
    { num: 1, dir: 'A', answer: 'MTV', voice: 'Network whose first letter became ancient history', straight: 'Cable music network', difficulty: 2 },
    { num: 4, dir: 'A', answer: 'YEAH', voice: 'Add "right" for the decade\'s favorite way to say no', straight: 'Casual "yes"', difficulty: 2 },
    { num: 5, dir: 'A', answer: 'BEANS', voice: 'Spilled at a sleepover?', straight: 'Legumes', difficulty: 3 },
    { num: 6, dir: 'A', answer: 'BANG', voice: 'Technical support, as practiced on the Zenith', straight: 'Loud noise', difficulty: 3 },
    { num: 7, dir: 'A', answer: 'CRT', voice: 'Reason the LAN party needed a hand truck, briefly', straight: 'Old screen type, briefly', difficulty: 3 },
    { num: 1, dir: 'D', answer: 'MEANT', voice: 'Intended, like track seven on a mix for a crush', straight: 'Intended', difficulty: 2 },
    { num: 2, dir: 'D', answer: 'TANG', voice: 'Breakfast of astronauts, per the commercials', straight: 'Sharp flavor', difficulty: 2 },
    { num: 3, dir: 'D', answer: 'VHS', voice: "Beta's conqueror", straight: 'Tape format', difficulty: 3 },
    { num: 4, dir: 'D', answer: 'YEAR', voice: 'Unit we feared the computers would misread', straight: 'Twelve months', difficulty: 3 },
    { num: 5, dir: 'D', answer: 'BBC', voice: "Tinky Winky's original network", straight: 'British broadcaster', difficulty: 3 }
  ],
  blurbs: { MTV: { blurb: 'Music videos, all day, once.', from: 'MTV videos all day' }, CRT: { blurb: 'Heavy.', from: "carrying a CRT to a friend's house" } }
};

const KEY = 'admin-key-789';
const env = () => {
  resetSwitchCache();
  return { DB: createD1(), E9_ADMIN_API_KEY: KEY };
};
const member = { verifySession: (t) => (t === 'member' ? { personId: 7, roles: [], level: 1 } : null) };
const call = (e, path, opts, deps = member) => handleSite(request(path, opts), e, deps);
const admin = (e, path, body) => call(e, path, { method: 'POST', body, headers: { authorization: `Bearer ${KEY}` } });
const today = gameDate();

async function airedExample(e, date = today, { on = true } = {}) {
  if (on) assert.equal((await admin(e, '/api/site/admin/listings/switch', { enabled: true })).status, 200);
  const saved = await (await admin(e, '/api/site/admin/listings', { listings: [EXAMPLE] })).json();
  const id = saved.saved[0].id;
  const res = await admin(e, `/api/site/admin/listings/${id}`, { status: 'approved', air_date: date });
  assert.equal(res.status, 200);
  return id;
}

test('a grid is checked before it is stored', () => {
  assert.ok(normalizeListing(EXAMPLE).listing);
  assert.match(normalizeListing({ ...EXAMPLE, solution: ['##MTV', '#YEAH', 'BEANS', 'BANG#', 'CRX##'] }).error, /7 Across: the clue is for CRT/);
  assert.match(normalizeListing({ ...EXAMPLE, clues: EXAMPLE.clues.slice(1) }).error, /1 Across has no clue/);
  assert.match(normalizeListing({ ...EXAMPLE, pattern: ['#....', '.....', '.....', '.....', '.....'] }).error, /not symmetric/);
});

test('clue notes catch giveaways, long clues and worn-out motifs', () => {
  const { listing } = normalizeListing(EXAMPLE);
  assert.deepEqual(lintClues(listing), []);
  listing.clues[2].voice = 'What a Beanie Baby was full of, according to its BEANS label tag thing';
  listing.clues[3].voice = 'My knees make this sound';
  const notes = lintClues(listing, [{ label: 'knees', pattern: '\\bknees?\\b', flags: 'i' }]);
  assert.ok(notes.some((n) => /5 Across \(BEANS\): the clue gives away its own answer/.test(n)));
  assert.ok(notes.some((n) => /5 Across \(BEANS\): the voice clue is over 12 words/.test(n)));
  assert.ok(notes.some((n) => /6 Across \(BANG\): leans on a worn-out motif \(knees\)/.test(n)));
});

test('the grid is served without its answers', async () => {
  const e = env();
  await airedExample(e);
  const res = await call(e, `/api/site/listings/grid?date=${today}`);
  assert.equal(res.status, 200);
  const text = await res.text();
  for (const answer of ['MTV', 'BEANS', 'MEANT', 'YEAR']) assert.ok(!text.includes(`"${answer}"`), `${answer} not in the response`);
  assert.ok(!/solution|straight|answer/.test(text));
  const grid = JSON.parse(text);
  assert.equal(grid.clues.length, 10);
  assert.deepEqual(grid.clues[0], { num: 1, dir: 'A', length: 3, clue: 'Network whose first letter became ancient history' });
});

test('players can check a word, reveal a square or a word, and see a straight clue', async () => {
  const e = env();
  await airedExample(e);
  const post = (path, body) => call(e, path, { method: 'POST', body: { date: today, ...body } });
  assert.deepEqual(await (await post('/api/site/listings/check', { num: 5, dir: 'A', letters: 'BEA S' })).json(), { wrong: [] });
  assert.deepEqual(await (await post('/api/site/listings/check', { num: 5, dir: 'A', letters: 'BOONS' })).json(), { wrong: [1, 2] });
  assert.deepEqual(await (await post('/api/site/listings/reveal', { num: 4, dir: 'D', index: 3 })).json(), { index: 3, letter: 'R' });
  assert.deepEqual(await (await post('/api/site/listings/reveal', { num: 4, dir: 'D' })).json(), { letters: 'YEAR' });
  assert.equal((await post('/api/site/listings/reveal', { num: 9, dir: 'D' })).status, 404);
  const straight = await call(e, `/api/site/listings/straight?date=${today}&num=6&dir=A`);
  assert.deepEqual(await straight.json(), { clue: 'Loud noise' });
});

test('finishing: a wrong grid gets a count, a right one gets the end card and a member play', async () => {
  const e = env();
  const id = await airedExample(e);
  const finish = (body, session) => call(e, '/api/site/listings/finish', { method: 'POST', session, body: { date: today, ...body } });
  const wrong = await (await finish({ grid: ['##MTV', '#YEAH', 'BEANS', 'BONG#', 'CRT##'] })).json();
  assert.deepEqual(wrong, { solved: false, wrong: 1 });
  assert.ok(!('solution' in wrong));
  const right = await (await finish({ grid: EXAMPLE.solution, stats: { seconds: 95, checks: 1 } }, 'member')).json();
  assert.equal(right.solved, true);
  assert.deepEqual(right.solution, EXAMPLE.solution);
  assert.deepEqual(right.gridWords.map((g) => g.answer).sort(), ['CRT', 'MTV']);
  // No memes on this test site, so no links.
  assert.equal(right.gridWords.find((g) => g.answer === 'MTV').link, null);
  const play = e.DB.raw.prepare('SELECT * FROM xm_listing_play').get();
  assert.equal(play.person_id, 7);
  assert.equal(play.listing_id, id);
  assert.equal(play.seconds, 95);
  const stats = await (await call(e, '/api/site/listings/me', { session: 'member' })).json();
  assert.equal(stats.played, 1);
  assert.equal(stats.streak, 1);
  assert.equal(stats.best, 1);
  assert.deepEqual(stats.week.at(-1), { date: today, result: 'solved' });
  assert.equal(stats.week.length, 7);
  // Giving up shows the answers too.
  const gaveUp = await (await finish({ grid: [], giveUp: true })).json();
  assert.equal(gaveUp.solved, false);
  assert.deepEqual(gaveUp.solution, EXAMPLE.solution);
});

test('only nearby dates for guests; members may play past grids; nobody gets the future', async () => {
  const e = env();
  const past = addDays(today, -5);
  const future = addDays(today, 5);
  await airedExample(e, past);
  assert.equal(allowedDate(today), true);
  assert.equal(allowedDate(future), false);
  assert.match((await (await call(e, `/api/site/listings/grid?date=${past}`)).json()).error, /Log in/);
  assert.equal((await call(e, `/api/site/listings/grid?date=${past}`, { session: 'member' })).status, 200);
  assert.equal((await call(e, `/api/site/listings/grid?date=${future}`, { session: 'member' })).status, 400);
  assert.equal((await call(e, `/api/site/listings/grid?date=${today}`)).status, 404);
});

test('review: only admins, approve before scheduling, one grid per date, retire unschedules', async () => {
  const e = env();
  await admin(e, '/api/site/admin/listings/switch', { enabled: true });
  assert.equal((await call(e, '/api/site/admin/listings', { method: 'POST', body: { listings: [EXAMPLE] } })).status, 403);
  const saved = await (await admin(e, '/api/site/admin/listings', { listings: [EXAMPLE, { ...EXAMPLE, title: '' }] })).json();
  assert.equal(saved.saved.length, 1);
  assert.match(saved.refused[0].error, /title/);
  const id = saved.saved[0].id;
  assert.match((await (await admin(e, `/api/site/admin/listings/${id}`, { air_date: today })).json()).error, /Approve/);
  assert.equal((await admin(e, `/api/site/admin/listings/${id}`, { status: 'approved', air_date: today })).status, 200);
  const second = (await (await admin(e, '/api/site/admin/listings', { listings: [EXAMPLE] })).json()).saved[0].id;
  assert.equal((await admin(e, `/api/site/admin/listings/${second}`, { status: 'approved', air_date: today })).status, 409);
  // Edit a clue in review.
  assert.equal((await admin(e, `/api/site/admin/listings/${id}`, { clues: [{ num: 6, dir: 'A', voice: 'The TV repair manual, abridged' }] })).status, 200);
  const grid = await (await call(e, `/api/site/listings/grid?date=${today}`)).json();
  assert.equal(grid.clues.find((c) => c.num === 6 && c.dir === 'A').clue, 'The TV repair manual, abridged');
  await admin(e, `/api/site/admin/listings/${id}`, { status: 'retired' });
  assert.equal((await call(e, `/api/site/listings/grid?date=${today}`)).status, 404);
});

test('daily upkeep fills empty days from approved spares, oldest first', async () => {
  const e = env();
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const id = (await (await admin(e, '/api/site/admin/listings', { listings: [EXAMPLE] })).json()).saved[0].id;
    await admin(e, `/api/site/admin/listings/${id}`, { status: 'approved' });
    ids.push(id);
  }
  const filled = await fillFromSpares(e.DB);
  assert.deepEqual(filled.map((f) => f.id), [ids[0], ids[1]]);
  assert.equal(filled[0].date, today);
  assert.deepEqual(await fillFromSpares(e.DB), []);
});

test('clue drafting: the prompt names every word, and the answer becomes a storable grid', async () => {
  const fill = {
    pattern: EXAMPLE.pattern,
    rows: EXAMPLE.solution,
    words: EXAMPLE.clues.map((c) => ({ word: c.answer, ours: ['MTV', 'CRT', 'VHS'].includes(c.answer), from: c.answer === 'CRT' ? "carrying a CRT to a friend's house" : 'x' }))
  };
  const words = gridWords(fill);
  assert.equal(words.length, 10);
  const { system, content } = cluePrompt(fill, 'SITE VOICE');
  assert.match(system, /^SITE VOICE/);
  assert.match(system, /ALLUDES/);
  assert.match(content, /7 Across: CRT \(3\) - one of our grid words, from "carrying a CRT to a friend's house"/);
  assert.match(content, /4 Down: YEAR \(4\)\n/);
  // A fake Claude answers with the doc's clues.
  const reply = { title: 'Rabbit Ears and Late Fees', clues: EXAMPLE.clues, blurbs: [{ answer: 'CRT', blurb: 'Heavy.' }, { answer: 'YEAR', blurb: 'not ours' }] };
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.output_config.format.type, 'json_schema');
    return new Response(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(reply) }], stop_reason: 'end_turn', usage: {} }), { status: 200 });
  };
  const drafted = await callTool({ apiKey: 'k', system, content, tool: CLUE_TOOL, fetchImpl });
  const { listing, error } = normalizeListing(toListing(fill, drafted, words));
  assert.equal(error, undefined);
  assert.equal(listing.title, 'Rabbit Ears and Late Fees');
  assert.deepEqual(listing.blurbs, { CRT: { blurb: 'Heavy.', from: "carrying a CRT to a friend's house" } });
});

test('the /listings page is a shell: nav link, script, no answers, in the sitemap', async () => {
  const e = env();
  await airedExample(e);
  const res = await call(e, '/listings');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<a href="\/listings" aria-current="page">The Listings<\/a>/);
  assert.match(html, /<script src="\/assets\/listings.js" defer><\/script>/);
  assert.match(html, /data-grid/);
  for (const answer of ['BEANS', 'MEANT', 'Spilled at a sleepover']) assert.ok(!html.includes(answer), `${answer} not in the page`);
  const home = await (await call(e, '/')).text();
  assert.match(home, /<a href="\/listings">The Listings<\/a>/);
  const sitemap = await (await call(e, '/sitemap.xml')).text();
  assert.match(sitemap, /\/listings<\/loc>/);
});

test('the switch: off by default; off hides the nav link and sitemap entry and keeps guests out, but not admins', async () => {
  const e = env();
  await airedExample(e, today, { on: false });
  const home = await (await call(e, '/')).text();
  assert.ok(!home.includes('href="/listings"'), 'no nav link while off');
  assert.ok(!(await (await call(e, '/sitemap.xml')).text()).includes('/listings<'));
  const off = await call(e, `/api/site/listings/grid?date=${today}`);
  assert.equal(off.status, 404);
  assert.equal((await off.json()).off, true);
  const page = await call(e, '/listings');
  assert.match(await page.text(), /<meta name="robots" content="noindex">/);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  // An admin can still play it.
  const asAdmin = { verifySession: () => ({ personId: 1, roles: [], level: 1, email: 'boss@example.com' }) };
  const e2 = { ...e, ADMIN_EMAILS: 'boss@example.com' };
  assert.equal((await call(e2, `/api/site/listings/grid?date=${today}`, { session: 'x' }, asAdmin)).status, 200);
  // Turn it on.
  assert.equal((await admin(e, '/api/site/admin/listings/switch', { enabled: 'yes' })).status, 400);
  await admin(e, '/api/site/admin/listings/switch', { enabled: true });
  assert.equal((await call(e, `/api/site/listings/grid?date=${today}`)).status, 200);
  assert.match(await (await call(e, '/')).text(), /<a href="\/listings">The Listings<\/a>/);
});

test('the review page and its data: schedule, spares, used words; admins only', async () => {
  const e = env();
  const id = await airedExample(e);
  const spare = (await (await admin(e, '/api/site/admin/listings', { listings: [EXAMPLE] })).json()).saved[0].id;
  await admin(e, `/api/site/admin/listings/${spare}`, { status: 'approved' });
  await admin(e, '/api/site/admin/listings', { listings: [EXAMPLE] });
  const res = await call(e, '/api/site/admin/listings', { headers: { authorization: `Bearer ${KEY}` } });
  const data = await res.json();
  assert.equal(data.enabled, true);
  assert.equal(data.schedule.days.length, 14);
  assert.deepEqual(data.schedule.days[0], { date: today, listing: { id, title: EXAMPLE.title, status: 'approved' } });
  assert.equal(data.schedule.days[1].listing, null);
  assert.equal(data.schedule.spares, 1);
  assert.deepEqual(data.listings.map((l) => l.status), ['proposed', 'approved', 'approved']);
  assert.deepEqual(data.usedWords, ['CRT', 'MTV']);
  assert.equal((await call(e, '/api/site/admin/listings')).status, 403);
  assert.equal((await call(e, '/admin/listings')).status, 403, 'logged out: no admin page');
  const adminDeps = { verifySession: (t) => (t === 'admin' ? { personId: 1, level: 3, roles: ['r'] } : null), adminRoleId: 'r' };
  const page = await (await call(e, '/admin/listings', { headers: { cookie: 'xm_admin=admin' } }, adminDeps)).text();
  assert.match(page, /data-switch/);
  assert.match(page, /<script src="\/assets\/listings-admin.js" defer><\/script>/);
});

test('the game day changes at midnight Eastern, with a little slack for clocks', () => {
  // 03:30 UTC on Jan 15 is 10:30 PM on Jan 14 in New York (EST).
  const winter = Date.parse('2027-01-15T03:30:00Z');
  assert.equal(gameDate(winter), '2027-01-14');
  assert.equal(allowedDate('2027-01-14', winter), true);
  assert.equal(allowedDate('2027-01-15', winter), false, 'tomorrow is off limits');
  // 04:55 UTC is 11:55 PM EST: a clock running a few minutes fast may already ask for the next day.
  assert.equal(allowedDate('2027-01-15', Date.parse('2027-01-15T04:55:00Z')), true);
  assert.equal(allowedDate('2027-01-15', Date.parse('2027-01-15T04:40:00Z')), false);
  // Summer: midnight EDT is 04:00 UTC.
  assert.equal(gameDate(Date.parse('2027-07-04T03:59:00Z')), '2027-07-03');
  assert.equal(gameDate(Date.parse('2027-07-04T04:01:00Z')), '2027-07-04');
  assert.equal(addDays('2027-02-28', 1), '2027-03-01');
});

test('play stats: each action is counted once, a resent win is not counted again, admins see per-grid numbers', async () => {
  const points = [];
  const e = { ...env(), ANALYTICS: { writeDataPoint: (p) => points.push(p) }, SESSION_SECRET: 's' };
  await airedExample(e);
  const ua = { 'user-agent': 'Mozilla/5.0 (Macintosh) AppleWebKit/605 Safari/605', 'cf-connecting-ip': '203.0.113.5' };
  const post = (path, body, session) => call(e, path, { method: 'POST', session, headers: ua, body: { date: today, ...body } });
  await call(e, `/api/site/listings/grid?date=${today}`, { headers: ua });
  await call(e, `/api/site/listings/straight?date=${today}&num=6&dir=A`, { headers: ua });
  await post('/api/site/listings/check', { num: 5, dir: 'A', letters: 'BOONS' });
  await post('/api/site/listings/reveal', { num: 4, dir: 'D', index: 0 });
  await post('/api/site/listings/reveal', { num: 4, dir: 'D' });
  await post('/api/site/listings/finish', { grid: ['##MTV', '#YEAH', 'BEANS', 'BONG#', 'CRT##'] });
  await post('/api/site/listings/finish', { grid: EXAMPLE.solution, stats: { seconds: 125 } });
  await post('/api/site/listings/finish', { grid: EXAMPLE.solution, stats: { seconds: 125 }, resend: true }, 'member');
  const game = points.filter((p) => p.blobs[0] === 'game');
  assert.deepEqual(game.map((p) => p.blobs[7]), ['open', 'straight', 'check', 'rewind', 'eject', 'wrong', 'solved']);
  assert.ok(game.every((p) => p.blobs[1] === 'listings' && p.blobs[2] === `/listings/${today}`));
  assert.deepEqual(game.at(-1).doubles, [1, 125]);
  // The member's resend still saved their win.
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) AS n FROM xm_listing_play').get().n, 1);
});

test('play stats: per grid against its weekday target, totals against the period before', async () => {
  const { buildListingsStats } = await import('../src/lib/analytics.js');
  const e = env();
  await airedExample(e, '2027-01-12'); // a Tuesday: target 80-85%
  const row = (path, action, n, visitors = n, secs = 0) => ({ path, action, n: String(n), visitors: String(visitors), secs: String(secs) });
  const rows = [
    row('/listings/2027-01-12', 'open', 40, 20),
    row('/listings/2027-01-12', 'solved', 12, 12, 12 * 150),
    row('/listings/2027-01-12', 'gave_up', 3),
    row('/listings/2027-01-12', 'check', 9),
    row('/listings/2027-01-11', 'open', 10, 10),
    row('/listings/2027-01-11', 'solved', 10, 10, 10 * 60)
  ];
  const periods = [
    { period: 'cur', action: 'open', n: '50', visitors: '30', secs: '0' },
    { period: 'cur', action: 'solved', n: '22', visitors: '22', secs: String(12 * 150 + 10 * 60) },
    { period: 'cur', action: 'check', n: '9', visitors: '5', secs: '0' },
    { period: 'prev', action: 'open', n: '10', visitors: '10', secs: '0' }
  ];
  const s = await buildListingsStats(e.DB, { rows, periods, days: 30 });
  assert.deepEqual(s.totals, { plays: 30, solved: 22, gaveUp: 0, solveRate: 73, avgSeconds: 109, hintsPerPlay: 0.3, members: 0 });
  assert.equal(s.prior.plays, 10);
  assert.deepEqual(s.grids.map((g) => g.date), ['2027-01-12', '2027-01-11']);
  const tue = s.grids[0];
  assert.equal(tue.title, EXAMPLE.title);
  assert.equal(tue.plays, 20);
  assert.equal(tue.solveRate, 60);
  assert.deepEqual(tue.target, [80, 85]);
  assert.equal(tue.avgSeconds, 150);
  assert.equal(tue.hints.check, 9);
  assert.equal(s.grids[1].title, '');
  assert.equal(await buildListingsStats(e.DB, { rows: [], periods: [], days: 30 }), null);
});

test('drafting from the review page: word lists from R2, then Claude writes the clues and the grid waits for review', async () => {
  const e = { ...env(), MEDIA: createR2(), ANTHROPIC_API_KEY: 'k' };
  const asAdmin = (path, init = {}) => call(e, path, { ...init, headers: { authorization: `Bearer ${KEY}`, ...(init.headers || {}) } });
  // No word lists yet: say how to get them there.
  assert.match((await (await asAdmin('/api/site/admin/listings/words')).json()).error, /npm run voice:publish/);
  const bytes = (t) => new TextEncoder().encode(t);
  await e.MEDIA.put('listings/grid-words.csv', bytes('entry,from,kind,quality,sampled,note\nMTV,MTV videos all day,acronym,5,yes,\n'));
  await e.MEDIA.put('listings/everyday-words.csv', bytes('entry,score,quality,ours\nYEAH,80,3,\n'));
  const words = await (await asAdmin('/api/site/admin/listings/words')).json();
  assert.match(words.grid, /MTV,MTV videos all day/);
  assert.match(words.everyday, /YEAH,80,3/);
  // Only admins.
  assert.equal((await call(e, '/api/site/admin/listings/words')).status, 403);

  // A filled grid comes in; a fake Claude answers with the doc's clues.
  const realFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push(JSON.parse(init.body));
    const reply = { title: 'Rabbit Ears and Late Fees', clues: EXAMPLE.clues, blurbs: [{ answer: 'MTV', blurb: 'Music videos, once.' }] };
    return new Response(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(reply) }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 10 } }), { status: 200 });
  };
  try {
    const fill = {
      pattern: EXAMPLE.pattern,
      rows: EXAMPLE.solution,
      words: EXAMPLE.clues.map((c) => ({ word: c.answer, ours: c.answer === 'MTV', from: c.answer === 'MTV' ? 'MTV videos all day' : '', quality: 4 }))
    };
    const res = await asAdmin('/api/site/admin/listings/draft', { method: 'POST', body: fill });
    assert.equal(res.status, 200);
    const saved = await res.json();
    assert.equal(saved.title, 'Rabbit Ears and Late Fees');
    // The system prompt is the site voice plus the clue rules; the grid's words are in the message.
    assert.match(sent[0].system[0].text, /ALLUDES/);
    assert.match(JSON.stringify(sent[0].messages), /1 Across: MTV \(3\) - one of our grid words/);
    const row = e.DB.raw.prepare('SELECT * FROM xm_listing WHERE id = ?').get(saved.id);
    assert.equal(row.status, 'proposed');
    assert.deepEqual(JSON.parse(row.blurbs), { MTV: { blurb: 'Music videos, once.', from: 'MTV videos all day' } });
    // A broken grid is refused before Claude is asked.
    const bad = await asAdmin('/api/site/admin/listings/draft', { method: 'POST', body: { ...fill, rows: ['##MTV', '#YEAH', 'BEANS', 'BANG#', 'C1T##'] } });
    assert.equal(bad.status, 400);
    assert.equal(sent.length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('meme links: a matching topic, else a search that finds memes, else none; kept a week', async () => {
  const e = env();
  const db = e.DB;
  let n = 0;
  const meme = (title, description, tags) => {
    n++;
    const { lastInsertRowid } = db.raw
      .prepare(`INSERT INTO xm_post (slug, title, alt_text, description, tags, image_key, mime_type, drive_file_id) VALUES (?, ?, ?, ?, ?, ?, 'image/png', ?)`)
      .run(`m${n}`, title, title, description, JSON.stringify(tags), `m${n}.png`, `d${n}`);
    for (const t of tags) db.raw.prepare('INSERT OR IGNORE INTO xm_post_tag (post_id, tag) VALUES (?, ?)').run(lastInsertRowid, t);
  };
  db.raw.prepare(`INSERT INTO xm_tag (tag, label, category) VALUES ('vhs', 'VHS', 'tv-movies'), ('waynes-world', 'Wayne''s World', 'tv-movies')`).run();
  meme('Be kind, rewind', 'The tape is the point.', ['vhs']);
  meme('Party on', 'Excellent.', ['waynes-world']);
  meme('Hauling the monitor', 'We carried a CRT across town for one LAN party.', ['computers']);
  meme('Kickflip', 'Skateboard summer.', ['skating']);
  const tags = (await import('../src/lib/tags.js')).usedTags;
  const all = await tags(db, { limit: 5000 });
  // A topic whose name is the answer, or the answer's shelf item.
  assert.equal(await memeLinkFor(db, 'VHS', 'fansubs on VHS', all), '/tag/vhs');
  assert.equal(await memeLinkFor(db, 'GARTH', "Wayne's World", all), '/tag/waynes-world');
  // No topic: the shelf item's key words, if that search finds memes.
  assert.equal(await memeLinkFor(db, 'CRT', "carrying a CRT to a friend's house", all), '/search?q=crt');
  // SKA appears inside "skateboard", which doesn't count: no link.
  assert.equal(await memeLinkFor(db, 'SKA', "ska's brief moment", all), '');
  assert.equal(await memeLinkFor(db, 'TANG', '', all), '');

  // On a grid: looked up once, saved, and not again until a week has passed.
  const { listing } = normalizeListing({ ...EXAMPLE, blurbs: { CRT: { blurb: 'Heavy.', from: "carrying a CRT to a friend's house" }, MTV: { blurb: 'Once.', from: 'MTV videos all day' } } });
  const { saveProposed } = await import('../src/lib/listings/listing.js');
  const id = await saveProposed(db, listing);
  const now = Date.parse('2027-01-10T12:00:00Z');
  const first = await refreshMemeLinks(db, await getById(db, id), now);
  const blurbs = JSON.parse(first.blurbs);
  assert.equal(blurbs.CRT.link, '/search?q=crt');
  assert.equal(blurbs.MTV.link, '');
  assert.equal(JSON.parse((await getById(db, id)).blurbs).CRT.link, '/search?q=crt', 'saved with the grid');
  meme('Music television', 'When MTV played videos.', ['tv']);
  const soon = await refreshMemeLinks(db, await getById(db, id), now + 86400000);
  assert.equal(JSON.parse(soon.blurbs).MTV.link, '', 'not looked up again within the week');
  const later = await refreshMemeLinks(db, await getById(db, id), now + LINK_REFRESH_MS + 1);
  assert.equal(JSON.parse(later.blurbs).MTV.link, '/search?q=mtv%20videos', 'a new meme shows up after a week');
});

test('halves of split terms: a bonus on top of the whole-term minimum, two at most, clued through the whole', () => {
  // A 3x3 double word square: BAT / ORE / WED across, BOW / ARE / TED down.
  const base = [
    { entry: 'BAT', quality: 4, ours: true, from: 'Batman: The Animated Series', partOf: 'BATMAN' },
    { entry: 'ORE', quality: 4, ours: true, from: 'x', partOf: 'OREGONTRAIL' },
    { entry: 'WED', quality: 4, ours: true, from: 'y', partOf: 'WEDDINGSINGER' },
    { entry: 'BOW', quality: 3 },
    { entry: 'ARE', quality: 3 },
    { entry: 'TED', quality: 3 }
  ];
  // Three halves and no whole terms: halves don't meet a minimum of one whole term.
  assert.equal(fillPattern(SQUARE, buildLexicon(base), { random: rng(1), minOurs: 1 }), null);
  // With no minimum, still no more than two halves in a grid.
  assert.equal(fillPattern(SQUARE, buildLexicon(base), { random: rng(1), minOurs: 0 }), null);
  assert.ok(fillPattern(SQUARE, buildLexicon(base), { random: rng(1), minOurs: 0, maxParts: 3 }));
  // Make TED a whole term and WED an everyday word: one whole term and two halves fits.
  const words = base.map((w) => (w.entry === 'TED' ? { ...w, ours: true, from: 'Bill & Ted', quality: 4 } : w.entry === 'WED' ? { entry: 'WED', quality: 3 } : w));
  const fill = fillPattern(SQUARE, buildLexicon(words), { random: rng(2), minOurs: 1 });
  assert.ok(fill);
  assert.equal(fill.words.filter((w) => w.partOf).length, 2);

  // The prompt names the whole term for a half; the blurb keeps it.
  const words5 = EXAMPLE.clues.map((c) => ({ word: c.answer, ours: ['MTV', 'BANG'].includes(c.answer), from: c.answer === 'BANG' ? 'Bangs' : 'MTV videos all day', partOf: c.answer === 'BANG' ? 'BIGBANG' : '' }));
  const fill5 = { pattern: EXAMPLE.pattern, rows: EXAMPLE.solution, words: words5 };
  const { content, words: gw } = cluePrompt(fill5, 'VOICE');
  assert.match(content, /6 Across: BANG \(4\) - half of our grid word BIGBANG, from "Bangs": clue it through BIGBANG/);
  const listing = toListing(fill5, { title: 'T', clues: EXAMPLE.clues, blurbs: [{ answer: 'BANG', blurb: 'The whole thing.' }] }, gw);
  assert.deepEqual(listing.blurbs.BANG, { blurb: 'The whole thing.', from: 'Bangs', partOf: 'BIGBANG' });
  assert.equal(normalizeListing(listing).listing.blurbs.BANG.partOf, 'BIGBANG');
});

test('the homepage strip shows today\'s grid only while the game is on the air', async () => {
  const e = env();
  // Off by default: no strip, no script.
  let page = await (await call(e, '/')).text();
  assert.doesNotMatch(page, /data-lstrip/);
  // On, but nothing airs today: still no strip.
  assert.equal((await admin(e, '/api/site/admin/listings/switch', { enabled: true })).status, 200);
  resetSwitchCache();
  page = await (await call(e, '/')).text();
  assert.doesNotMatch(page, /data-lstrip/);
  // On with today's grid: the strip, its title, the tagline and the script that personalizes it.
  await airedExample(e, today, { on: false });
  resetSwitchCache();
  page = await (await call(e, '/')).text();
  assert.match(page, new RegExp(`data-lstrip data-date="${today}" data-pattern="${EXAMPLE.pattern.join('/')}"`));
  assert.match(page, new RegExp(`<strong data-lstrip-head>${EXAMPLE.title}</strong>`));
  assert.match(page, /A daily mini-crossword for Xennials\. No cheat codes\./);
  assert.match(page, /<script src="\/assets\/listings-strip\.js" defer><\/script>/);
  assert.equal((page.match(/class="lstrip-cell"/g) || []).length, EXAMPLE.pattern.join('').replace(/#/g, '').length);
  // Older pages of the feed don't repeat it.
  assert.doesNotMatch(await (await call(e, '/?before=999999')).text(), /data-lstrip/);
  // The game page carries the same tagline.
  assert.match(await (await call(e, '/listings')).text(), /A daily mini-crossword for Xennials\. No cheat codes\./);
});

test('specials: Christmas Day, its own word list, a bonus grid, and only on its day', async () => {
  const { specialOn, nextAirDate, SPECIALS } = await import('../src/lib/listings/specials.js');
  assert.equal(specialOn('2026-12-25')?.id, 'christmas');
  assert.equal(specialOn('2026-12-24'), null);
  assert.equal(nextAirDate(SPECIALS.christmas, '2026-12-20'), '2026-12-25');
  assert.equal(nextAirDate(SPECIALS.christmas, '2026-12-26'), '2027-12-25');

  const e = { ...env(), MEDIA: createR2(), ANTHROPIC_API_KEY: 'k' };
  const asAdmin = (path, init = {}) => call(e, path, { ...init, headers: { authorization: `Bearer ${KEY}`, ...(init.headers || {}) } });
  const bytes = (t) => new TextEncoder().encode(t);
  // The special's word list stands in for the grid words.
  assert.match((await (await asAdmin('/api/site/admin/listings/words?special=christmas')).json()).error, /Christmas Day word list/);
  await e.MEDIA.put('listings/specials/christmas.csv', bytes('entry,from,kind,quality,sampled,note,part_of\nMTV,MTV videos all day,acronym,5,yes,,\n'));
  await e.MEDIA.put('listings/everyday-words.csv', bytes('entry,score,quality,ours\nYEAH,80,3,\n'));
  assert.match((await (await asAdmin('/api/site/admin/listings/words?special=christmas')).json()).grid, /MTV videos all day/);
  assert.equal((await asAdmin('/api/site/admin/listings/words?special=arbor-day')).status, 404);
  const admin = await (await asAdmin('/api/site/admin/listings')).json();
  assert.deepEqual(admin.specials.map((s) => s.id), ['christmas']);

  // Drafting a special: two Claude calls, the 5x5 and the 3x3 bonus.
  const realFetch = globalThis.fetch;
  const sent = [];
  const bonusClues = [
    { num: 1, dir: 'A', answer: 'BAT', voice: 'Swung at a piñata, maybe', straight: 'Club', difficulty: 2 },
    { num: 4, dir: 'A', answer: 'ORE', voice: 'Lump of coal, loosely', straight: 'Mined rock', difficulty: 2 },
    { num: 5, dir: 'A', answer: 'WED', voice: 'Did, under the mistletoe and then some', straight: 'Married', difficulty: 2 },
    { num: 1, dir: 'D', answer: 'BOW', voice: 'Stuck on top of the box', straight: 'Ribbon knot', difficulty: 2 },
    { num: 2, dir: 'D', answer: 'ARE', voice: 'What we still ___, deep down', straight: 'Exist', difficulty: 2 },
    { num: 3, dir: 'D', answer: 'TED', voice: 'Bill’s excellent partner', straight: 'Theodore, for short', difficulty: 2 }
  ];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    const isBonus = /3x3 bonus grid/.test(JSON.stringify(body.messages));
    const reply = isBonus
      ? { title: 'Stocking stuffer', clues: bonusClues, blurbs: [] }
      : { title: 'A Very Wish Book Christmas', clues: EXAMPLE.clues, blurbs: [{ answer: 'MTV', blurb: 'Music videos, once.' }] };
    return new Response(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(reply) }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 10 } }), { status: 200 });
  };
  let id;
  try {
    const fill = {
      pattern: EXAMPLE.pattern,
      rows: EXAMPLE.solution,
      words: EXAMPLE.clues.map((c) => ({ word: c.answer, ours: c.answer === 'MTV', from: c.answer === 'MTV' ? 'MTV videos all day' : '', note: c.answer === 'MTV' ? 'Music, on TV' : '', quality: 4 })),
      special: 'christmas',
      bonus: { pattern: SQUARE, rows: ['BAT', 'ORE', 'WED'], words: [{ word: 'BOW', ours: true, from: 'everyday holiday words', quality: 4 }] }
    };
    const res = await asAdmin('/api/site/admin/listings/draft', { method: 'POST', body: fill });
    assert.equal(res.status, 200, await res.clone().text());
    id = (await res.json()).id;
    assert.equal(sent.length, 2);
    const main = JSON.stringify(sent[0].messages);
    assert.match(main, /Christmas Day holiday special/);
    assert.match(main, /1 Across: MTV \(3\) - one of our theme words, from \\"MTV videos all day\\" \(Music, on TV\)/);
    assert.match(JSON.stringify(sent[1].messages), /Title it \\"Stocking stuffer\\"/);
    const row = e.DB.raw.prepare('SELECT * FROM xm_listing WHERE id = ?').get(id);
    assert.equal(row.theme, 'christmas');
    assert.equal(JSON.parse(row.bonus).solution, 'BAT/ORE/WED');
    // An unknown special, or a broken bonus, is refused before Claude is asked.
    assert.equal((await asAdmin('/api/site/admin/listings/draft', { method: 'POST', body: { ...fill, special: 'arbor-day' } })).status, 400);
    assert.equal((await asAdmin('/api/site/admin/listings/draft', { method: 'POST', body: { ...fill, bonus: { ...fill.bonus, rows: ['BAT', 'ORE'] } } })).status, 400);
    assert.equal(sent.length, 2);
  } finally {
    globalThis.fetch = realFetch;
  }

  // It airs on Christmas Day only, and is never a spare for an ordinary day.
  const approve = (body) => asAdmin(`/api/site/admin/listings/${id}`, { method: 'POST', body });
  assert.match((await (await approve({ status: 'approved', air_date: '2026-12-24' })).json()).error, /only air on Christmas Day/);
  assert.equal((await approve({ status: 'approved', air_date: '2026-12-25' })).status, 200);
  assert.equal((await approve({ air_date: null })).status, 200);
  assert.equal((await (await asAdmin('/api/site/admin/listings')).json()).schedule.spares, 0);
  assert.deepEqual(await fillFromSpares(e.DB), []);
  // Bonus clues can be edited at review.
  assert.equal((await approve({ bonusClues: [{ num: 1, dir: 'A', voice: 'Took a swing at it' }] })).status, 200);
  assert.equal(JSON.parse(e.DB.raw.prepare('SELECT bonus FROM xm_listing WHERE id = ?').get(id).bonus).clues[0].voice, 'Took a swing at it');

  // Playing it (aired today here, straight into the table, to skip the calendar).
  e.DB.raw.prepare('UPDATE xm_listing SET air_date = ? WHERE id = ?').run(today, id);
  assert.equal((await asAdmin('/api/site/admin/listings/switch', { method: 'POST', body: { enabled: true } })).status, 200);
  resetSwitchCache();
  const grid = await (await call(e, `/api/site/listings/grid?date=${today}`)).json();
  assert.equal(grid.special.name, 'Holiday Special');
  assert.equal(grid.special.prompt, undefined);
  assert.equal(grid.bonus, true);
  const bonus = await (await call(e, `/api/site/listings/bonus?date=${today}`)).json();
  assert.deepEqual(bonus.pattern, SQUARE);
  assert.equal(bonus.clues.length, 6);
  assert.ok(!JSON.stringify(bonus).includes('BAT'), 'no answers before it is solved');
  const check = (body) => call(e, '/api/site/listings/bonus', { method: 'POST', body: { date: today, ...body } });
  const wrong = await (await check({ grid: ['BAT', 'ORE', 'WEX'] })).json();
  assert.deepEqual(wrong, { solved: false, wrong: [[2, 2]] });
  assert.deepEqual(await (await check({ grid: ['BAT', 'ORE', 'WED'] })).json(), { solved: true, wrong: [], solution: ['BAT', 'ORE', 'WED'] });
  assert.deepEqual((await (await check({ grid: [], giveUp: true })).json()).solution, ['BAT', 'ORE', 'WED']);
  // The homepage strip wears the special's words.
  const home = await (await call(e, '/')).text();
  assert.match(home, /class="lstrip is-special"/);
  assert.match(home, /The Listings · Holiday Special · /);
  assert.match(home, /Unwrap today(&#39;|')s grid/);
  assert.match(home, /data-bonus="Stocking stuffer"/);
});

test('an ordinary day has no bonus', async () => {
  const e = env();
  await airedExample(e);
  resetSwitchCache();
  assert.equal((await call(e, `/api/site/listings/bonus?date=${today}`)).status, 404);
  assert.equal((await call(e, '/api/site/listings/bonus', { method: 'POST', body: { date: today, grid: [] } })).status, 404);
  const grid = await (await call(e, `/api/site/listings/grid?date=${today}`)).json();
  assert.equal(grid.special, null);
  assert.equal(grid.bonus, false);
});
