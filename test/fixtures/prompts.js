/**
 * Stand-in AI instructions for tests. The real ones live in D1 (src/lib/prompts.js) and are not
 * in this repo; these only exercise the plumbing: every key, each placeholder, and patterns to match.
 */
export const TEST_PROMPT_BODIES = {
  voice: 'TEST VOICE: dry, specific, we not they.',
  voice_worn_out: JSON.stringify([
    { label: 'aches', pattern: '\\b(knees?|bad backs?)\\b', flags: 'i' },
    { label: 'money', pattern: '\\b(mortgages?|property tax(es)?)\\b', flags: 'i' }
  ]),
  voice_reference_pool: JSON.stringify({
    movies: ['Movie A', 'Movie B', 'Movie C'],
    games: ['Game A', 'Game B', 'Game C'],
    tv: ['Show A', 'Show B'],
    stuff: ['Thing A', 'Thing B']
  }),
  source_rules: 'TEST SOURCE RULES: only names the image shows.',
  caption: 'TEST CAPTION. Categories: {{categories_list}}.\n\n{{source_rules}}\n\nThe site voice:\n{{voice}}',
  rewrite: 'TEST REWRITE.\n\nThe site voice:\n{{voice}}',
  tag_examples: 'TEST TAG EXAMPLES.\n\n{{voice}}',
  tag_consolidate: 'TEST TAG CONSOLIDATE. Categories: {{categories}}.\n\n{{voice}}',
  tag_upkeep: 'TEST TAG UPKEEP. Categories: {{categories}}.',
  source_detect: 'TEST SOURCE DETECT.\n\n{{source_rules}}',
  source_resolve: 'TEST SOURCE RESOLVE: reply with one JSON object.'
};
