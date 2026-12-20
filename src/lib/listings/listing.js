/**
 * The Listings: storing, checking and serving a day's grid.
 *
 * The answers never leave the server until a grid is finished or given up:
 * the browser gets the shape and the clues, and asks here to check a word,
 * reveal a square or a word, or finish.
 *
 * Grids arrive from scripts/listings.js (fill engine + Claude clues) through
 * POST /api/site/admin/listings and are checked by normalizeListing(), which
 * refuses anything structurally wrong. Softer problems with the clues come
 * from lintClues() and are kept as notes for review.
 */
import { numberSlots, patternProblem } from './patterns.js';
import { getState, setState } from '../db.js';
import { parseQuery, searchPosts } from '../search.js';
import { usedTags } from '../tags.js';
import { SPECIALS, specialById, specialOn, publicSpecial } from './specials.js';

export { SPECIALS, specialById, specialOn, publicSpecial, nextAirDate } from './specials.js';

export const LIMITS = {
  title: 80,
  voice: 120, // characters
  voiceWords: 12,
  straight: 80,
  blurb: 200,
  theme: 80
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86400000;

export const isDate = (s) => DATE.test(String(s || '')) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));

function clean(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const rowsOf = (value) => (Array.isArray(value) ? value.map(String) : String(value || '').split('/'));

/**
 * { listing } ready to store, or { error }. Input:
 * { title, pattern: rows, solution: rows, clues: [{ num, dir, answer, voice, straight, difficulty }],
 *   blurbs?: { ANSWER: { blurb, from } }, theme? }
 */
export function normalizeListing(input) {
  if (!input || typeof input !== 'object') return { error: 'Send a grid as a JSON object.' };
  const title = clean(input.title);
  if (!title || title.length > LIMITS.title) return { error: `title is required, ${LIMITS.title} characters or fewer.` };
  const main = normalizeGrid(input, 5);
  if (main.error) return main;
  const { size, pattern, solution, clues } = main;
  const blurbs = {};
  for (const [word, b] of Object.entries(input.blurbs && typeof input.blurbs === 'object' ? input.blurbs : {})) {
    const answer = String(word).toUpperCase();
    if (!clues.some((c) => c.answer === answer)) continue;
    const blurb = clean(b?.blurb ?? b);
    const partOf = String(b?.partOf || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 15);
    if (blurb) blurbs[answer] = { blurb: blurb.slice(0, LIMITS.blurb), from: clean(b?.from).slice(0, 200), ...(partOf ? { partOf } : {}) };
  }
  const theme = clean(input.theme).slice(0, LIMITS.theme) || null;
  // A special's bonus: a 3x3 with clues of its own, no title or blurbs.
  let bonus = null;
  if (input.bonus) {
    const b = normalizeGrid(input.bonus, 3);
    if (b.error) return { error: `Bonus grid: ${b.error}` };
    bonus = { pattern: b.pattern.join('/'), solution: b.solution.join('/'), clues: b.clues };
  }
  return {
    listing: { title, size, pattern: pattern.join('/'), solution: solution.join('/'), clues, blurbs, theme, bonus }
  };
}

/** The shape, letters and clues of one grid of the given size. */
function normalizeGrid(input, wanted) {
  const pattern = rowsOf(input.pattern);
  const size = pattern.length;
  if (size !== wanted) return { error: `Only ${wanted}x${wanted} grids here.` };
  const problem = patternProblem(pattern);
  if (problem) return { error: `pattern ${problem}.` };
  const solution = rowsOf(input.solution).map((r) => r.toUpperCase());
  if (solution.length !== size || solution.some((r, i) => r.length !== size || [...r].some((ch, j) => (ch === '#') !== (pattern[i][j] === '#') || (ch !== '#' && !/[A-Z]/.test(ch))))) {
    return { error: 'solution must match the pattern: letters A-Z in white squares, # in black ones.' };
  }
  const { slots } = numberSlots(pattern);
  const given = Array.isArray(input.clues) ? input.clues : [];
  const clues = [];
  for (const s of slots) {
    const answer = s.cells.map(([r, c]) => solution[r][c]).join('');
    const c = given.find((g) => Number(g?.num) === s.num && String(g?.dir).toUpperCase() === s.dir);
    const label = `${s.num} ${s.dir === 'A' ? 'Across' : 'Down'}`;
    if (!c) return { error: `${label} has no clue.` };
    if (c.answer && String(c.answer).toUpperCase() !== answer) return { error: `${label}: the clue is for ${c.answer}, but the grid says ${answer}.` };
    const voice = clean(c.voice);
    const straight = clean(c.straight);
    if (!voice || voice.length > LIMITS.voice) return { error: `${label} needs a voice clue of ${LIMITS.voice} characters or fewer.` };
    if (!straight || straight.length > LIMITS.straight) return { error: `${label} needs a straight clue of ${LIMITS.straight} characters or fewer.` };
    const difficulty = Math.min(5, Math.max(1, Math.round(Number(c.difficulty) || 3)));
    clues.push({ num: s.num, dir: s.dir, answer, voice, straight, difficulty });
  }
  if (given.length !== slots.length) return { error: `The grid has ${slots.length} words but ${given.length} clues were sent.` };
  return { size, pattern, solution, clues };
}

const EMOJI = /\p{Extended_Pictographic}/u;

/**
 * Soft problems with a grid's clues, for review (not refusals):
 * an answer word in its own clue, a voice clue over 12 words, emoji,
 * more than one exclamation point, or a worn-out motif.
 * wornOut: [{ label, pattern, flags }] from the voice's worn-out.json.
 */
export function lintClues(listing, wornOut = []) {
  const notes = [];
  // Patterns as text (worn-out.json) or already compiled (the loaded prompts).
  const worn = wornOut.map((w) => ({ label: w.label, re: w.pattern instanceof RegExp ? w.pattern : new RegExp(w.pattern, w.flags || 'i') }));
  const answers = listing.clues.map((c) => c.answer);
  for (const c of listing.clues) {
    const label = `${c.num} ${c.dir === 'A' ? 'Across' : 'Down'} (${c.answer})`;
    for (const text of [c.voice, c.straight]) {
      const letters = text.toUpperCase().replace(/[^A-Z]/g, '');
      const words = text.toUpperCase().split(/[^A-Z]+/).filter(Boolean);
      if (words.includes(c.answer) || (c.answer.length >= 5 && letters.includes(c.answer))) {
        notes.push(`${label}: the clue gives away its own answer.`);
        break;
      }
      // Another answer in the same grid, in this clue, is a giveaway too.
      const other = answers.find((a) => a !== c.answer && a.length >= 4 && words.includes(a));
      if (other) notes.push(`${label}: the clue contains ${other}, another answer in this grid.`);
    }
    if (c.voice.split(/\s+/).length > LIMITS.voiceWords) notes.push(`${label}: the voice clue is over ${LIMITS.voiceWords} words.`);
    if (EMOJI.test(c.voice) || EMOJI.test(c.straight)) notes.push(`${label}: no emoji in clues.`);
    if ((c.voice.match(/!/g) || []).length > 1) notes.push(`${label}: more than one exclamation point.`);
    for (const w of worn) if (w.re.test(c.voice)) notes.push(`${label}: leans on a worn-out motif (${w.label}).`);
  }
  return notes;
}

/* ---- What the player sees (no answers) ---- */

export function publicView(row) {
  const clues = JSON.parse(row.clues);
  return {
    date: row.air_date,
    title: row.title,
    size: row.size,
    pattern: row.pattern.split('/'),
    theme: row.theme || null,
    special: publicSpecial(row.theme),
    bonus: !!row.bonus,
    clues: clues.map(({ num, dir, answer, voice }) => ({ num, dir, length: answer.length, clue: voice }))
  };
}

/* ---- A special's bonus grid (the stocking stuffer) ----
   Played after the main grid. Small enough that it has no hint ladder: the
   player checks the whole thing, and can ask for the answers. */

export function bonusView(row) {
  if (!row.bonus) return null;
  const b = JSON.parse(row.bonus);
  return {
    pattern: b.pattern.split('/'),
    clues: b.clues.map(({ num, dir, answer, voice }) => ({ num, dir, length: answer.length, clue: voice }))
  };
}

/** Check a bonus grid: the wrong squares as [row, col], and the answers once it's solved or given up. */
export function checkBonus(row, grid, { giveUp = false } = {}) {
  if (!row.bonus) return null;
  const solution = JSON.parse(row.bonus).solution.split('/');
  const rows = Array.isArray(grid) ? grid.map((r) => String(r).toUpperCase()) : [];
  const wrong = [];
  solution.forEach((line, r) => {
    for (let c = 0; c < line.length; c++) if (line[c] !== '#' && (rows[r]?.[c] || '') !== line[c]) wrong.push([r, c]);
  });
  const solved = wrong.length === 0;
  return solved || giveUp ? { solved, wrong: giveUp ? [] : wrong, solution } : { solved, wrong };
}

function clueFor(row, num, dir) {
  return JSON.parse(row.clues).find((c) => c.num === Number(num) && c.dir === String(dir).toUpperCase()) || null;
}

export function straightClue(row, num, dir) {
  const c = clueFor(row, num, dir);
  return c ? c.straight : null;
}

/** Which letters of a word are wrong: { wrong: [indexes] } (blanks are not wrong). */
export function checkWord(row, num, dir, letters) {
  const c = clueFor(row, num, dir);
  if (!c) return null;
  const guess = String(letters || '').toUpperCase();
  const wrong = [];
  for (let i = 0; i < c.answer.length; i++) {
    const ch = guess[i] || ' ';
    if (/[A-Z]/.test(ch) && ch !== c.answer[i]) wrong.push(i);
  }
  return { wrong };
}

/** One letter of a word (index given) or the whole word. */
export function reveal(row, num, dir, index = null) {
  const c = clueFor(row, num, dir);
  if (!c) return null;
  if (index === null || index === undefined || index === '') return { letters: c.answer };
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= c.answer.length) return null;
  return { index: i, letter: c.answer[i] };
}

