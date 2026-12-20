/**
 * Special editions of The Listings: one day a year with its own word list,
 * its own words on the page and a bonus grid.
 *
 * A special grid is an ordinary xm_listing row with `theme` set to the
 * special's id and a 3x3 `bonus` grid. It can only air on its special's day.
 * The theme words live in the private voice repo (listings/specials/<id>.csv)
 * and reach the site with npm run voice:publish, like the other word lists.
 *
 * The page, the strip and the admin page get a special's words from the
 * server (publicSpecial), never the prompt or the word list.
 */

export const SPECIALS = {
  christmas: {
    id: 'christmas',
    day: '12-25',
    name: 'Holiday Special',
    dayName: 'Christmas Day',
    list: 'listings/specials/christmas.csv',
    tagline: 'A holiday mini-crossword for Xennials, with a stocking stuffer inside. No cheat codes.',
    play: "Unwrap today's grid",
    endTitle: 'Solved. Happy holidays, be kind, rewind.',
    bonusName: 'Stocking stuffer',
    bonusIntro: 'A 3x3 bonus, for solving the special.',
    bonusDone: 'Stocking stuffed.',
    // Added to the clue prompt for this special's grids.
    prompt: `This grid is the Christmas Day holiday special. The theme words come from a December list that takes a wide view: Christmas movies and specials (Die Hard and The Nightmare Before Christmas count), the toys everyone wanted, holiday commercials, Festivus and the regifter, and Hanukkah, Kwanzaa, Advent, the solstice and the rest of the season. Clue them warmly and inclusively; no holiday is the punchline, and no one is assumed to celebrate any one of them.
Make this grid a notch easier than a normal day: still sideways, still in our voice, but most voice clues should land at 2, so a Xennial gets them on a first or second read.
The title reads like the name of a TV holiday special ("A Very Wish Book Christmas"), 2 to 6 words, and it can say Christmas or holiday.`
  }
};

const MONTH_DAY = /^\d{4}-(\d{2}-\d{2})$/;

/** The special that airs on a YYYY-MM-DD date, or null. */
export function specialOn(date) {
  const m = MONTH_DAY.exec(String(date || ''));
  return (m && Object.values(SPECIALS).find((s) => s.day === m[1])) || null;
}

/** A special by id (a grid's `theme`), or null. */
export const specialById = (id) => (id && Object.hasOwn(SPECIALS, id) ? SPECIALS[id] : null);

/** The next date (from `today`, inclusive) that a special airs. */
export function nextAirDate(special, today) {
  const year = Number(today.slice(0, 4));
  const thisYear = `${year}-${special.day}`;
  return thisYear >= today ? thisYear : `${year + 1}-${special.day}`;
}

/** What the player's page and the homepage strip need to know about a special. */
export function publicSpecial(id) {
  const s = specialById(id);
  if (!s) return null;
  const { prompt, list, ...shown } = s;
  return shown;
}
