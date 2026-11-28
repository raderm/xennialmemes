#!/usr/bin/env node
/*
  Accessibility audit: loads every page of the site in a real browser and
  checks the things a machine can check against WCAG 2.2 AA.

    npm run a11y            # needs Playwright: npm i -D playwright && npx playwright install chromium

  It builds a throwaway copy of the site in memory (test data, no network),
  serves it locally, and visits each page in light and dark mode, at desktop
  and phone width, and by keyboard. It exits 1 if anything fails, so it can
  run in CI. It is a safety net, not a full review: it cannot judge whether
  alt text or link text makes sense, and it does not replace trying a screen
  reader and the keyboard yourself.

  Checked: page language and title, landmarks, heading order, duplicate and
  broken ids, image alt text, accessible names for links, buttons and fields,
  form labels and autocomplete, text contrast (1.4.3), control borders
  (1.4.11), links told apart from text (1.4.1), target size (2.5.8), reflow at
  320px (1.4.10), text spacing (1.4.12), skip link, keyboard focus visible,
  dialog naming, focus return, and positive tabindex.
*/
import http from 'node:http';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.A11Y_PORT || 8799);
const asJson = process.argv.includes('--json');

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  // A globally installed Playwright is found through CommonJS resolution (NODE_PATH) but not by import.
  try {
    ({ chromium } = createRequire(import.meta.url)('playwright'));
  } catch {
    // handled below
  }
}
if (!chromium) {
  console.error('This audit needs Playwright: npm i -D playwright && npx playwright install chromium');
  process.exit(2);
}

const { createD1, createR2, fakePng } = await import(`${ROOT}/test/helpers.js`);
const { handleSite } = await import(`${ROOT}/src/site/routes.js`);
const { notFoundPage } = await import(`${ROOT}/src/site/render.js`);
const { runIngest } = await import(`${ROOT}/src/ingest/index.js`);
const { normalizeCaption } = await import(`${ROOT}/src/ingest/caption.js`);

/* ---- a throwaway site ---------------------------------------------------- */
const env = {
  DB: createD1(),
  MEDIA: createR2(),
  DRIVE_FOLDER_ID: 'f',
  SITE_URL: `http://localhost:${PORT}`,
  SITE_NAME: 'Xennial Memes',
  E9_PUBLIC_API_KEY: 'pk',
  ADMIN_EMAILS: 'boss@example.com',
  INGEST_BATCH: '12',
  EMAIL: { send: async () => {} },
  CONTACT_TO: 'owner@example.net',
  TURNSTILE_SITE_KEY: 'site-key',
  TURNSTILE_SECRET: 'secret'
};
const deps = { verifySession: () => ({ personId: 1, level: 3, email: 'boss@example.com' }), loginEnabled: true };
const drive = {
  listImages: async () => Array.from({ length: 12 }, (_, i) => ({ id: `f${i}`, name: `vhs tape ${i}.png`, mimeType: 'image/png' })),
  download: async (id) => fakePng(800, 600, id)
};
await runIngest(env, {
  drive,
  caption: async ({ hint }) =>
    normalizeCaption({ title: hint, alt_text: `A VHS tape, ${hint}`, description: 'A meme about VHS tapes.', filename: hint, tags: [{ tag: 'vhs', label: 'VHS', category: 'tech' }] })
});
env.DB.raw
  .prepare("INSERT INTO xm_page (slug, html) VALUES ('about', ?)")
  .run('<p>We collect memes. <a href="https://example.org">A link in text</a>.</p><h2>Who</h2><ul><li>One</li></ul><blockquote>Quote</blockquote>');
