/**
 * Grid shapes for The Listings.
 *
 * A pattern is an array of strings, one per row: '.' is a white square, '#' a
 * black one. A usable pattern:
 * - is symmetric under a half turn (the crossword convention),
 * - has every white square in an across word AND a down word (no unchecked
 *   squares), every word at least 3 letters long,
 * - has all its white squares connected,
 * - stays within a black-square budget for its size.
 *
 * Patterns are enumerated rather than hand-drawn, so the library is complete
 * for 5x5 and can't contain a broken shape.
 */

// 5x5 only. Open shapes (0-2 black squares) almost never fill with three of
// our grid words, and 6x6 was dropped for the same reason (Dec 2026).
const BLACK_LIMITS = { 5: [4, 6] };

/** Words in a pattern: [{ dir: 'A'|'D', cells: [[r, c], ...] }], length 2+ only, in reading order. */
export function slotsOf(pattern) {
  const n = pattern.length;
  const slots = [];
  const white = (r, c) => r >= 0 && c >= 0 && r < n && c < pattern[r].length && pattern[r][c] === '.';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < pattern[r].length; c++) {
      if (!white(r, c)) continue;
      if (!white(r, c - 1) && white(r, c + 1)) {
        const cells = [];
        for (let x = c; white(r, x); x++) cells.push([r, x]);
        slots.push({ dir: 'A', cells });
      }
      if (!white(r - 1, c) && white(r + 1, c)) {
        const cells = [];
        for (let y = r; white(y, c); y++) cells.push([y, c]);
        slots.push({ dir: 'D', cells });
      }
    }
  }
  return slots;
}

/** Crossword numbering: { slots: [{ num, dir, cells }], numbers: Map 'r,c' -> num }. */
export function numberSlots(pattern) {
  const slots = slotsOf(pattern);
  const starts = [...new Set(slots.map((s) => s.cells[0].join(',')))].sort((a, b) => {
    const [ar, ac] = a.split(',').map(Number);
    const [br, bc] = b.split(',').map(Number);
    return ar - br || ac - bc;
  });
  const numbers = new Map(starts.map((key, i) => [key, i + 1]));
  return {
    slots: slots
      .map((s) => ({ ...s, num: numbers.get(s.cells[0].join(',')) }))
      .sort((a, b) => (a.dir === b.dir ? a.num - b.num : a.dir === 'A' ? -1 : 1)),
    numbers
  };
}

/** Why a pattern can't be used, or null if it's fine. */
export function patternProblem(pattern) {
  const n = pattern.length;
  if (!n || pattern.some((row) => row.length !== n || /[^.#]/.test(row))) return 'not a square of . and #';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (pattern[r][c] !== pattern[n - 1 - r][n - 1 - c]) return 'not symmetric';
    }
  }
  const slots = slotsOf(pattern);
  if (slots.some((s) => s.cells.length < 3)) return 'has a word shorter than 3 letters';
  const across = new Set();
  const down = new Set();
  for (const s of slots) for (const cell of s.cells) (s.dir === 'A' ? across : down).add(cell.join(','));
  const whites = [];
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (pattern[r][c] === '.') whites.push(`${r},${c}`);
  if (!whites.length) return 'no white squares';
  if (whites.some((key) => !across.has(key) || !down.has(key))) return 'has an unchecked square';
  // Connected?
  const seen = new Set([whites[0]]);
  const queue = [whites[0]];
  while (queue.length) {
    const [r, c] = queue.pop().split(',').map(Number);
    for (const [dr, dc] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const key = `${r + dr},${c + dc}`;
      if (!seen.has(key) && pattern[r + dr]?.[c + dc] === '.') seen.add(key), queue.push(key);
    }
  }
  if (seen.size !== whites.length) return 'white squares are not connected';
  return null;
}

const cache = new Map();

/** Every usable pattern of size n (5), most open first. */
export function patternsFor(n) {
  if (cache.has(n)) return cache.get(n);
  const limits = BLACK_LIMITS[n];
  if (!limits) throw new Error(`No pattern library for ${n}x${n}`);
  // Squares paired by the half-turn symmetry; the centre of an odd grid pairs with itself.
  const pairs = [];
  for (let i = 0; i < n * n; i++) {
    const j = n * n - 1 - i;
    if (i <= j) pairs.push(i === j ? [i] : [i, j]);
  }
  const found = [];
  for (let mask = 0; mask < 2 ** pairs.length; mask++) {
    const cells = new Array(n * n).fill('.');
    let blacks = 0;
    pairs.forEach((pair, k) => {
      if (mask & (2 ** k)) for (const i of pair) (cells[i] = '#'), blacks++;
    });
    if (blacks < limits[0] || blacks > limits[1]) continue;
    const pattern = Array.from({ length: n }, (_, r) => cells.slice(r * n, r * n + n).join(''));
    if (!patternProblem(pattern)) found.push({ pattern, blacks });
  }
  found.sort((a, b) => a.blacks - b.blacks || a.pattern.join('').localeCompare(b.pattern.join('')));
  const list = found.map((f) => f.pattern);
  cache.set(n, list);
  return list;
}
