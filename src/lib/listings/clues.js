/**
 * Clue drafting for The Listings: one Claude call per filled grid writes a
 * title, a voice clue and a straight clue for every word, and a one-line
 * blurb for each of our grid words.
 *
 * The voice comes from the site voice (SKILL.md's marked section, the same
 * text the captions use). The rules below are the game's own, from the
 * design doc: allude, don't define.
 */
import { numberSlots } from './patterns.js';
import { specialById } from './specials.js';

export const CLUE_RULES = `You are writing clues for The Listings, a daily 5x5 crossword for Xennials on xennialmemes.com.

Every word gets two clues:
- A voice clue, in our voice: dry, specific, "we" not "they". It ALLUDES; it does not define. Come at the answer sideways: what it did, who had one, what it sounded like, what replaced it, where it lived. A solver should have to think of the thing, not read its name back out of the clue.
- A straight clue: a plain, ordinary crossword clue anyone could solve, as a safety net.

Rules for voice clues:
- 12 words or fewer.
- Never use the answer, any word in it, or the name it comes from. "What a Beanie Baby was full of" gives BEANS away; "Spilled at a sleepover?" makes you work for it.
- Ordinary words get clued from our side too: BANG is "Technical support, as practiced on the Zenith"; YEAR is "Unit we feared the computers would misread".
- Vague is fine, as long as it is true and only the answer fits once a few crossing letters are in.
- Wordplay or misdirection ends in "?". Aim for one such clue per grid.
- Every clue is true. No song lyrics, no full quotes; a name, a catchphrase fragment or a description is fine.
- An abbreviation answer gets a clue that signals it ("briefly", "for short", or an abbreviated word in the clue).
- No emoji, no exclamation points, no hashtags.
- Never make a tragedy the joke (Challenger, Oklahoma City, Columbine, 9/11 and the like).
- Don't lean on aches, knees, backs, mortgages, retirement accounts, bedtimes or being tired, Schoolhouse Rock or civics class.

The title names the grid like a TV listing, 2 to 6 words, dry, drawn from what is in it ("Rabbit Ears and Late Fees"). No day of the week.

Some of our grid words are half of a longer term: RATS is half of MALLRATS, GOLDEN half of GOLDENEYE. Clue a half through the whole term: "What Kevin Smith's food-court regulars were, half the title" for RATS, or "Shiny half of an N64 sleepover staple" for GOLDEN. The answer is still only the half, and the clue still never says the answer.

For each of our grid words, also write a blurb: one sentence, under 25 words, in the voice, shown after the puzzle is solved. It may name the thing outright; for a half, the blurb is about the whole term.

Difficulty, per clue: 1 is a gimme, 5 is a Saturday stumper. Mix them; most voice clues should land at 3.`;

export const CLUE_TOOL = {
  name: 'listing_clues',
  description: 'The grid title, a voice clue and a straight clue for every word, and a blurb for each grid word.',
  input_schema: {
    type: 'object',
    properties: {
      title: { type: 'string' },
      clues: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            num: { type: 'integer' },
            dir: { type: 'string', enum: ['A', 'D'] },
            answer: { type: 'string' },
            voice: { type: 'string' },
            straight: { type: 'string' },
            difficulty: { type: 'integer' }
          },
          required: ['num', 'dir', 'answer', 'voice', 'straight', 'difficulty']
        }
      },
      blurbs: {
        type: 'array',
        items: {
          type: 'object',
          properties: { answer: { type: 'string' }, blurb: { type: 'string' } },
          required: ['answer', 'blurb']
        }
      }
    },
    required: ['title', 'clues', 'blurbs']
  }
};

/** The words of a filled grid in crossword order, with numbers. */
export function gridWords(fill) {
  const { slots } = numberSlots(fill.pattern);
  return slots.map((s) => {
    const word = s.cells.map(([r, c]) => fill.rows[r][c]).join('');
    const info = fill.words.find((w) => w.word === word) || {};
    return { num: s.num, dir: s.dir, answer: word, ours: !!info.ours, from: info.from || '', note: info.note || '', partOf: info.partOf || '' };
  });
}

/**
 * System prompt and user message for one grid. siteVoice: SKILL.md's marked section.
 * A special (fill.special, or { special } for its bonus) adds its own note, and its
 * theme words carry their notes so the clues stay true.
 */
export function cluePrompt(fill, siteVoice, { difficulty = 'mixed', special = fill.special, bonus = false } = {}) {
  const words = gridWords(fill);
  const sp = specialById(special);
  const kind = sp ? 'theme words' : 'grid words';
  const lines = words.map(
    (w) =>
      `${w.num} ${w.dir === 'A' ? 'Across' : 'Down'}: ${w.answer} (${w.answer.length})${
        w.partOf
          ? ` - half of our ${kind.slice(0, -1)} ${w.partOf}, from "${w.from.split(' / ')[0]}": clue it through ${w.partOf}`
          : w.ours
            ? ` - one of our ${kind}, from "${w.from.split(' / ')[0]}"`
            : ''
      }${w.note ? ` (${w.note})` : ''}`
  );
  const system = `${siteVoice}\n\n---\n\n${CLUE_RULES}`;
  const content = [
    ...(sp ? [sp.prompt, ''] : []),
    ...(bonus
      ? [`This is the 3x3 bonus grid that unlocks after the special is solved, the "${sp?.bonusName || 'bonus'}". Every word is 3 letters. Title it "${sp?.bonusName || 'Bonus'}". Clue it as gently as the main grid.`, '']
      : []),
    'The grid (# is a black square):',
    ...fill.rows,
    '',
    'Its words:',
    ...lines,
    '',
    `Difficulty for this grid: ${sp ? 'a notch easier than usual, mostly 2s' : difficulty}.`,
    `Write the title, a voice clue and a straight clue for every word above (same num, dir and answer), and a blurb for each of our ${kind}.`
  ].join('\n');
  return { system, content, words };
}

/** Turn Claude's answer into a grid for POST /api/site/admin/listings. */
export function toListing(fill, drafted, words = gridWords(fill)) {
  const blurbs = {};
  for (const b of drafted.blurbs || []) {
    const w = words.find((x) => x.answer === String(b.answer).toUpperCase() && x.ours);
    if (w) blurbs[w.answer] = { blurb: b.blurb, from: w.from.split(' / ')[0], ...(w.partOf ? { partOf: w.partOf } : {}) };
  }
  return {
    title: drafted.title,
    pattern: fill.pattern,
    solution: fill.rows,
    clues: words.map((w) => {
      const c = (drafted.clues || []).find((x) => x.num === w.num && x.dir === w.dir) || {};
      return { num: w.num, dir: w.dir, answer: w.answer, voice: c.voice || '', straight: c.straight || '', difficulty: c.difficulty || 3 };
    }),
    blurbs
  };
}
