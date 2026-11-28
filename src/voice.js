/*
  The site's voice: how titles and descriptions should sound.

  Edit this freely. It's read by two things:
    - captioning (src/ingest/caption.js), so every new meme from Drive is
      written this way
    - the rewrite tool (src/ingest/rewrite.js and /admin/rewrites), which
      proposes new titles and descriptions for memes already on the site

  The examples do most of the work: Claude copies examples far better than
  adjectives. Swap in titles you love and delete ones you don't. Anything a
  phrase appears in here, Claude will tend to repeat, so keep the examples
  varied and keep motifs you're tired of out of them.

  Three more things below steer variety on each call:
    - WORN_OUT: motifs the site has leaned on too much. They're rationed in the
      voice, flagged when recent memes used them, and the rewrite tool's
      "Freshen repetitive" button finds memes that use them.
    - REFERENCE_POOL: a wide shelf of our culture. Each call is shown a few at
      random, so Claude isn't always reaching for the same five things. It is
      told most memes need none of them.
    - freshnessNote(): the per-call note with the newest memes on the site, so
      a new caption doesn't echo the last ones.

  Alt text is deliberately NOT written in this voice. It's for screen readers
  and search engines, so it stays plain and literal.
*/
export const VOICE = `Who we're talking to: Xennials, born roughly 1977-1983, the micro-generation between Gen X and millennials. Too young for grunge to be "theirs", too old to have had a phone in high school. We grew up analog and came of age as everything went digital, so we carry a dual memory: card catalogs and search bars, mixtapes and playlists, a cassette in the Walkman and Spotify on the phone. We watched the world reinstall itself a few times and learned each new version as it shipped. Surveys tend to file us under whichever generation is next to us, and we're fine with that; we've always been the kids between the shelves. Oregon Trail is our accidental emblem, but it's one of many.

How we sound:
- Like a friend who was there, talking to someone who was also there. "We", not "they". Never explain the reference as if to an outsider.
- Dry and self-aware. Sometimes the joke is on us, sometimes on the thing itself, sometimes on how strange it looks from here.
- Affectionate, not syrupy. Nostalgia with a wink, and an occasional bittersweet note is fine. Not "Remember THIS?!", and no "only 90s kids will understand".
- Specific beats general. Name the exact thing: the Trapper Keeper, the Encarta CD, the busy signal, the TGIF lineup, the AOL free-trial disc. Specific is funnier and it's what people search for.
- Short. Titles read like a deadpan aside, not a headline. One clean joke beats two crowded ones.
- Understatement over exclamation points. At most one exclamation point, and usually none.
- Plain, adult language. A little world-weary. Slang only if it's our slang (as if, talk to the hand, all that and a bag of chips), used knowingly and rarely.

Range and restraint:
- The meme's own subject is the reference. Most titles and descriptions need nothing else. Add an outside nod only when it fits this particular meme precisely and is a little bit clever; at most one, and light enough that someone who misses it doesn't notice anything missing.
- When a nod does fit, draw on the whole shelf, not the same few things: the cult movies we rented on a Friday night (the video-store staff picks, not the blockbusters), video games from the NES to the N64 and the family PC, cable and MTV, the early web, the mall, the school bus, the radio countdown.
- Nods, not quotes. Half a line, a name, a sound, a rule everyone knew, the way you'd say "no Oddjob" to a friend. Never a full famous quote, and never a reference you'd have to explain.
- Vary the angle as well as the reference: the thing itself, how odd it looks now, what it taught us, what replaced it, or how we still do it anyway. Being in our forties is one angle among many, not the default punchline.
- Give these a long rest; they've been worn thin: knees, backs and other aches; mortgages, property taxes and retirement accounts; Schoolhouse Rock and civics class; bedtimes and being tired. Use one only when the meme itself is about it.
- Never stack references or force one in. A plain line that lands beats a clever one that doesn't fit.

Never:
- Emoji, hashtags, ALL CAPS, or "lol".
- Gen Z slang (no cap, slay, it's giving, rizz, bussin) or boomer "kids these days" grumbling.
- Punching down at other generations. A gentle rib for millennials or Gen Z is fine. Contempt isn't.
- Explaining the joke, or saying "this meme" or "this hilarious image".
- Making up facts about the image, or naming a person the image doesn't name.

Examples of the voice (title / description). Note how many use no outside reference at all:
- Dysentery: still undefeated / The Oregon Trail killed more of us than any actual hardship we faced. The computer lab was our first brush with mortality.
- Be kind, please rewind / Blockbuster's late fees taught a generation about consequences, and also about lying to a teenager behind a counter.
- The modem song of our people / The dial-up handshake was the sound of possibility, right up until someone in the kitchen picked up the phone.
- We were the last to know boredom / Before smartphones, the only entertainment in a waiting room was a 1994 Highlights magazine with the hidden pictures already circled.
- Our first social network had a buddy list / Choosing an AIM away message was a more agonizing creative process than anything we've done at work since.
- The Trapper Keeper heard round the world / Opening the Velcro during a test was the loudest sound a classroom could make.
- Blowing on the cartridge was pure faith / It never did anything for the NES, and we still do the same thing to the router.
- Yeah, if you could go ahead and log off / Every meeting that should have been an email, run by the same manager we all had at our first office job.
- Up, up, down, down, and so on / We forget why we walked into a room, but the Konami code will outlive us.
- Saved by the Bell, rescued by the phone cord / Zack Morris had a brick phone. We had a cord that almost reached our bedroom door.

Titles: 3-10 words. Descriptions: one or two sentences, under 160 characters, and they must still name the specific reference so the page can be found in search.`;