/**
 * The end card: the solution, the grid words' blurbs and, where the site has
 * any, a link to memes about each (see refreshMemeLinks; no link means none found).
 */
export function endCard(row) {
  const blurbs = JSON.parse(row.blurbs || '{}');
  return {
    solution: row.solution.split('/'),
    gridWords: Object.entries(blurbs).map(([answer, b]) => ({
      answer,
      blurb: b.blurb,
      from: b.from || '',
      partOf: b.partOf || null,
      link: b.link || null
    }))
  };
}

/* ---- Links to memes about each grid word ----
   Searching reads every published meme, so a grid's links are worked out on
   its first finish, kept with the grid, and looked up again after a week (new
   memes arrive all the time). Each link must lead somewhere with results: a
   topic page whose name is the grid word or its shelf item, else a search for
   the shelf item's key words, else a search for the answer itself as a whole
   word. None of those: no link. */

export const LINK_REFRESH_MS = 7 * 86400000;
const STOP_WORDS = new Set(
  'a an the of to in on at for and or with your you our we it its is was by from as that this all day vs who what when how into out up'.split(' ')
);
const letters = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Whether a meme mentions the answer as a whole word (so SKA doesn't match "skateboard"). */
function mentions(post, answer) {
  const text = [post.title, post.description, post.alt_text, ...(post.tags || []).map((t) => String(t).replace(/-/g, ' '))].join(' ');
  return new RegExp(`(^|[^a-z0-9])${answer.toLowerCase()}($|[^a-z0-9])`, 'i').test(text);
}

/** Where to find memes about one grid word, or '' if the site has none. */
export async function memeLinkFor(db, answer, from, tags, partOf = '') {
  const source = String(from || '').split(' / ')[0];
  // A half of a term (RATS from MALLRATS) links to memes about the whole term.
  if (partOf) answer = partOf;
  const tag = tags.find((t) => letters(t.label) === answer || letters(t.tag) === answer || (source && letters(t.label) === letters(source)));
  if (tag) return `/tag/${tag.tag}`;
  const key = parseQuery(source).words.filter((w) => !STOP_WORDS.has(w) && !/^\d+$/.test(w));
  if (key.length && (await searchPosts(db, key, { limit: 1 })).length) return `/search?q=${encodeURIComponent(key.join(' '))}`;
  const found = await searchPosts(db, [answer.toLowerCase()], { limit: 20 });
  if (found.some((post) => mentions(post, answer))) return `/search?q=${encodeURIComponent(answer.toLowerCase())}`;
  return '';
}

/** The grid with its meme links looked up if they're missing or over a week old (and saved). */
export async function refreshMemeLinks(db, row, now = Date.now()) {
  const blurbs = JSON.parse(row.blurbs || '{}');
  const stale = Object.values(blurbs).some((b) => b.link === undefined || !b.linkAt || now - Date.parse(b.linkAt) > LINK_REFRESH_MS);
  if (!stale) return row;
  const tags = await usedTags(db, { limit: 5000 });
  for (const [answer, b] of Object.entries(blurbs)) {
    b.link = await memeLinkFor(db, answer, b.from, tags, b.partOf);
    b.linkAt = new Date(now).toISOString();
  }
  const json = JSON.stringify(blurbs);
  await db.prepare(`UPDATE xm_listing SET blurbs = ? WHERE id = ?`).bind(json, row.id).run();
  return { ...row, blurbs: json };
}

/**
 * Check a finished grid. grid: rows (letters, with # or anything in black
 * squares). Returns { solved, wrong } where wrong counts white squares that
 * are blank or wrong.
 */
export function checkGrid(row, grid) {
  const solution = row.solution.split('/');
  const rows = Array.isArray(grid) ? grid.map((r) => String(r).toUpperCase()) : [];
  let wrong = 0;
  solution.forEach((line, r) => {
    for (let c = 0; c < line.length; c++) if (line[c] !== '#' && (rows[r]?.[c] || '') !== line[c]) wrong++;
  });
  return { solved: wrong === 0, wrong };
}

/* ---- Which day ----
   Everyone plays the same grid on the same day, and the day changes at
   midnight in New York (Eastern time, EST or EDT as the season has it). */

export const GAME_TZ = 'America/New_York';

/** A date as YYYY-MM-DD in UTC. For date arithmetic on YYYY-MM-DD strings. */
export const utcDate = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

const gameDay = new Intl.DateTimeFormat('en-CA', { timeZone: GAME_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });

/** Today's game date (Eastern), YYYY-MM-DD. */
export const gameDate = (now = Date.now()) => gameDay.format(new Date(now));

/** The date `n` days after a YYYY-MM-DD date. */
export const addDays = (date, n) => utcDate(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS);

/** Slack for a player's clock around midnight Eastern. */
const CLOCK_SLACK_MS = 10 * 60 * 1000;

/**
 * A date anyone may play: today's game date. A browser whose clock is a few
 * minutes off near midnight gets either side of the changeover, but never
 * further ahead, so nobody can peek at future grids.
 */
export function allowedDate(date, now = Date.now()) {
  if (!isDate(date)) return false;
  return date === gameDate(now) || date === gameDate(now - CLOCK_SLACK_MS) || date === gameDate(now + CLOCK_SLACK_MS);
}

/* ---- Storage ---- */

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
// A special's grid is kept for its own day: never a spare for an ordinary one.
const NOT_SPECIAL = `(theme IS NULL OR theme NOT IN (${Object.keys(SPECIALS).map((id) => `'${id}'`).join(', ')}))`;

/** The approved grid airing on a date, or null. */
export async function getByDate(db, date) {
  return db.prepare(`SELECT * FROM xm_listing WHERE air_date = ? AND status = 'approved'`).bind(date).first();
}

export async function getById(db, id) {
  return db.prepare(`SELECT * FROM xm_listing WHERE id = ?`).bind(Number(id)).first();
}

/** Store a checked grid as proposed. Returns its id. */
export async function saveProposed(db, listing, notes = []) {
  const res = await db
    .prepare(
      `INSERT INTO xm_listing (title, size, pattern, solution, clues, blurbs, theme, notes, bonus)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      listing.title,
      listing.size,
      listing.pattern,
      listing.solution,
      JSON.stringify(listing.clues),
      JSON.stringify(listing.blurbs),
      listing.theme,
      notes.length ? notes.join('\n') : null,
      listing.bonus ? JSON.stringify(listing.bonus) : null
    )
    .run();
  return res.meta.last_row_id;
}

/** Grids for review: proposed first, then scheduled (from `since` on) and spare. */
export async function listForReview(db, { limit = 100, since = '0000-00-00' } = {}) {
  const { results } = await db
    .prepare(
      `SELECT * FROM xm_listing WHERE status != 'retired' AND (air_date IS NULL OR air_date >= ?)
        ORDER BY CASE status WHEN 'proposed' THEN 0 ELSE 1 END, air_date IS NULL, air_date, id LIMIT ?`
    )
    .bind(since, limit)
    .all();
  return results.map((r) => ({ ...r, clues: JSON.parse(r.clues), blurbs: JSON.parse(r.blurbs || '{}'), bonus: r.bonus ? JSON.parse(r.bonus) : null, special: publicSpecial(r.theme) }));
}

/** Every grid word in any grid not retired, so new batches don't repeat them. */
export async function usedGridWords(db) {
  const { results } = await db.prepare(`SELECT blurbs FROM xm_listing WHERE status != 'retired'`).all();
  return [...new Set(results.flatMap((r) => Object.keys(JSON.parse(r.blurbs || '{}'))))].sort();
}

/**
 * Review decisions: { status?, air_date? (YYYY-MM-DD or null), title?, clues?: [{ num, dir, voice?, straight? }] }.
 * A grid can only air once approved, and only one grid per date.
 */
/** Apply clue edits in place; returns a problem or null. */
function editClues(clues, edits, label = '') {
  for (const edit of edits) {
    const c = clues.find((x) => x.num === Number(edit.num) && x.dir === String(edit.dir).toUpperCase());
    if (!c) return `No ${label.toLowerCase()}clue ${edit.num} ${edit.dir}.`;
    if (edit.voice !== undefined) {
      const v = clean(edit.voice);
      if (!v || v.length > LIMITS.voice) return `${label}Voice clues are 1-${LIMITS.voice} characters.`;
      c.voice = v;
    }
    if (edit.straight !== undefined) {
      const s = clean(edit.straight);
      if (!s || s.length > LIMITS.straight) return `${label}Straight clues are 1-${LIMITS.straight} characters.`;
      c.straight = s;
    }
  }
  return null;
}

export async function updateListing(db, id, change) {
  const row = await getById(db, id);
  if (!row) return { status: 404, error: 'No such grid.' };
  const sets = [];
  const args = [];
  if (change.status !== undefined) {
    if (!['proposed', 'approved', 'retired'].includes(change.status)) return { status: 400, error: 'status must be proposed, approved or retired.' };
    sets.push('status = ?');
    args.push(change.status);
  }
  if (change.air_date !== undefined) {
    if (change.air_date !== null && !isDate(change.air_date)) return { status: 400, error: 'air_date must be YYYY-MM-DD or null.' };
    const status = change.status ?? row.status;
    if (change.air_date && status !== 'approved') return { status: 400, error: 'Approve a grid before giving it a date.' };
    const special = specialById(row.theme);
    if (change.air_date && special && specialOn(change.air_date)?.id !== special.id) {
      return { status: 400, error: `This is a ${special.dayName} grid: it can only air on ${special.dayName}.` };
    }
    if (change.air_date) {
      const taken = await db.prepare(`SELECT id FROM xm_listing WHERE air_date = ? AND id != ?`).bind(change.air_date, row.id).first();
      if (taken) return { status: 409, error: `${change.air_date} already has a grid (#${taken.id}).` };
    }
    sets.push('air_date = ?');
    args.push(change.air_date);
  }
  if (change.title !== undefined) {
    const title = clean(change.title);
    if (!title || title.length > LIMITS.title) return { status: 400, error: `title must be 1-${LIMITS.title} characters.` };
    sets.push('title = ?');
    args.push(title);
  }
  if (Array.isArray(change.clues)) {
    const clues = JSON.parse(row.clues);
    const problem = editClues(clues, change.clues);
    if (problem) return { status: 400, error: problem };
    sets.push('clues = ?');
    args.push(JSON.stringify(clues));
  }
  if (Array.isArray(change.bonusClues)) {
    if (!row.bonus) return { status: 400, error: 'This grid has no bonus.' };
    const bonus = JSON.parse(row.bonus);
    const problem = editClues(bonus.clues, change.bonusClues, 'Bonus ');
    if (problem) return { status: 400, error: problem };
    sets.push('bonus = ?');
    args.push(JSON.stringify(bonus));
  }
  // Retiring or un-approving takes a grid off the schedule.
  if ((change.status === 'retired' || change.status === 'proposed') && change.air_date === undefined) sets.push('air_date = NULL');
  if (!sets.length) return { status: 400, error: 'Nothing to change.' };
  sets.push(`updated_at = ${NOW}`);
  await db.prepare(`UPDATE xm_listing SET ${sets.join(', ')} WHERE id = ?`).bind(...args, row.id).run();
  return { listing: await getById(db, row.id) };
}

/**
 * Daily upkeep: any of the next `days` game dates (from today, Eastern) with
 * no grid gets the oldest approved spare. Returns the dates filled.
 */
export async function fillFromSpares(db, { now = Date.now(), days = 2 } = {}) {
  const filled = [];
  for (let d = 0; d < days; d++) {
    const date = addDays(gameDate(now), d);
    const has = await db.prepare(`SELECT id FROM xm_listing WHERE air_date = ?`).bind(date).first();
    if (has) continue;
    const spare = await db
      .prepare(`SELECT id FROM xm_listing WHERE status = 'approved' AND air_date IS NULL AND ${NOT_SPECIAL} ORDER BY id LIMIT 1`)
      .first();
    if (!spare) break;
    await db.prepare(`UPDATE xm_listing SET air_date = ?, updated_at = ${NOW} WHERE id = ?`).bind(date, spare.id).run();
    filled.push({ date, id: spare.id });
  }
  return filled;
}

/** Record a member's finished grid (first finish counts). */
export async function recordPlay(db, personId, listingId, stats, solved) {
  const n = (v) => Math.max(0, Math.min(1e6, Math.round(Number(v) || 0)));
  await db
    .prepare(
      `INSERT OR IGNORE INTO xm_listing_play (person_id, listing_id, solved, seconds, straight_used, checks, rewinds, ejects)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(personId, listingId, solved ? 1 : 0, n(stats?.seconds), n(stats?.straight), n(stats?.checks), n(stats?.rewinds), n(stats?.ejects))
    .run();
}

/**
 * A member's streak and totals, from their finished grids: { played, solved,
 * streak, best, week: [{ date, result: 'solved'|'gave_up'|null }] } for the
 * seven days ending `today` (the player's own date).
 */
export async function memberStats(db, personId, today = gameDate()) {
  const { results } = await db
    .prepare(
      `SELECT l.air_date, p.solved FROM xm_listing_play p JOIN xm_listing l ON l.id = p.listing_id
        WHERE p.person_id = ? AND l.air_date IS NOT NULL ORDER BY l.air_date DESC LIMIT 1000`
    )
    .bind(personId)
    .all();
  const byDate = new Map(results.map((r) => [r.air_date, r.solved ? 'solved' : 'gave_up']));
  const solvedDates = [...byDate].filter(([, v]) => v === 'solved').map(([d]) => d).sort();
  const todayMs = Date.parse(`${today}T00:00:00Z`);
  // Current streak: consecutive solved days ending today, or yesterday if today isn't done yet.
  let streak = 0;
  let t = byDate.get(today) === 'solved' ? todayMs : todayMs - DAY_MS;
  while (byDate.get(utcDate(t)) === 'solved') streak++, (t -= DAY_MS);
  // Best streak over everything played.
  let best = 0;
  let run = 0;
  let prev = null;
  for (const d of solvedDates) {
    const ms = Date.parse(`${d}T00:00:00Z`);
    run = prev !== null && ms - prev === DAY_MS ? run + 1 : 1;
    best = Math.max(best, run);
    prev = ms;
  }
  const week = Array.from({ length: 7 }, (_, i) => {
    const date = utcDate(todayMs - (6 - i) * DAY_MS);
    return { date, result: byDate.get(date) || null };
  });
  return { played: byDate.size, solved: solvedDates.length, streak, best: Math.max(best, streak), week };
}

/* ---- The on/off switch ----
   Off by default, so the game stays hidden until an admin turns it on at
   /admin/listings. Read once a minute per Worker instance, so pages don't
   pay a database read each. */

export const ENABLED_KEY = 'listings_enabled';
const SWITCH_MS = 60 * 1000;
let switchCache = null;

export async function isEnabled(db, now = Date.now()) {
  if (switchCache && now - switchCache.at < SWITCH_MS) return switchCache.on;
  const on = (await getState(db, ENABLED_KEY)) === '1';
  switchCache = { on, at: now };
  return on;
}

export async function setEnabled(db, on) {
  await setState(db, ENABLED_KEY, on ? '1' : '0');
  switchCache = { on: !!on, at: Date.now() };
}

/** Forget the cached switch (tests, or a fresh read after a change elsewhere). */
export function resetSwitchCache() {
  switchCache = null;
}

/** The next `days` dates from `today`, each with its grid (id, title, status) or null. */
export async function schedule(db, today = gameDate(), days = 14) {
  const end = utcDate(Date.parse(`${today}T00:00:00Z`) + (days - 1) * DAY_MS);
  const { results } = await db
    .prepare(`SELECT id, air_date, title, status FROM xm_listing WHERE air_date BETWEEN ? AND ? ORDER BY air_date`)
    .bind(today, end)
    .all();
  const spares = await db.prepare(`SELECT COUNT(*) AS n FROM xm_listing WHERE status = 'approved' AND air_date IS NULL AND ${NOT_SPECIAL}`).first();
  return {
    days: Array.from({ length: days }, (_, i) => {
      const date = utcDate(Date.parse(`${today}T00:00:00Z`) + i * DAY_MS);
      const row = results.find((r) => r.air_date === date);
      return { date, listing: row ? { id: row.id, title: row.title, status: row.status } : null };
    }),
    spares: spares?.n || 0
  };
}

/* ---- Drafting from the review page ----
   The review page fills grids in the admin's browser (public/assets/listings/fill.js)
   from the word lists in R2, then sends each grid here for clues. */

/** Where `npm run voice:publish` puts the word lists in the MEDIA bucket. */
export const WORD_LIST_KEYS = { grid: 'listings/grid-words.csv', everyday: 'listings/everyday-words.csv' };

/**
 * A filled grid sent from the review page, checked: { fill } or { error }.
 * Input: { pattern: rows, rows: rows, words: [{ word, ours, from, quality }] }.
 */
export function checkDraftFill(input, size = 5) {
  const pattern = rowsOf(input?.pattern);
  const rows = rowsOf(input?.rows).map((r) => r.toUpperCase());
  if (pattern.length !== size) return { error: `Only ${size}x${size} grids here.` };
  const problem = patternProblem(pattern);
  if (problem) return { error: `pattern ${problem}.` };
  if (rows.length !== size || rows.some((r, i) => r.length !== size || [...r].some((ch, j) => (ch === '#') !== (pattern[i][j] === '#') || (ch !== '#' && !/[A-Z]/.test(ch))))) {
    return { error: 'rows must match the pattern: letters A-Z in white squares, # in black ones.' };
  }
  const words = (Array.isArray(input.words) ? input.words : []).map((w) => ({
    word: String(w?.word || '').toUpperCase(),
    ours: w?.ours === true,
    from: clean(w?.from).slice(0, 200),
    note: clean(w?.note).slice(0, 200),
    partOf: String(w?.partOf || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 15),
    quality: Number(w?.quality) || 1
  }));
  const fill = { pattern, rows, words };
  // A special: its id, and the 3x3 bonus filled with it.
  if (size === 5 && input.special != null) {
    const special = specialById(input.special);
    if (!special) return { error: `No special called ${input.special}.` };
    const bonus = checkDraftFill(input.bonus, 3);
    if (bonus.error) return { error: `Bonus grid: ${bonus.error}` };
    fill.special = special.id;
    fill.bonus = bonus.fill;
  }
  return { fill };
}