// The login library is replaced by a stub that signs in as an admin, so admin-only controls are on the page too.
const stub = `window.engine9Id = { mount() { return { ready: Promise.resolve(), getIdentity: () => ({ fields: {} }),
  core: { login: async () => {}, fetch: (p, init = {}) => { const h = new Headers(init.headers); h.set('x-engine9-session', 't'); return fetch('/api' + p, { ...init, headers: h }); } } }; }, loginWidget() { return {}; } };`;
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (url.pathname === '/assets/vendor/engine9-id/iife.js') {
    res.setHeader('content-type', 'text/javascript');
    return res.end(stub);
  }
  if (url.pathname.startsWith('/assets/')) {
    const file = path.join(ROOT, 'public', url.pathname);
    if (!file.startsWith(path.join(ROOT, 'public')) || !fs.existsSync(file)) return void ((res.statusCode = 404), res.end());
    res.setHeader('content-type', url.pathname.endsWith('.css') ? 'text/css' : url.pathname.endsWith('.js') ? 'text/javascript' : 'application/octet-stream');
    return res.end(fs.readFileSync(file));
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const out = await handleSite(new Request(url, { method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined }), env, deps);
  if (!out) {
    // Unknown paths: the Worker answers these with the not-found page.
    res.statusCode = 404;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    return res.end(notFoundPage(env));
  }
  res.statusCode = out.status;
  out.headers.forEach((v, k) => res.setHeader(k, v));
  res.end(Buffer.from(await out.arrayBuffer()));
});
await new Promise((r) => server.listen(PORT, r));
const base = `http://localhost:${PORT}`;

