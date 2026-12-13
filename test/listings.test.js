import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLexicon, fillPattern, bestFills, rng } from '../src/lib/listings/fill.js';
import { patternsFor, patternProblem, slotsOf, numberSlots } from '../src/lib/listings/patterns.js';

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
