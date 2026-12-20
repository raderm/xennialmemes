/* The Listings strip on the homepage.

   The server draws it in its "not played yet" state; the homepage is cached for
   everyone, so this script switches it from what the game saved in this browser
   (localStorage "xm-listings:<date>", written by /assets/listings.js):
     partway through  "9 of 21 squares in, clock paused at 2:41" + Pick up where you left off
     solved           "Solved in 3:12" + See the lineup, and for a guest, Log in to save your win
     solved, member   adds the streak and this week's squares from /api/site/listings/me
   A guest who logs in here gets the win saved, as on the game page. */
(() => {
  const strip = document.querySelector('[data-lstrip]');
  if (!strip) return;
  const $ = (sel) => strip.querySelector(sel);

  // The game day runs midnight to midnight in New York. A page cached from yesterday hides the strip.
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  if (strip.dataset.date !== date) {
    strip.hidden = true;
    return;
  }

  const KEY = `xm-listings:${date}`;
  const pattern = strip.dataset.pattern.split('/');
  const whites = pattern.join('').split('').filter((ch) => ch !== '#').length;
  const fmt = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

  function load() {
    try {
      return JSON.parse(localStorage.getItem(KEY) || 'null');
    } catch {
      return null;
    }
  }
  function store(game) {
    try {
      localStorage.setItem(KEY, JSON.stringify(game));
    } catch {
      // Private browsing: the win is saved on the server either way.
    }
  }

  async function api(path, body) {
    const init = body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined;
    const call = window.xmSite?.fetch || ((p, i) => fetch(`/api/site${p}`, i));
    const res = await call(path, init);
    if (!res.ok) throw new Error(`The server answered ${res.status}`);
    return res.json();
  }

  const game = load();
  const filled = game ? Object.keys(game.letters || {}).filter((k) => game.letters[k]).length : 0;

  function sub(text) {
    const dot = document.createElement('span');
    dot.setAttribute('aria-hidden', 'true');
    dot.textContent = '· ';
    $('[data-lstrip-sub]').replaceChildren(dot, text);
  }

  function partway() {
    strip.classList.add('is-partway');
    for (const k of Object.keys(game.letters)) if (game.letters[k]) strip.querySelector(`[data-cell="${k}"]`)?.classList.add('is-filled');
    sub(`${filled} of ${whites} squares in, clock paused at ${fmt(game.seconds || 0)}`);
    $('[data-lstrip-play]').textContent = 'Pick up where you left off';
  }

  function done() {
    strip.classList.add('is-done');
    // Solved: a check in place of the grid. Gave up: the grid stays.
    // (SVG elements have no .hidden property, so set the attribute.)
    $('[data-lstrip-grid]').toggleAttribute('hidden', game.result === 'solved');
    $('[data-lstrip-check]').toggleAttribute('hidden', game.result !== 'solved');
    const hints = (game.straight?.length || 0) + (game.checks || 0) + (game.rewinds || 0) + (game.ejects || 0);
    const head = game.result === 'solved' ? `Solved in ${fmt(game.seconds || 0)}` : `Gave up at ${fmt(game.seconds || 0)}`;
    $('[data-lstrip-head]').textContent = head;
    strip.dataset.head = head;
    sub(`${game.result === 'solved' && !hints ? 'no hints · ' : ''}next grid at midnight Eastern`);
    $('[data-lstrip-play]').hidden = true;
    const lineup = $('[data-lstrip-lineup]');
    lineup.hidden = false;
    // A special's bonus not opened yet: point at it instead of the lineup.
    if (strip.dataset.bonus && game.result === 'solved' && !game.bonus?.solved) {
      lineup.textContent = `Open your ${strip.dataset.bonus.toLowerCase()}`;
      lineup.href = '/listings#bonus';
    }
  }

  // The rows the game page would send: letters, blanks as spaces, '#' for black squares.
  const gridRows = () => pattern.map((row, r) => [...row].map((ch, c) => (ch === '#' ? '#' : game.letters[`${r},${c}`] || ' ')).join(''));
  const stats = () => ({ seconds: game.seconds || 0, straight: game.straight?.length || 0, checks: game.checks || 0, rewinds: game.rewinds || 0, ejects: game.ejects || 0 });

  let busy = false;
  async function member() {
    if (!game?.result) return;
    const me = window.xmSite?.me?.();
    const login = $('[data-lstrip-login]');
    const week = $('[data-lstrip-week]');
    if (!me) {
      login.hidden = game.result !== 'solved' || !window.xmSite?.loginAvailable?.();
      week.hidden = true;
      $('[data-lstrip-head]').textContent = strip.dataset.head;
      return;
    }
    login.hidden = true;
    if (busy) return;
    busy = true;
    try {
      if (!game.saved) {
        // Played as a guest, logged in since: send the finished grid again so the win counts.
        await api('/listings/finish', { date, grid: game.result === 'solved' ? gridRows() : [], stats: stats(), giveUp: game.result !== 'solved', resend: true });
        game.saved = true;
        store(game);
      }
      const s = await api('/listings/me');
      if (s.streak > 0) $('[data-lstrip-head]').textContent = `${strip.dataset.head} · ${s.streak}-day streak`;
      const asDay = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'narrow', timeZone: 'UTC' });
      week.innerHTML = s.week
        .map((d) => {
          const kind = d.date === date && d.result === 'solved' ? 'today' : d.result === 'solved' ? 'solved' : d.result ? 'gave-up' : 'missed';
          return `<span class="lstrip-day"><span class="lstrip-box week-${kind}"></span><span>${asDay(d.date)}</span></span>`;
        })
        .join('');
      const solvedDays = s.week.filter((d) => d.result === 'solved').length;
      week.setAttribute('aria-label', `Solved ${solvedDays} of the last 7 days`);
      week.hidden = false;
    } catch {
      week.hidden = true;
    } finally {
      busy = false;
    }
  }

  if (game?.result) done();
  else if (filled) partway();
  $('[data-lstrip-login]').addEventListener('click', () => window.xmSite?.promptLogin());
  document.addEventListener('xm:me', member);
  member();
})();