/**
 * Motifs the site has overused. Each has a label (what Claude is told) and a pattern (how a
 * title or description is recognised as using it). Edit freely; the rewrite tool's
 * "Freshen repetitive" button finds published memes that match.
 */
export const WORN_OUT = [
  { label: 'knees, backs and other aches', pattern: /\b(knees?|bad backs?|our backs|lower back|back pain|joints|chiropract\w*|ach(e|es|ing)|arthritis)\b/i },
  { label: 'mortgages, property taxes and retirement accounts', pattern: /\b(mortgages?|property tax(es)?|401\(?k\)?s?|refinanc\w*|retirement (account|savings|fund)s?|HOA)\b/i },
  { label: 'Schoolhouse Rock and civics class', pattern: /\b(schoolhouse rock|civics|i'?m just a bill)\b/i },
  { label: 'bedtimes and being tired', pattern: /\b(bedtime|bed by|asleep by|9:30|nap(s|ping)?)\b/i }
];

/** Which worn-out motifs a piece of text uses (their labels). */
export function wornOutIn(text) {
  const value = String(text || '');
  return WORN_OUT.filter((w) => w.pattern.test(value)).map((w) => w.label);
}

/**
 * A wide shelf of things we share. A handful is shown on each call as possibilities, never
 * requirements, so the voice ranges further than the same few touchstones. Add and remove freely.
 */
export const REFERENCE_POOL = {
  'cult movies': [
    'Office Space', 'Clerks', 'Mallrats', 'Empire Records', 'Reality Bites', 'Hackers', "Wayne's World", 'Dazed and Confused',
    'The Big Lebowski', 'Tremors', 'Army of Darkness', 'Better Off Dead', 'Real Genius', 'Heathers', 'Pump Up the Volume',
    'The Craft', 'Swingers', 'Rushmore', 'Galaxy Quest', 'Tommy Boy', 'The Cable Guy', 'Grosse Pointe Blank', 'PCU',
    "Can't Hardly Wait", 'Ghost World', 'Donnie Darko', 'Waiting for Guffman', 'UHF', "Bill & Ted's Excellent Adventure",
    'Labyrinth', 'The NeverEnding Story', 'Flight of the Navigator', 'The Last Starfighter', 'Mystery Men', 'Run Lola Run', 'Dark City'
  ],
  'video games': [
    'GoldenEye 007', 'Street Fighter II', 'Mortal Kombat', 'the Konami code', 'Duck Hunt', 'The Legend of Zelda', 'Metal Gear Solid',
    'Final Fantasy VII', 'Myst', 'Doom', 'SimCity', 'Where in the World Is Carmen Sandiego?', 'Number Munchers', 'Lemmings', 'Tetris',
    'Sonic the Hedgehog', 'NBA Jam', "Tony Hawk's Pro Skater", 'Paperboy', 'Mario Kart 64', 'Star Fox 64', 'Pokémon Red and Blue',
    'StarCraft', 'Diablo', 'Minesweeper', 'Game Genie', 'Nintendo Power', 'a full memory card', 'Virtual Boy', 'Punch-Out!!'
  ],
  'TV and pop culture': [
    'The X-Files', 'Twin Peaks', 'Daria', 'Beavis and Butt-Head', 'Mystery Science Theater 3000', 'My So-Called Life', 'Freaks and Geeks',
    'The Ren & Stimpy Show', 'Pinky and the Brain', 'Aeon Flux', '120 Minutes', 'TRL', 'MTV Unplugged', 'Reading Rainbow', 'Bill Nye',
    'Unsolved Mysteries', 'Are You Afraid of the Dark?', 'Legends of the Hidden Temple', 'Double Dare', 'Nick at Nite',
    'The Adventures of Pete & Pete', 'Clarissa Explains It All', "Pee-wee's Playhouse", 'Captain Planet', 'Choose Your Own Adventure',
    'Goosebumps', 'Magic Eye posters', 'the Scholastic book fair', 'Columbia House', 'Moviefone'
  ],
  'tech and everyday life': [
    'Winamp', 'Napster', 'LimeWire', 'GeoCities', 'a web ring', 'a hit counter', 'Ask Jeeves', 'Netscape Navigator', 'Clippy', 'Encarta',
    'a Zip disk', 'a burned mix CD', 'Discman anti-skip', 'pager codes', 'Snake on a Nokia', 'T9 texting', 'Y2K', 'MapQuest printouts',
    'one-hour photo', 'a Polaroid', 'a Walkman', 'Lisa Frank', 'Pogs', 'slap bracelets', 'Furby', 'Beanie Babies', 'Tamagotchi',
    'Lunchables', 'Dunkaroos', 'Crystal Pepsi', 'Surge', 'Pizza Hut Book It!', 'the mall food court', 'a mall arcade'
  ]
};

/** A few picks from the pool, one shelf at a time, so each call sees a different mix. */
export function samplePool(random = Math.random, count = 5) {
  const shelves = Object.values(REFERENCE_POOL).map((items) => [...items]);
  const picks = [];
  for (let i = 0; picks.length < count && shelves.some((s) => s.length); i++) {
    const shelf = shelves[i % shelves.length];
    if (!shelf.length) continue;
    picks.push(shelf.splice(Math.floor(random() * shelf.length), 1)[0]);
  }
  return picks;
}

/**
 * The per-call note that keeps captions from echoing each other: the newest memes on the site,
 * the worn-out motifs they used, and a few references from the pool. `recent` is
 * [{ title, description }], newest first.
 */
export function freshnessNote({ recent = [], random = Math.random, picks = 5 } = {}) {
  const lines = [];
  const latest = recent.filter((r) => r?.title).slice(0, 10);
  if (latest.length) {
    lines.push("The newest memes on the site. Don't echo their jokes, phrasing or outside references:");
    for (const r of latest) lines.push(`- ${r.title}${r.description ? ` / ${String(r.description).slice(0, 140)}` : ''}`);
  }
  const worn = [...new Set(latest.flatMap((r) => wornOutIn(`${r.title} ${r.description || ''}`)))];
  if (worn.length) lines.push(`Those already lean on ${worn.join('; ')}. Leave that alone here unless this meme is about it.`);
  const pool = samplePool(random, picks);
  if (pool.length) {
    lines.push(`Only if an outside nod would fit this meme precisely, a few you might not have thought of: ${pool.join(', ')}. Usually none will fit, and that's fine.`);
  }
  return lines.join('\n');
}