/* ---- the checks that run inside the page --------------------------------- */
function auditPage() {
  const out = [];
  const label = (el) => (el ? el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/)[0] : '') : '');
  const add = (rule, el, detail = '') => out.push({ rule, el: label(el), text: el ? (el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 40) : '', detail });
  const visible = (el) => {
    for (let p = el; p; p = p.parentElement) {
      const c = getComputedStyle(p);
      if (p.hidden || c.display === 'none' || c.visibility === 'hidden' || Number(c.opacity) === 0) return false;
    }
    const r = el.getBoundingClientRect();
    return r.width >= 2 && r.height >= 2;
  };
  const parse = (c) => {
    const m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const [r, g, b, a = 1] = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    return { r, g, b, a };
  };
  const over = (t, b) => ({ r: t.r * t.a + b.r * (1 - t.a), g: t.g * t.a + b.g * (1 - t.a), b: t.b * t.a + b.b * (1 - t.a), a: 1 });
  const lum = ({ r, g, b }) => {
    const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
  const backdrop = (el) => {
    const layers = [];
    for (let p = el; p; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.backgroundImage !== 'none') return null; // over a picture: cannot be computed
      const c = parse(cs.backgroundColor);
      if (c && c.a > 0) {
        layers.push(c);
        if (c.a === 1) break;
      }
    }
    let bg = parse(getComputedStyle(document.documentElement).backgroundColor) || { r: 255, g: 255, b: 255, a: 1 };
    if (bg.a < 1) bg = { r: 255, g: 255, b: 255, a: 1 };
    for (const c of layers.reverse()) bg = over(c, bg);
    return bg;
  };
  const nameOf = (e) => {
    const lb = e.getAttribute('aria-labelledby');
    if (lb) return lb.split(/\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' ').trim();
    if (e.getAttribute('aria-label')) return e.getAttribute('aria-label').trim();
    if (e.labels?.length) return [...e.labels].map((l) => l.textContent).join(' ').trim();
    let t = '';
    e.childNodes.forEach((n) => {
      if (n.nodeType === 3) t += n.textContent;
      else if (n.nodeType === 1 && n.getAttribute('aria-hidden') !== 'true') t += n.tagName === 'IMG' ? n.alt || '' : n.textContent;
    });
    return (t || e.getAttribute('title') || e.getAttribute('placeholder') || '').trim();
  };

  // Document
  if (!document.documentElement.lang) add('3.1.1 language', null, 'html has no lang');
  if (!document.title.trim()) add('2.4.2 page title', null, 'empty');
  if (/user-scalable\s*=\s*no|maximum-scale\s*=\s*1(\.0)?\b/.test(document.querySelector('meta[name=viewport]')?.content || '')) add('1.4.4 zoom', null, 'zoom is blocked');
  if (document.querySelectorAll('main').length !== 1) add('1.3.1 main landmark', null, `${document.querySelectorAll('main').length} main elements`);
  if (!document.querySelector('header')) add('1.3.1 banner landmark', null, 'missing');
  if (!document.querySelector('footer')) add('1.3.1 contentinfo landmark', null, 'missing');
  const navs = [...document.querySelectorAll('nav')];
  if (navs.length > 1 && navs.some((n) => !n.getAttribute('aria-label'))) add('1.3.1 nav label', null, 'several navs, one without a label');
  const skip = document.querySelector('a.skip');
  if (!skip || !document.querySelector(skip.getAttribute('href'))) add('2.4.1 skip link', null, 'missing or its target is missing');

  // Headings
  const hs = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].filter((h) => visible(h) || h.closest('.visually-hidden') || h.classList.contains('visually-hidden'));
  if (hs.filter((h) => h.tagName === 'H1').length !== 1) add('1.3.1 one h1', null, `${hs.filter((h) => h.tagName === 'H1').length} h1 elements`);
  let prev = 0;
  for (const h of hs) {
    const l = Number(h.tagName[1]);
    if (prev && l > prev + 1) add('1.3.1 heading order', h, `h${prev} then h${l}`);
    if (!h.textContent.trim()) add('2.4.6 empty heading', h);
    prev = l;
  }

  // Ids and references
  const ids = {};
  document.querySelectorAll('[id]').forEach((e) => (ids[e.id] = (ids[e.id] || 0) + 1));
  for (const [id, n] of Object.entries(ids)) if (n > 1) add('4.1.1 duplicate id', null, `${id} x${n}`);
  document.querySelectorAll('[aria-labelledby],[aria-describedby],[aria-controls]').forEach((e) => {
    for (const a of ['aria-labelledby', 'aria-describedby', 'aria-controls']) for (const id of (e.getAttribute(a) || '').split(/\s+/).filter(Boolean)) if (!document.getElementById(id)) add('4.1.2 broken aria reference', e, `${a}=${id}`);
  });
  document.querySelectorAll('label[for]').forEach((l) => { if (!document.getElementById(l.htmlFor)) add('1.3.1 label target', l, l.htmlFor); });
  document.querySelectorAll('dialog').forEach((d) => { if (!d.getAttribute('aria-label') && !d.getAttribute('aria-labelledby')) add('4.1.2 dialog name', d, 'dialog has no accessible name'); });

  // Images
  document.querySelectorAll('img').forEach((i) => { if (!i.hasAttribute('alt')) add('1.1.1 image alt', i, i.getAttribute('src')?.slice(-40)); });
  document.querySelectorAll('svg').forEach((s) => { if (visible(s) && s.getAttribute('aria-hidden') !== 'true' && !s.getAttribute('aria-label') && !s.querySelector('title')) add('1.1.1 svg name', s, 'neither hidden nor named'); });

  // Names, labels, autocomplete
  document.querySelectorAll('a[href], button, input:not([type=hidden]), select, textarea, [role=button], [role=textbox]').forEach((e) => {
    if (visible(e) && !nameOf(e)) add('4.1.2 accessible name', e, 'no name');
  });
  document.querySelectorAll('input:not([type=hidden]):not([type=submit]), textarea, select').forEach((e) => {
    if (!visible(e) || e.closest('.contact-trap')) return;
    if (!e.labels?.length && !e.getAttribute('aria-label') && !e.getAttribute('aria-labelledby')) add('3.3.2 form label', e, 'no label');
    if (!e.autocomplete && /name|email/.test(e.name)) add('1.3.5 autocomplete', e, `missing for ${e.name}`);
  });
  document.querySelectorAll('[tabindex]').forEach((e) => { if (Number(e.getAttribute('tabindex')) > 0) add('2.4.3 positive tabindex', e, e.getAttribute('tabindex')); });
  document.querySelectorAll('[aria-hidden=true]').forEach((e) => {
    if (visible(e) && (e.matches('a[href],button,input,select,textarea,[tabindex]:not([tabindex="-1"])') || e.querySelector('a[href],button,input:not([type=hidden]),select,textarea'))) add('4.1.2 hidden but focusable', e);
  });

  // Text contrast (1.4.3)
  const seen = new Set();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n; (n = walker.nextNode()); ) {
    const el = n.parentElement;
    if (!n.textContent.trim() || !el || seen.has(el)) continue;
    seen.add(el);
    if (!visible(el) || el.closest('script,style,svg,[disabled],.visually-hidden,.contact-trap')) continue;
    const cs = getComputedStyle(el);
    const fg = parse(cs.color);
    const bg = backdrop(el);
    if (!fg || !bg) continue;
    const size = parseFloat(cs.fontSize);
    const need = size >= 24 || (size >= 18.66 && Number(cs.fontWeight) >= 700) ? 3 : 4.5;
    const r = ratio(over(fg, bg), bg);
    if (r < need) add('1.4.3 text contrast', el, `${r.toFixed(2)}:1, needs ${need}:1 (${size}px)`);
  }

  // Control borders (1.4.11) and links told apart from text (1.4.1)
  document.querySelectorAll('input:not([type=hidden]):not([type=checkbox]):not([type=radio]), textarea, select, [contenteditable=true]').forEach((e) => {
    if (!visible(e) || e.closest('.contact-trap')) return;
    const cs = getComputedStyle(e);
    const b = parse(cs.borderTopColor);
    const bg = backdrop(e.parentElement);
    if (!(parseFloat(cs.borderTopWidth) > 0) || !b || !bg) return add('1.4.11 control border', e, 'no border');
    const r = ratio(over(b, bg), bg);
    if (r < 3) add('1.4.11 control border', e, `${r.toFixed(2)}:1, needs 3:1`);
  });
  document.querySelectorAll('p a[href], li a[href]').forEach((a) => {
    if (visible(a) && !/underline/.test(getComputedStyle(a).textDecorationLine) && getComputedStyle(a).borderBottomWidth === '0px') add('1.4.1 link not underlined', a);
  });

  // Target size (2.5.8): 24px, or enough clear space around a smaller target
  const targets = [...document.querySelectorAll('a[href], button, input:not([type=hidden]), select, textarea, summary')].filter((e) => visible(e) && !e.closest('.contact-trap'));
  for (const e of targets) {
    const r = e.getBoundingClientRect();
    if (Math.round(r.width) >= 24 && Math.round(r.height) >= 24) continue;
    if (getComputedStyle(e).display === 'inline' && e.closest('p, li')) continue; // inline in a sentence
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const crowded = targets.some((o) => {
      if (o === e || o.contains(e) || e.contains(o)) return false;
      const q = o.getBoundingClientRect();
      return q.left < cx + 12 && q.right > cx - 12 && q.top < cy + 12 && q.bottom > cy - 12;
    });
    if (crowded) add('2.5.8 target size', e, `${Math.round(r.width)}x${Math.round(r.height)} with another target within 12px`);
  }

  // Reflow (1.4.10)
  if (document.documentElement.scrollWidth > innerWidth + 1) add('1.4.10 reflow', null, `page is ${document.documentElement.scrollWidth}px wide in a ${innerWidth}px window`);
  return out;
}

