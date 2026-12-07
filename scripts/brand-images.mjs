#!/usr/bin/env node
/*
  Brand images: draws the favicon, app icons and the default social preview
  card from the Beige Box theme (see public/assets/site.css), so they match
  the masthead: computer-lab gray paper, the system-blue square with its ink
  drop shadow, Space Grotesk for the wordmark and IBM Plex Mono for topics.

    npm run brand:images   # needs Playwright: npm i -D playwright && npx playwright install chromium

  Writes, and overwrites:
    public/assets/favicon.svg          tab icon (follows the browser's light/dark mode)
    public/favicon.ico                 16/32/48 px, for anything that asks for /favicon.ico (needs ImageMagick)
    public/apple-touch-icon.png        180 px, iOS home screen and some link previews
    public/assets/icon-192.png         web app manifest
    public/assets/icon-512.png         web app manifest, and the publisher logo in structured data
    public/assets/og-card.png          1200x630, the link preview for pages without a meme of their own

  Run it again after changing the colors or fonts in site.css, and change the
  file name of og-card.png if you want link-preview caches (Facebook, LinkedIn,
  Slack) to pick a new one up straight away.
*/
import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('../public/', import.meta.url).pathname;

// Beige Box, from site.css.
const c = {
  paper: '#e6e5df',
  paper2: '#d9d8d1',
  surface: '#f2f1ec',
  ink: '#15171c',
  muted: '#50524e',
  blue: '#0b2fd0',
  highlight: '#f2e14c',
  darkInk: '#ecece8',
  darkBlue: '#8aa0ff'
};

const FONTS = '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@700&family=IBM+Plex+Mono:wght@600&display=block">';

/** The masthead mark: a blue square with an ink shadow down and to the right. */
function mark({ blue = c.blue, ink = c.ink, background = '' } = {}) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
${background ? `  <rect width="64" height="64" fill="${background}"/>\n` : ''}  <rect class="shadow" x="17" y="17" width="41" height="41" fill="${ink}"/>
  <rect class="square" x="6" y="6" width="41" height="41" fill="${blue}"/>
</svg>
`;
}

const faviconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <style>
    .shadow { fill: ${c.ink} }
    .square { fill: ${c.blue} }
    @media (prefers-color-scheme: dark) {
      .shadow { fill: ${c.darkInk} }
      .square { fill: ${c.darkBlue} }
    }
  </style>
  <rect class="shadow" x="17" y="17" width="41" height="41"/>
  <rect class="square" x="6" y="6" width="41" height="41"/>
</svg>
`;

/** A square app icon: the mark on paper, inset so it survives rounded-corner masks. */
function iconPage(size) {
  const m = Math.round(size * 0.56);
  return `<!doctype html><html><head><style>
html, body { margin: 0; width: ${size}px; height: ${size}px; background: ${c.paper}; }
body { display: grid; place-items: center; }
svg { width: ${m}px; height: ${m}px; display: block; }
</style></head><body>${mark()}</body></html>`;
}

const TOPICS = ['oregon-trail', 'dial-up', 'mixtapes', 'latchkey-kids', 'be-kind-rewind'];

const ogPage = `<!doctype html><html><head>${FONTS}<style>
html, body { margin: 0; width: 1200px; height: 630px; }
body {
  background: ${c.paper};
  color: ${c.ink};
  font-family: 'Space Grotesk', system-ui, sans-serif;
  position: relative;
  overflow: hidden;
}
.bar {
  position: absolute; left: 0; right: 0; top: 0; height: 64px;
  border-bottom: 3px solid ${c.ink};
  display: flex; align-items: center; justify-content: space-between;
  padding: 0 80px;
  font: 600 22px/1 'IBM Plex Mono', ui-monospace, monospace;
  color: ${c.muted};
}
.bar .dots { display: flex; gap: 10px; }
.bar .dots i { width: 16px; height: 16px; border: 3px solid ${c.ink}; display: block; }
.bar .dots i:first-child { background: ${c.highlight}; }
.main { position: absolute; left: 80px; right: 80px; top: 150px; }
.wordmark {
  font-weight: 700; font-size: 128px; line-height: 1; letter-spacing: -0.02em;
  display: flex; align-items: center; white-space: nowrap;
}
.wordmark::before {
  content: ''; flex: none;
  width: 0.62em; height: 0.62em; margin-right: 0.3em;
  background: ${c.blue};
  box-shadow: 0.16em 0.16em 0 ${c.ink};
  transform: translateY(-0.04em);
}
.tagline {
  margin-top: 34px;
  font: 600 34px/1.3 'IBM Plex Mono', ui-monospace, monospace;
  color: ${c.muted};
}
.tags { position: absolute; left: 80px; right: 0; bottom: 64px; display: flex; gap: 12px; }
.tags span {
  padding: 9px 20px;
  border: 2.5px solid ${c.ink};
  background: ${c.surface};
  font: 600 24px/1.3 'IBM Plex Mono', ui-monospace, monospace;
  white-space: nowrap;
}
.tags span:first-child { background: ${c.ink}; color: ${c.paper}; }
</style></head><body>
<div class="bar"><span>xennialmemes.com</span><span class="dots"><i></i><i></i><i></i></span></div>
<div class="main">
  <div class="wordmark">Xennial Memes</div>
  <div class="tagline">Analog childhood. Digital adulthood.</div>
</div>
<div class="tags">${TOPICS.map((t) => `<span>${t}</span>`).join('')}</div>
</body></html>`;

async function main() {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  const shot = async (html, width, height, path) => {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    await page.setContent(html, { waitUntil: 'networkidle' }).catch(() => page.setContent(html));
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path, type: 'png' });
    await page.close();
  };

  await writeFile(join(root, 'assets/favicon.svg'), faviconSvg);
  await shot(ogPage, 1200, 630, join(root, 'assets/og-card.png'));
  await shot(iconPage(180), 180, 180, join(root, 'apple-touch-icon.png'));
  await shot(iconPage(192), 192, 192, join(root, 'assets/icon-192.png'));
  await shot(iconPage(512), 512, 512, join(root, 'assets/icon-512.png'));

  // favicon.ico: the bare mark (no paper) at small sizes, where every pixel counts.
  const tmp = await mkdtemp(join(tmpdir(), 'xm-ico-'));
  const sizes = [16, 32, 48];
  const bare = (s) => `<!doctype html><html><head><style>html,body{margin:0;background:transparent}svg{width:${s}px;height:${s}px;display:block}</style></head><body>${mark()}</body></html>`;
  for (const s of sizes) {
    const page = await browser.newPage({ viewport: { width: s, height: s } });
    await page.setContent(bare(s));
    await page.screenshot({ path: join(tmp, `${s}.png`), omitBackground: true });
    await page.close();
  }
  await browser.close();
  try {
    execFileSync('convert', [...sizes.map((s) => join(tmp, `${s}.png`)), join(root, 'favicon.ico')]);
  } catch {
    console.warn('ImageMagick (convert) not found: skipped public/favicon.ico');
  }
  await rm(tmp, { recursive: true, force: true });
  console.log('Brand images written to public/');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
