/**
 * The fill engine for The Listings: puts words into a grid pattern so every
 * across and down word is a real entry.
 *
 * Words come from two lists in the private voice repo:
 * - grid words (references/grid-words.csv): our vocabulary, "ours"
 * - everyday words (listings/everyday-words.csv): the fill around them
 *
 * Search: most-constrained slot first, candidates found with per-position
 * letter bitsets, tried in a quality-weighted random order, with forward
 * checking (every crossing slot must still have a candidate). The rules a
 * finished grid has to meet are in RULES below.
 */
import { slotsOf } from './patterns.js';

export const RULES = {
  minOurs: 3, // whole grid words in every grid (halves of split terms don't count)
  easyCross: 4, // two grid words may cross only if both have at least this quality
  minEverydayQuality: 2, // everyday words below this are never used
  maxParts: 2, // halves of our split terms (RATS from MALLRATS) allowed in one grid
  nodeBudget: 30000, // search steps per attempt before giving up on it
  branching: 40, // candidates tried per slot before backing up
  seedFallback: 3 // everyday words tried in a seed slot when none of ours works there
};

const A = 'A'.charCodeAt(0);

/**
 * A word list ready for filling.
 * entries: [{ entry, quality, ours, from? }]; entries must be A-Z.
 */
export function buildLexicon(entries, { minEverydayQuality = RULES.minEverydayQuality, exclude = [] } = {}) {
  const skip = new Set(exclude.map((w) => String(w).toUpperCase()));
  const byLength = new Map();
  const info = new Map();
  for (const e of entries) {
    const word = String(e.entry || '').toUpperCase();
    if (!/^[A-Z]{3,15}$/.test(word) || skip.has(word) || info.has(word)) continue;
    const quality = Number(e.quality) || 1;
    if (!e.ours && quality < minEverydayQuality) continue;
    info.set(word, { quality, ours: Boolean(e.ours), from: e.from || '', note: e.note || '', partOf: e.partOf || '' });
    if (!byLength.has(word.length)) byLength.set(word.length, []);
    byLength.get(word.length).push(word);
  }
  const index = new Map();
  for (const [len, words] of byLength) {
    const wordsCount = words.length;
    const size = Math.ceil(wordsCount / 32);
    // bits[pos][letter] -> Uint32Array over the words of this length
    const bits = Array.from({ length: len }, () => Array.from({ length: 26 }, () => new Uint32Array(size)));
    words.forEach((w, i) => {
      for (let p = 0; p < len; p++) bits[p][w.charCodeAt(p) - A][i >> 5] |= 1 << (i & 31);
    });
    const all = new Uint32Array(size).fill(0xffffffff);
    if (wordsCount % 32) all[size - 1] = (1 << (wordsCount % 32)) - 1;
    const weights = words.map((w) => weightOf(info.get(w)));
    const ours = new Uint32Array(size);
    // Seeding uses whole terms only: halves (partOf) are a bonus, not part of the minimum.
    words.forEach((w, i) => {
      if (info.get(w).ours && !info.get(w).partOf) ours[i >> 5] |= 1 << (i & 31);
    });
    index.set(len, { words, bits, all, weights, ours });
  }
  return { index, info };
}

function weightOf({ quality, ours, partOf }) {
  // Whole terms are preferred; a half of one (MALL from MALLRATS) is welcome but not a substitute.
  if (partOf) return 3 + quality;
  return ours ? 6 + quality * 2 : quality * quality;
}