/* ---- run ------------------------------------------------------------------ */
const PAGES = [
  ['Home', '/'], ['A meme', '/p/vhs-tape-3'], ['Topics', '/tags'], ['A topic', '/tag/vhs'], ['About', '/about'],
  ['Contact', '/contact?post=vhs-tape-3'], ['Privacy', '/privacy'], ['Favorites', '/favorites'], ['Stats', '/admin/stats'], ['Voice rewrites', '/admin/rewrites'], ['Alerts', '/admin/alerts'], ['Duplicates', '/admin/duplicates'], ['Search', '/search?q=vhs'], ['Search (no results)', '/search?q=zeppelin'], ['Not found', '/no-such-page']
];
const browser = await chromium.launch();
const found = new Map(); // rule|element|detail -> { ..., where: Set }
const record = (where, issues) => {
  for (const i of issues) {
    const key = `${i.rule}|${i.el}|${i.text}|${i.detail}`;
    if (!found.has(key)) found.set(key, { ...i, where: new Set() });
    found.get(key).where.add(where);
  }
};
let checks = 0;

for (const scheme of ['light', 'dark']) {
  for (const [name, url] of PAGES) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: scheme });
    const page = await ctx.newPage();
    // A page that breaks the Content Security Policy would work in this audit but not for visitors.
    page.on('console', (m) => {
      if (/Content Security Policy/i.test(m.text())) record(`${name} (${scheme})`, [{ rule: 'Content Security Policy', el: 'page', text: '', detail: m.text().slice(0, 200) }]);
    });
    await page.goto(base + url);
    await page.waitForTimeout(700);
    record(`${name} (${scheme})`, await page.evaluate(auditPage));
    checks++;
    if (scheme === 'light') {
      await page.setViewportSize({ width: 320, height: 700 });
      await page.waitForTimeout(250);
      record(`${name} (phone width)`, (await page.evaluate(auditPage)).filter((i) => /reflow|target size/.test(i.rule)));
      checks++;
      // Text spacing (1.4.12): nothing may be cut off when spacing is loosened.
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.addStyleTag({ content: '*{line-height:1.5 !important;letter-spacing:.12em !important;word-spacing:.16em !important} p{margin-bottom:2em !important}' });
      const clipped = await page.evaluate(() =>
        [...document.querySelectorAll('h1,h2,h3,p,li,a,button,label,span')]
          .filter((e) => !e.closest('.visually-hidden') && !e.classList.contains('visually-hidden') && ['hidden', 'clip'].includes(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 2 && e.clientHeight > 0)
          .map((e) => ({ rule: '1.4.12 text spacing', el: e.tagName.toLowerCase() + '.' + e.className, text: (e.innerText || '').slice(0, 30), detail: 'text is cut off' }))
      );
      record(`${name} (loose text spacing)`, clipped);
      checks++;
    }
    await ctx.close();
  }
}

