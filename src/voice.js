/*
  Helpers for the site's voice. The voice itself, the motifs it rations
  (worn out) and the reference pool are stored in D1 with the other AI
  instructions (src/lib/prompts.js), not in this repo.

    - wornOutIn(): which overused motifs a title or description leans on. The
      rewrite tool's "Freshen repetitive" button finds memes that use them.
    - samplePool(): a few picks from the reference pool, so each call sees a
      different mix instead of the same five touchstones.
    - freshnessNote(): the per-call note with the newest memes on the site, so
      a new caption doesn't echo the last ones.

  Alt text is deliberately NOT written in the voice. It's for screen readers
  and search engines, so it stays plain and literal.
*/
import { currentPrompts } from './lib/prompts.js';

/** Which worn-out motifs a piece of text uses (their labels). */
export function wornOutIn(text, wornOut = currentPrompts().wornOut) {
  const value = String(text || '');
  return wornOut.filter((w) => w.pattern.test(value)).map((w) => w.label);
}

/**
 * A few picks from the pool, at random across every shelf, at most one per shelf until every shelf
 * has given one. Each item is about as likely as any other, so a big shelf comes up more often than
 * a two-item one, and no shelf is favored for where it sits in the list.
 */
export function samplePool(random = Math.random, count = 5, pool = currentPrompts().pool) {
  const left = Object.entries(pool).flatMap(([shelf, items]) => items.map((item) => ({ shelf, item })));
  const shelves = new Set(left.map((e) => e.shelf));
  const used = new Set();
  const picks = [];
  while (picks.length < count && left.length) {
    if (used.size >= shelves.size) used.clear();
    const open = left.filter((e) => !used.has(e.shelf));
    const choice = open[Math.floor(random() * open.length)];
    left.splice(left.indexOf(choice), 1);
    if (!left.some((e) => e.shelf === choice.shelf)) shelves.delete(choice.shelf);
    used.add(choice.shelf);
    picks.push(choice.item);
  }
  return picks;
}

/**
 * The per-call note that keeps captions from echoing each other: the newest memes on the site,
 * the worn-out motifs they used, and a few references from the pool. `recent` is
 * [{ title, description }], newest first.
 */
export function freshnessNote({ recent = [], random = Math.random, picks = 5, prompts = currentPrompts() } = {}) {
  const lines = [];
  const latest = recent.filter((r) => r?.title).slice(0, 10);
  if (latest.length) {
    lines.push("The newest memes on the site. Don't echo their jokes, phrasing or outside references:");
    for (const r of latest) lines.push(`- ${r.title}${r.description ? ` / ${String(r.description).slice(0, 140)}` : ''}`);
  }
  const worn = [...new Set(latest.flatMap((r) => wornOutIn(`${r.title} ${r.description || ''}`, prompts.wornOut)))];
  if (worn.length) lines.push(`Those already lean on ${worn.join('; ')}. Leave that alone here unless this meme is about it.`);
  const pool = samplePool(random, picks, prompts.pool);
  if (pool.length) {
    lines.push(`Only if an outside nod would fit this meme precisely, a few you might not have thought of: ${pool.join(', ')}. Usually none will fit, and that's fine.`);
  }
  return lines.join('\n');
}