function popcount(x) {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/** A small seeded random number generator (mulberry32), so a seed reproduces a grid. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Fill one pattern.
 * options: { random, minOurs, easyCross, nodeBudget, locked: { slotIndex: WORD } }
 * Returns { rows, words: [{ dir, cells, word, quality, ours }] } or null.
 */
export function fillPattern(pattern, lexicon, options = {}) {
  const random = options.random || Math.random;
  const minOurs = options.minOurs ?? RULES.minOurs;
  const easyCross = options.easyCross ?? RULES.easyCross;
  const budget = options.nodeBudget ?? RULES.nodeBudget;
  const branching = options.branching ?? RULES.branching;
  const maxParts = options.maxParts ?? RULES.maxParts;
  const seedFallback = options.seedFallback ?? RULES.seedFallback;
  const n = pattern.length;
  const slots = slotsOf(pattern);
  for (const s of slots) if (!lexicon.index.has(s.cells.length)) return null;

  const grid = new Array(n * n).fill(0); // 0 = empty, else char code
  const cellSlots = new Map(); // cell -> [{ slot, pos }]
  slots.forEach((s, si) =>
    s.cells.forEach(([r, c], pos) => {
      const key = r * n + c;
      if (!cellSlots.has(key)) cellSlots.set(key, []);
      cellSlots.get(key).push({ slot: si, pos });
    })
  );
  const crossings = slots.map((s, si) => {
    const out = new Set();
    for (const [r, c] of s.cells) for (const x of cellSlots.get(r * n + c)) if (x.slot !== si) out.add(x.slot);
    return [...out];
  });
  const placed = new Array(slots.length).fill(null);
  const used = new Set();
  let nodes = 0;

  /** Candidate bitset for a slot given the letters already in the grid (excluding used words). */
  function candidates(si) {
    const s = slots[si];
    const { bits, all } = lexicon.index.get(s.cells.length);
    let set = null;
    s.cells.forEach(([r, c], pos) => {
      const ch = grid[r * n + c];
      if (!ch) return;
      const b = bits[pos][ch - A];
      if (!set) set = Uint32Array.from(b);
      else for (let i = 0; i < set.length; i++) set[i] &= b[i];
    });
    return set || Uint32Array.from(all);
  }
  function count(set) {
    let total = 0;
    for (let i = 0; i < set.length; i++) if (set[i]) total += popcount(set[i]);
    return total;
  }
  // One weighted random ranking per attempt (Efraimidis-Spirakis keys): lower rank = try sooner.
  const ranks = new Map();
  for (const [len, { weights }] of lexicon.index) {
    const keys = weights.map((w, i) => [Math.pow(random(), 1 / w), i]).sort((a, b) => b[0] - a[0]);
    const rank = new Uint32Array(weights.length);
    keys.forEach(([, i], r) => (rank[i] = r));
    ranks.set(len, rank);
  }
  /** Unused candidates for a slot, best-ranked first, at most `limit`. */
  function list(si, set, limit = Infinity) {
    const len = slots[si].cells.length;
    const { words } = lexicon.index.get(len);
    const rank = ranks.get(len);
    const found = [];
    for (let i = 0; i < set.length; i++) {
      let w = set[i];
      while (w) {
        const bit = w & -w;
        const k = (i << 5) + (31 - Math.clz32(bit));
        if (!used.has(words[k])) found.push(rank[k] * 65536 + (k & 0xffff), k);
        w ^= bit;
      }
    }
    // Sort the indexes by rank (pairs packed as [sortKey, index]).
    const pairs = [];
    for (let j = 0; j < found.length; j += 2) pairs.push([found[j], found[j + 1]]);
    pairs.sort((a, b) => a[0] - b[0]);
    return pairs.slice(0, limit).map(([, k]) => words[k]);
  }
  function crossingOk(si, word) {
    const me = lexicon.info.get(word);
    if (!me.ours) return true;
    if (me.partOf && placed.filter((w) => w && lexicon.info.get(w).partOf).length >= maxParts) return false;
    for (const other of crossings[si]) {
      const w = placed[other];
      if (!w) continue;
      const them = lexicon.info.get(w);
      if (them.ours && Math.min(me.quality, them.quality) < easyCross) return false;
    }
    return true;
  }
  function place(si, word) {
    const before = slots[si].cells.map(([r, c]) => grid[r * n + c]);
    slots[si].cells.forEach(([r, c], pos) => (grid[r * n + c] = word.charCodeAt(pos)));
    placed[si] = word;
    used.add(word);
    return before;
  }
  function unplace(si, before) {
    slots[si].cells.forEach(([r, c], pos) => (grid[r * n + c] = before[pos]));
    used.delete(placed[si]);
    placed[si] = null;
  }
  // Whole grid words count toward minOurs; halves of split terms don't.
  const oursCount = () => placed.filter((w) => w && lexicon.info.get(w).ours && !lexicon.info.get(w).partOf).length;

  // Locked words go in first.
  for (const [k, word] of Object.entries(options.locked || {})) {
    const si = Number(k);
    const w = String(word).toUpperCase();
    if (!slots[si] || w.length !== slots[si].cells.length || !lexicon.info.has(w)) return null;
    place(si, w);
  }

  /** Candidates restricted to our grid words. */
  function oursOnly(si, set) {
    const mask = lexicon.index.get(slots[si].cells.length).ours;
    const out = Uint32Array.from(set);
    for (let i = 0; i < out.length; i++) out[i] &= mask[i];
    return out;
  }

  function solve() {
    if (++nodes > budget) return false;
    // Seeding: until the grid has minOurs grid words, the next word placed is
    // one of ours, in the open slot with the fewest of ours to choose from.
    const seeding = oursCount() < minOurs;
    let best = -1;
    let bestSet = null;
    let bestAll = null;
    let bestCount = Infinity;
    for (let si = 0; si < slots.length; si++) {
      if (placed[si]) continue;
      const all = candidates(si);
      let set = all;
      if (count(set) === 0) return false;
      if (seeding) {
        set = oursOnly(si, set);
        const c = count(set);
        if (c === 0) continue;
        if (c < bestCount || (c === bestCount && slots[si].cells.length > slots[best].cells.length)) {
          (best = si), (bestSet = set), (bestAll = all), (bestCount = c);
        }
        continue;
      }
      const c = count(set);
      // Prefer the tightest slot; break ties toward longer words (they constrain the most).
      if (c < bestCount || (c === bestCount && slots[si].cells.length > slots[best].cells.length)) {
        (best = si), (bestSet = set), (bestCount = c);
      }
    }
    if (best < 0) {
      // Seeding with no slot left that can take one of ours: dead end.
      if (seeding) return false;
      // Every slot is filled (crossing letters are words by construction).
      return true;
    }
    // While seeding, try our words in this slot first, then a few everyday
    // words, so the seed can land in another slot instead. (More fallback makes
    // the search complete but slow: a failed attempt then runs to the budget.)
    let tries = list(best, bestSet, branching);
    if (seeding) {
      const ours = new Set(tries);
      tries = tries.concat(list(best, bestAll, branching).filter((w) => !ours.has(w)).slice(0, seedFallback));
    }
    for (const word of tries) {
      if (!crossingOk(best, word)) continue;
      const before = place(best, word);
      // Forward check: every open crossing still has a candidate that isn't used.
      let ok = true;
      for (const other of crossings[best]) {
        if (placed[other]) continue;
        // A quick count; a used word can only be the one just placed, so allow for it.
        const c = count(candidates(other));
        if (c === 0 || (c === 1 && list(other, candidates(other), 1).length === 0)) {
          ok = false;
          break;
        }
      }
      if (ok && solve()) return true;
      unplace(best, before);
      if (nodes > budget) return false;
    }
    return false;
  }

  if (!solve()) return null;
  const rows = Array.from({ length: n }, (_, r) =>
    Array.from({ length: n }, (_, c) => (grid[r * n + c] ? String.fromCharCode(grid[r * n + c]) : '#')).join('')
  );
  return {
    rows,
    words: slots.map((s, si) => ({ dir: s.dir, cells: s.cells, word: placed[si], ...lexicon.info.get(placed[si]) }))
  };
}

/** How good a finished grid is: higher is better. */
export function scoreFill(fill) {
  const words = fill.words;
  const ours = words.filter((w) => w.ours);
  const everyday = words.filter((w) => !w.ours);
  const avgEveryday = everyday.length ? everyday.reduce((t, w) => t + w.quality, 0) / everyday.length : 5;
  const weakest = everyday.length ? Math.min(...everyday.map((w) => w.quality)) : 5;
  const sources = new Set(ours.map((w) => w.from.split(' / ')[0]));
  return ours.length * 3 + sources.size + avgEveryday * 2 + weakest * 2 + ours.reduce((t, w) => t + w.quality, 0) / 2;
}

/**
 * The best of several fills for a grid size.
 * options: { patterns, seed, attempts, keep, ...fillPattern options }
 * Returns [{ pattern, rows, words, score }], best first.
 */
export function bestFills(lexicon, options = {}) {
  const random = options.random || rng(options.seed ?? Date.now());
  const patterns = options.patterns;
  const attempts = options.attempts ?? 40;
  const found = [];
  const seen = new Set();
  for (let a = 0; a < attempts; a++) {
    const pattern = patterns[Math.floor(random() * patterns.length)];
    const fill = fillPattern(pattern, lexicon, { ...options, random });
    if (!fill) continue;
    const key = fill.rows.join('/');
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ pattern, ...fill, score: scoreFill(fill) });
  }
  found.sort((x, y) => y.score - x.score);
  return found.slice(0, options.keep ?? 5);
}