// Keyboard: every stop must show where focus is, stay on screen, and never trap.
for (const [name, url] of PAGES.filter(([n]) => ['Home', 'A meme', 'Topics', 'About', 'Contact', 'Privacy', 'Stats', 'Alerts', 'Search'].includes(n))) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(base + url);
  await page.waitForTimeout(700);
  // Remember each control's border colour so a focus style made only of a border change counts.
  await page.evaluate(() => document.querySelectorAll('a,button,input,textarea,select,summary,[tabindex]').forEach((e) => (e.__border = getComputedStyle(e).borderTopColor)));
  const issues = [];
  let first = true;
  let stops = 0;
  for (let i = 0; i < 80; i++) {
    await page.keyboard.press('Tab');
    const stop = await page.evaluate(() => {
      const e = document.activeElement;
      if (!e || e === document.body) return null;
      const cs = getComputedStyle(e);
      const r = e.getBoundingClientRect();
      return {
        name: e.tagName.toLowerCase() + (typeof e.className === 'string' && e.className ? '.' + e.className.split(' ')[0] : ''),
        text: (e.innerText || e.getAttribute('aria-label') || '').trim().slice(0, 30),
        marked: (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) || cs.boxShadow !== 'none' || cs.borderTopColor !== e.__border,
        onScreen: r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth,
        skip: e.classList.contains('skip'),
        skipShown: e.getBoundingClientRect().top >= 0
      };
    });
    if (!stop) break;
    stops++;
    if (first && !stop.skip) issues.push({ rule: '2.4.1 skip link', el: stop.name, text: stop.text, detail: 'first Tab stop is not the skip link' });
    if (first && stop.skip && !stop.skipShown) issues.push({ rule: '2.4.7 focus visible', el: 'a.skip', text: '', detail: 'skip link is not shown when focused' });
    first = false;
    if (!stop.marked) issues.push({ rule: '2.4.7 focus visible', el: stop.name, text: stop.text, detail: 'nothing shows where focus is' });
    if (!stop.onScreen) issues.push({ rule: '2.4.7 focus visible', el: stop.name, text: stop.text, detail: 'focus is off screen' });
  }
  if (stops >= 80) issues.push({ rule: '2.1.2 keyboard trap', el: '', text: '', detail: 'Tab never left the page in 80 presses' });
  record(`${name} (keyboard)`, issues);
  checks++;
  await page.close();
}

