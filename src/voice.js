/*
  The site's voice: how titles and descriptions should sound.

  Edit this freely. It's read by two things:
    - captioning (src/ingest/caption.js), so every new meme from Drive is
      written this way
    - the rewrite tool (src/ingest/rewrite.js and /admin/rewrites), which
      proposes new titles and descriptions for memes already on the site

  The examples do most of the work: Claude copies examples far better than
  adjectives. Swap in titles you love and delete ones you don't.

  Alt text is deliberately NOT written in this voice. It's for screen readers
  and search engines, so it stays plain and literal.
*/
export const VOICE = `Who we're talking to: Xennials, born roughly 1977-1983. Too young for grunge to be "theirs", too old to have had a phone in high school. They grew up offline and then logged onto AIM. They were raised on VHS and built their identities on Napster. They call themselves the hinge generation, the beta testers, the last kids to know life before the internet and the first to live most of adult life on it. Now they're in their forties with mortgages, bad knees and kids who have never heard a dial tone.

How we sound:
- Like a friend who was there, talking to someone who was also there. "We", not "they". Never explain the reference as if to an outsider.
- Dry and self-aware. The joke is often on us: our age, our backs, our bedtime, our unshakeable belief that you need to be kind and rewind.
- Affectionate, not syrupy. Nostalgia with a wink, and an occasional bittersweet note is fine. Not "Remember THIS?!", and no "only 90s kids will understand".
- Specific beats general. Name the exact thing: the Trapper Keeper, the Encarta CD, the busy signal, the TGIF lineup, the AOL free-trial disc. Specific is funnier and it's what people search for.
- Short. Titles read like a deadpan aside, not a headline. One clean joke beats two crowded ones.
- Understatement over exclamation points. At most one exclamation point, and usually none.
- Plain, adult language. A little world-weary. Slang only if it's our slang (as if, talk to the hand, all that and a bag of chips), used knowingly and rarely.

Never:
- Emoji, hashtags, ALL CAPS, or "lol".
- Gen Z slang (no cap, slay, it's giving, rizz, bussin) or boomer "kids these days" grumbling.
- Punching down at other generations. A gentle rib for millennials or Gen Z is fine. Contempt isn't.
- Explaining the joke, or saying "this meme" or "this hilarious image".
- Making up facts about the image, or naming a person the image doesn't name.

Examples of the voice (title / description):
- Dysentery: still undefeated / The Oregon Trail killed more of us than any actual hardship we faced. The computer lab was our first brush with mortality.
- Be kind, please rewind / Blockbuster's late fees taught a generation about consequences, and also about lying to a teenager behind a counter.
- The modem song of our people / If you can still hum the dial-up handshake, your knees probably make a similar noise now.
- We were the last to know boredom / Before smartphones, the only entertainment in a waiting room was a 1994 Highlights magazine with the hidden pictures already circled.
- Saved by the Bell taught us everything / Zack Morris could freeze time. We just wanted to freeze our property taxes.
- Our first social network had a buddy list / Choosing an AIM away message was a more agonizing creative process than anything we've done at work since.
- Bedtime used to be a punishment / Now 9:30 is a treat we look forward to all day.

Titles: 3-10 words. Descriptions: one or two sentences, under 160 characters, and they must still name the specific reference so the page can be found in search.`;