// Dialogs and the editor
{
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const issues = [];
  await page.goto(`${base}/p/vhs-tape-3`);
  await page.waitForTimeout(700);
  await page.click('[data-edit-post]');
  await page.waitForTimeout(250);
  const inside = await page.evaluate(() => document.querySelector('[data-edit-dialog]').contains(document.activeElement));
  if (!inside) issues.push({ rule: '2.4.3 focus order', el: 'dialog', text: 'Edit this meme', detail: 'focus did not move into the dialog' });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);
  const back = await page.evaluate(() => !document.querySelector('[data-edit-dialog]').open && document.activeElement?.hasAttribute('data-edit-post'));
  if (!back) issues.push({ rule: '2.4.3 focus order', el: 'dialog', text: 'Edit this meme', detail: 'Escape did not close it and return focus to the Edit button' });
  await page.goto(`${base}/about`);
  await page.waitForTimeout(700);
  await page.click('[data-about-edit]');
  await page.waitForTimeout(200);
  record('About editor open', await page.evaluate(auditPage));
  const editor = await page.evaluate(() => {
    const a = document.querySelector('[data-about-area]');
    return a.getAttribute('role') === 'textbox' && a.getAttribute('aria-multiline') === 'true' && !!a.getAttribute('aria-label') && document.querySelector('[data-editor-toolbar]').getAttribute('role') === 'toolbar';
  });
  if (!editor) issues.push({ rule: '4.1.2 editor roles', el: 'about editor', text: '', detail: 'text area or toolbar is missing its role or label' });
  record('Dialogs and editor', issues);
  checks += 3;
  await page.close();
}

await browser.close();
server.close();

/* ---- report --------------------------------------------------------------- */
const failures = [...found.values()].map((f) => ({ ...f, where: [...f.where] }));
if (asJson) console.log(JSON.stringify(failures, null, 2));
else if (!failures.length) console.log(`Accessibility audit: no problems found (${checks} checks across ${PAGES.length} pages, light and dark, desktop and phone width, keyboard).`);
else {
  const byRule = new Map();
  for (const f of failures) byRule.set(f.rule, [...(byRule.get(f.rule) || []), f]);
  console.log(`Accessibility audit: ${failures.length} problem${failures.length === 1 ? '' : 's'} in ${byRule.size} rule${byRule.size === 1 ? '' : 's'}.\n`);
  for (const [rule, items] of [...byRule].sort()) {
    console.log(`WCAG ${rule}`);
    for (const f of items.slice(0, 8)) console.log(`  ${f.el}${f.text ? ` "${f.text}"` : ''}${f.detail ? `: ${f.detail}` : ''}\n    on ${f.where.slice(0, 3).join(', ')}${f.where.length > 3 ? ` and ${f.where.length - 3} more` : ''}`);
    if (items.length > 8) console.log(`  …and ${items.length - 8} more`);
    console.log('');
  }
}
process.exit(failures.length ? 1 : 0);
