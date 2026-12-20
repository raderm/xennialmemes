/* The Listings: the daily Xennial mini crossword (/listings).

   The page is a shell. This script asks /api/site/listings/grid for the grid
   for the player's own date (the answers stay on the server), keeps progress
   in localStorage, and asks the server to check a word, reveal a square or a
   word, and check the finished grid. Members' wins are saved by the server;
   a guest who logs in after solving has the win saved then.

   Talks to the API through window.xmSite (site.js) so a member's session goes
   along; falls back to plain fetch when login isn't available. */
(() => {
  const root = document.querySelector('[data-listings]');
  if (!root) return;
  const $ = (sel) => root.querySelector(sel);
  const $$ = (sel) => [...root.querySelectorAll(sel)];

  /* ---- The player's day and saved progress -------------------------------- */

  const pad = (n) => String(n).padStart(2, '0');
  // The game day runs midnight to midnight in New York, wherever the player is.
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const asDay = (d, opts) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { ...opts, timeZone: 'UTC' });
  const dayLabel = asDay(date, { weekday: 'long', month: 'short', day: 'numeric' });
  const shortDay = asDay(date, { weekday: 'short', month: 'short', day: 'numeric' }).replace(',', '');
  const KEY = `xm-listings:${date}`;

  function load() {
    try {
      return JSON.parse(localStorage.getItem(KEY) || 'null');
    } catch {
      return null;
    }
  }
  function save() {
    try {
      localStorage.setItem(KEY, JSON.stringify(game));
    } catch {
      // Private browsing or full storage: progress just won't survive a reload.
    }
  }

  const game = Object.assign(
    {
      letters: {}, // "r,c" -> letter
      wrong: [], // cells checked and wrong
      revealed: [], // cells the server revealed
      straight: [], // "num,dir" with the straight clue swapped in
      straightText: {},
      seconds: 0,
      checks: 0,
      rewinds: 0,
      ejects: 0,
      result: null, // null | 'solved' | 'gave_up'
      saved: false, // recorded for a member
      end: null // the end card from the server
    },
    load() || {}
  );

  /* ---- API ------------------------------------------------------------------ */

  async function api(path, body) {
    const init = body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined;
    const call = window.xmSite?.fetch || ((p, i) => fetch(`/api/site${p}`, i));
    const res = await call(path, init);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || `The server answered ${res.status}`), { status: res.status, off: !!data.off });
    return data;
  }

  /* ---- The grid's shape ------------------------------------------------------- */

  let puzzle = null; // from the API: { title, size, pattern, clues: [{ num, dir, length, clue }] }
  let slots = []; // [{ num, dir, cells: [[r, c]], clue }]
  let cur = { r: 0, c: 0, dir: 'A' };
  const isWhite = (r, c) => puzzle && r >= 0 && c >= 0 && r < puzzle.size && c < puzzle.size && puzzle.pattern[r][c] === '.';
  const key = (r, c) => `${r},${c}`;

  function buildSlots() {
    const n = puzzle.size;
    const starts = [];
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (!isWhite(r, c)) continue;
        const a = !isWhite(r, c - 1) && isWhite(r, c + 1);
        const d = !isWhite(r - 1, c) && isWhite(r + 1, c);
        if (a || d) starts.push({ r, c, a, d });
      }
    }
    const out = [];
    starts.forEach((s, i) => {
      for (const [dir, ok, dr, dc] of [['A', s.a, 0, 1], ['D', s.d, 1, 0]]) {
        if (!ok) continue;
        const cells = [];
        for (let r = s.r, c = s.c; isWhite(r, c); r += dr, c += dc) cells.push([r, c]);
        const clue = puzzle.clues.find((x) => x.num === i + 1 && x.dir === dir);
        out.push({ num: i + 1, dir, cells, clue: clue ? clue.clue : '' });
      }
    });
    return out;
  }

  const slotAt = (r, c, dir) => slots.find((s) => s.dir === dir && s.cells.some(([y, x]) => y === r && x === c));
  const currentSlot = () => slotAt(cur.r, cur.c, cur.dir) || slotAt(cur.r, cur.c, cur.dir === 'A' ? 'D' : 'A');
  const numberAt = (r, c) => slots.find((s) => s.cells[0][0] === r && s.cells[0][1] === c)?.num || '';
  const slotLabel = (s) => `${s.num} ${s.dir === 'A' ? 'Across' : 'Down'}`;
  const clueText = (s) => (game.straight.includes(`${s.num},${s.dir}`) ? game.straightText[`${s.num},${s.dir}`] : s.clue);

  /* ---- Drawing ------------------------------------------------------------------ */

  const gridEl = $('[data-grid]');
  const SLASH =
    '<svg class="cell-slash" aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none"><line x1="3" y1="97" x2="97" y2="3" vector-effect="non-scaling-stroke"></line></svg>';

  function drawGrid() {
    const n = puzzle.size;
    gridEl.style.setProperty('--n', n);
    gridEl.innerHTML = '';
    for (let r = 0; r < n; r++) {
      const row = document.createElement('div');
      row.className = 'grid-row';
      row.setAttribute('role', 'row');
      for (let c = 0; c < n; c++) {
        const cell = document.createElement('div');
        cell.setAttribute('role', 'gridcell');
        cell.id = `cell-${r}-${c}`;
        cell.dataset.r = r;
        cell.dataset.c = c;
        if (!isWhite(r, c)) {
          cell.className = 'cell cell-black';
          cell.setAttribute('aria-label', 'Black square');
        } else {
          cell.className = 'cell';
          const num = numberAt(r, c);
          cell.innerHTML = `${num ? `<span class="cell-num" aria-hidden="true">${num}</span>` : ''}<span class="cell-letter"></span>`;
        }
        row.appendChild(cell);
      }
      gridEl.appendChild(row);
    }
  }

  function paint() {
    const slot = currentSlot();
    const inWord = new Set(slot ? slot.cells.map(([r, c]) => key(r, c)) : []);
    for (const cell of gridEl.querySelectorAll('.cell:not(.cell-black)')) {
      const r = Number(cell.dataset.r);
      const c = Number(cell.dataset.c);
      const k = key(r, c);
      const letter = game.letters[k] || '';
      cell.querySelector('.cell-letter').textContent = letter;
      cell.classList.toggle('is-word', inWord.has(k));
      cell.classList.toggle('is-cursor', r === cur.r && c === cur.c);
      cell.classList.toggle('is-revealed', game.revealed.includes(k));
      const wrong = game.wrong.includes(k);
      cell.classList.toggle('is-wrong', wrong);
      const slash = cell.querySelector('.cell-slash');
      if (wrong && !slash) cell.insertAdjacentHTML('beforeend', SLASH);
      if (!wrong && slash) slash.remove();
      const num = numberAt(r, c);
      cell.setAttribute(
        'aria-label',
        `${num ? `${num}, ` : ''}${letter || 'blank'}${wrong ? ', checked wrong' : ''}${game.revealed.includes(k) ? ', revealed' : ''}`
      );
    }
    gridEl.setAttribute('aria-activedescendant', `cell-${cur.r}-${cur.c}`);
    if (slot) {
      $('[data-clue-bar-num]').textContent = `${slot.num} ${slot.dir === 'A' ? 'ACROSS' : 'DOWN'}`;
      $('[data-clue-bar-text]').textContent = clueText(slot);
      $('[data-hints-for]').textContent = slotLabel(slot);
    }
    for (const li of $$('[data-clue]')) {
      const s = slots.find((x) => `${x.num},${x.dir}` === li.dataset.clue);
      li.classList.toggle('is-current', s === slot);
      li.querySelector('.clue-text').textContent = clueText(s);
      li.classList.toggle('is-straight', game.straight.includes(li.dataset.clue));
    }
    const used = [];
    if (game.straight.length) used.push(`${game.straight.length} straight`);
    if (game.checks) used.push(`${game.checks} tracking`);
    if (game.rewinds) used.push(`${game.rewinds} rewind${game.rewinds === 1 ? '' : 's'}`);
    if (game.ejects) used.push(`${game.ejects} eject${game.ejects === 1 ? '' : 's'}`);
    $('[data-hints-used]').textContent = used.length
      ? `Hints used so far: ${used.join(', ')}. They show up in your share text, and that's the whole penalty.`
      : "Hints show up in your share text, and that's the whole penalty.";
    $('[data-hint="straight"]').disabled = !slot || game.straight.includes(`${slot.num},${slot.dir}`);
  }

  function drawClues() {
    for (const dir of ['A', 'D']) {
      const ol = $(`[data-clues="${dir}"]`);
      ol.innerHTML = '';
      for (const s of slots.filter((x) => x.dir === dir)) {
        const li = document.createElement('li');
        li.dataset.clue = `${s.num},${s.dir}`;
        li.innerHTML = `<button type="button" class="clue"><span class="clue-num">${s.num}</span><span class="clue-text"></span></button>`;
        li.querySelector('button').addEventListener('click', () => {
          const [r, c] = s.cells.find(([y, x]) => !game.letters[key(y, x)]) || s.cells[0];
          cur = { r, c, dir: s.dir };
          paint();
          announce();
          gridEl.focus({ preventScroll: true });
        });
        ol.appendChild(li);
      }
    }
  }

  const announcer = $('[data-listings-announce]');
  function announce() {
    const s = currentSlot();
    if (!s) return;
    const letters = s.cells.map(([r, c]) => game.letters[key(r, c)] || 'blank').join(', ');
    announcer.textContent = `${slotLabel(s)}, ${s.cells.length} letters: ${letters}. ${clueText(s)}`;
  }

  /* ---- Typing and moving --------------------------------------------------------- */

  function move(dr, dc) {
    let { r, c } = cur;
    do {
      r += dr;
      c += dc;
    } while (r >= 0 && c >= 0 && r < puzzle.size && c < puzzle.size && !isWhite(r, c));
    if (isWhite(r, c)) cur = { ...cur, r, c };
  }

  function stepInWord(delta) {
    const s = currentSlot();
    const i = s.cells.findIndex(([r, c]) => r === cur.r && c === cur.c);
    const next = s.cells[i + delta];
    if (next) [cur.r, cur.c] = next;
    return !!next;
  }

  function nextClue(delta) {
    const s = currentSlot();
    const i = slots.indexOf(s);
    const n = slots[(i + delta + slots.length) % slots.length];
    const [r, c] = n.cells.find(([y, x]) => !game.letters[key(y, x)]) || n.cells[0];
    cur = { r, c, dir: n.dir };
  }

  function typeLetter(ch) {
    if (game.result || paused) return;
    const k = key(cur.r, cur.c);
    if (game.revealed.includes(k)) {
      stepInWord(1);
    } else {
      game.letters[k] = ch;
      game.wrong = game.wrong.filter((x) => x !== k);
      // Move on to the next empty square in the word, else just the next square.
      const s = currentSlot();
      const i = s.cells.findIndex(([r, c]) => r === cur.r && c === cur.c);
      const empty = s.cells.slice(i + 1).find(([r, c]) => !game.letters[key(r, c)]);
      if (empty) [cur.r, cur.c] = empty;
      else stepInWord(1);
    }
    save();
    paint();
    maybeFinish();
  }

  function backspace() {
    if (game.result || paused) return;
    const k = key(cur.r, cur.c);
    if (game.letters[k] && !game.revealed.includes(k)) {
      delete game.letters[k];
      game.wrong = game.wrong.filter((x) => x !== k);
    } else if (stepInWord(-1)) {
      const k2 = key(cur.r, cur.c);
      if (!game.revealed.includes(k2)) {
        delete game.letters[k2];
        game.wrong = game.wrong.filter((x) => x !== k2);
      }
    }
    save();
    paint();
  }

  gridEl.addEventListener('keydown', (e) => {
    if (!puzzle || e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key;
    if (/^[a-z]$/i.test(k)) typeLetter(k.toUpperCase());
    else if (k === 'Backspace' || k === 'Delete') backspace();
    else if (k === 'ArrowRight' || k === 'ArrowLeft') {
      if (cur.dir !== 'A') cur.dir = 'A';
      else move(0, k === 'ArrowRight' ? 1 : -1);
    } else if (k === 'ArrowDown' || k === 'ArrowUp') {
      if (cur.dir !== 'D') cur.dir = 'D';
      else move(k === 'ArrowDown' ? 1 : -1, 0);
    } else if (k === ' ') cur.dir = cur.dir === 'A' ? 'D' : 'A';
    else if (k === 'Tab') nextClue(e.shiftKey ? -1 : 1);
    else if (k === 'Enter') nextClue(1);
    else return;
    e.preventDefault();
    paint();
    if (k.length > 1 || k === ' ') announce();
  });

  gridEl.addEventListener('click', (e) => {
    const cell = e.target.closest('.cell:not(.cell-black)');
    if (!cell) return;
    const r = Number(cell.dataset.r);
    const c = Number(cell.dataset.c);
    if (r === cur.r && c === cur.c) cur.dir = cur.dir === 'A' ? 'D' : 'A';
    else cur = { ...cur, r, c };
    if (!slotAt(cur.r, cur.c, cur.dir)) cur.dir = cur.dir === 'A' ? 'D' : 'A';
    gridEl.focus({ preventScroll: true });
    paint();
    announce();
  });

  for (const b of $$('[data-key]')) {
    b.addEventListener('click', () => {
      if (b.dataset.key === 'Backspace') backspace();
      else typeLetter(b.dataset.key);
    });
  }

  /* ---- Hints ------------------------------------------------------------------------ */

  const status = $('[data-listings-status]');
  function say(text) {
    status.textContent = text || '';
    status.hidden = !text;
  }

  async function hint(name) {
    const s = currentSlot();
    if (!s || game.result || paused) return;
    say('');
    try {
      if (name === 'straight') {
        const { clue } = await api(`/listings/straight?date=${date}&num=${s.num}&dir=${s.dir}`);
        game.straight.push(`${s.num},${s.dir}`);
        game.straightText[`${s.num},${s.dir}`] = clue;
      } else if (name === 'tracking') {
        const letters = s.cells.map(([r, c]) => game.letters[key(r, c)] || ' ').join('');
        const { wrong } = await api('/listings/check', { date, num: s.num, dir: s.dir, letters });
        game.checks++;
        const cells = wrong.map((i) => key(...s.cells[i]));
        game.wrong = [...new Set([...game.wrong, ...cells])];
        say(cells.length ? `${cells.length} square${cells.length === 1 ? '' : 's'} in ${slotLabel(s)} ${cells.length === 1 ? 'is' : 'are'} off.` : `Nothing wrong in ${slotLabel(s)} so far.`);
      } else if (name === 'rewind') {
        // The square under the cursor, unless it's already right there; then the first empty or wrong one.
        let i = s.cells.findIndex(([r, c]) => r === cur.r && c === cur.c);
        const fixed = (j) => game.revealed.includes(key(...s.cells[j]));
        if (i < 0 || fixed(i)) i = s.cells.findIndex(([r, c], j) => !fixed(j) && (!game.letters[key(r, c)] || game.wrong.includes(key(r, c))));
        if (i < 0) return say('Every square in this word is already filled in.');
        const { letter } = await api('/listings/reveal', { date, num: s.num, dir: s.dir, index: i });
        const k = key(...s.cells[i]);
        game.letters[k] = letter;
        game.revealed.push(k);
        game.wrong = game.wrong.filter((x) => x !== k);
        game.rewinds++;
      } else if (name === 'eject') {
        const { letters } = await api('/listings/reveal', { date, num: s.num, dir: s.dir });
        s.cells.forEach(([r, c], i) => {
          const k = key(r, c);
          game.letters[k] = letters[i];
          if (!game.revealed.includes(k)) game.revealed.push(k);
          game.wrong = game.wrong.filter((x) => x !== k);
        });
        game.ejects++;
      }
      save();
      paint();
      announce();
      maybeFinish();
    } catch (err) {
      say(`That hint didn't load: ${err.message}`);
    }
  }
  for (const b of $$('[data-hint]')) b.addEventListener('click', () => hint(b.dataset.hint));

  /* ---- The clock ------------------------------------------------------------------------ */

  let paused = false;
  let ticking = null;
  const timeEl = $('[data-listings-time]');
  const fmt = (s) => `${Math.floor(s / 60)}:${pad(s % 60)}`;
  function tick() {
    if (!paused && !game.result && document.visibilityState === 'visible') {
      game.seconds++;
      timeEl.textContent = fmt(game.seconds);
      if (game.seconds % 5 === 0) save();
    }
  }
  function setPaused(p) {
    paused = p;
    $('[data-grid-paused]').hidden = !p;
    gridEl.classList.toggle('is-paused', p);
    const b = $('[data-listings-pause]');
    b.textContent = p ? 'Resume' : 'Pause';
    b.setAttribute('aria-pressed', String(p));
    if (!p) gridEl.focus({ preventScroll: true });
    save();
  }
  $('[data-listings-pause]').addEventListener('click', () => setPaused(!paused));
  $('[data-listings-resume]').addEventListener('click', () => setPaused(false));

  /* ---- Finishing ------------------------------------------------------------------------- */

  const allFilled = () => slots.every((s) => s.cells.every(([r, c]) => game.letters[key(r, c)]));
  const gridRows = () =>
    puzzle.pattern.map((row, r) => [...row].map((ch, c) => (ch === '#' ? '#' : game.letters[key(r, c)] || ' ')).join(''));
  const stats = () => ({ seconds: game.seconds, straight: game.straight.length, checks: game.checks, rewinds: game.rewinds, ejects: game.ejects });

  let finishing = false;
  async function maybeFinish(giveUp = false) {
    if (game.result || finishing || (!giveUp && !allFilled())) return;
    finishing = true;
    try {
      const res = await api('/listings/finish', { date, grid: gridRows(), stats: stats(), giveUp });
      if (!res.solved && !giveUp) {
        say(`Not quite: ${res.wrong} square${res.wrong === 1 ? ' is' : 's are'} off. Adjust the tracking to find ${res.wrong === 1 ? 'it' : 'them'}.`);
        return;
      }
      game.result = res.solved ? 'solved' : 'gave_up';
      game.end = { solution: res.solution, gridWords: res.gridWords };
      game.saved = !!window.xmSite?.me?.();
      if (!res.solved) res.solution.forEach((row, r) => [...row].forEach((ch, c) => ch !== '#' && (game.letters[key(r, c)] = ch)));
      save();
      showEnd(true);
    } catch (err) {
      say(`Couldn't check the grid: ${err.message}`);
    } finally {
      finishing = false;
    }
  }

  const giveup = $('[data-listings-giveup]');
  giveup.addEventListener('click', () => {
    if (giveup.dataset.armed) return maybeFinish(true);
    giveup.dataset.armed = '1';
    giveup.textContent = 'Sure? Click again to see every answer';
    setTimeout(() => {
      delete giveup.dataset.armed;
      giveup.textContent = 'Reveal the whole grid';
    }, 5000);
  });

  function shareText() {
    const hints = `${game.straight.length} straight, ${game.checks} tracking, ${game.rewinds} rewind${game.rewinds === 1 ? '' : 's'}, ${game.ejects} eject${game.ejects === 1 ? '' : 's'}`;
    const name = puzzle.special ? `The Listings · ${puzzle.special.name}` : 'The Listings';
    const line1 = game.result === 'solved' ? `${name} · ${shortDay} · ${fmt(game.seconds)}` : `${name} · ${shortDay} · gave up at ${fmt(game.seconds)}`;
    const bonus = puzzle.special && game.bonus?.solved ? `\n${puzzle.special.bonusName}: ${game.bonus.gaveUp ? 'opened early' : 'stuffed'}` : '';
    return `${line1}\n${hints}${bonus}\n${location.host}/listings`;
  }

  function showEnd(focus) {
    clearInterval(ticking);
    $('[data-listings-play]').hidden = true;
    $('[data-listings-clock]').hidden = true;
    say('');
    const end = $('[data-listings-end]');
    end.hidden = false;
    $('[data-end-title]').textContent = game.result === 'solved' ? puzzle.special?.endTitle || 'Solved. Be kind, rewind.' : 'Here are the answers.';
    // The small solved grid.
    const mini = $('[data-end-grid]');
    mini.style.setProperty('--n', puzzle.size);
    mini.setAttribute('aria-label', `The solved grid: ${game.end.solution.map((r) => r.replace(/#/g, ' black ')).join(', ')}`);
    mini.innerHTML = game.end.solution
      .map((row) => [...row].map((ch) => `<span class="${ch === '#' ? 'mini-black' : ''}">${ch === '#' ? '' : ch}</span>`).join(''))
      .join('');
    $('[data-end-time]').textContent = fmt(game.seconds);
    $('[data-end-hints]').textContent = `${game.straight.length} straight clue${game.straight.length === 1 ? '' : 's'}, ${game.checks} tracking, ${game.rewinds} rewind${game.rewinds === 1 ? '' : 's'}, ${game.ejects} eject${game.ejects === 1 ? '' : 's'}`;
    $('[data-share-text]').textContent = shareText();
    const native = $('[data-share-native]');
    native.hidden = !navigator.share;
    // Tonight's lineup: our grid words, with where to find memes about them.
    const words = game.end.gridWords || [];
    $('[data-lineup]').hidden = !words.length;
    $('[data-lineup-list]').innerHTML = '';
    for (const w of words) {
      const li = document.createElement('li');
      li.innerHTML = '<div class="lineup-head"><span class="lineup-word"></span></div><p></p>';
      li.querySelector('.lineup-word').textContent = w.partOf ? `${w.answer} (${w.partOf})` : w.answer;
      // Only where the site has memes about it (the server checks).
      if (w.link) {
        const a = document.createElement('a');
        a.href = w.link;
        a.textContent = 'Memes about it';
        li.querySelector('.lineup-head').appendChild(a);
      }
      li.querySelector('p').textContent = w.blurb;
      $('[data-lineup-list]').appendChild(li);
    }
    renderSave();
    if (puzzle.bonus) showBonus();
    if (focus) $('[data-end-title]').focus();
  }

  /* ---- A special's bonus grid (the stocking stuffer) ----------------------------------
     A 3x3 under the end card, one input per square. No hint ladder: check the whole
     thing, or ask for the answers. Progress lives in the same saved game (game.bonus). */

  let bonus = null; // { pattern, clues } from the API
  async function showBonus() {
    const box = $('[data-bonus]');
    try {
      bonus = bonus || (await api(`/listings/bonus?date=${date}`));
    } catch {
      return; // No bonus after all: the end card stands alone.
    }
    game.bonus = Object.assign({ letters: {}, solved: false, gaveUp: false, wrong: [] }, game.bonus || {});
    const sp = puzzle.special || {};
    $('[data-bonus-title]').textContent = sp.bonusName || 'Bonus';
    $('[data-bonus-intro]').textContent = sp.bonusIntro || 'A small bonus grid.';
    const n = bonus.pattern.length;
    const grid = $('[data-bonus-grid]');
    grid.style.setProperty('--n', n);
    grid.replaceChildren();
    const inputs = [];
    bonus.pattern.forEach((row, r) =>
      [...row].forEach((ch, c) => {
        if (ch === '#') {
          const black = document.createElement('span');
          black.className = 'bonus-black';
          grid.append(black);
          return;
        }
        const input = document.createElement('input');
        Object.assign(input, { type: 'text', autocomplete: 'off', spellcheck: false, value: game.bonus.letters[key(r, c)] || '' });
        // Typing into a filled square replaces its letter.
        input.addEventListener('focus', () => input.select());
        input.setAttribute('autocapitalize', 'characters');
        input.setAttribute('aria-label', `Row ${r + 1}, square ${c + 1}`);
        input.dataset.cell = key(r, c);
        input.addEventListener('input', () => {
          input.value = input.value.replace(/[^a-z]/gi, '').slice(-1).toUpperCase();
          game.bonus.letters[key(r, c)] = input.value;
          game.bonus.wrong = game.bonus.wrong.filter((k) => k !== key(r, c));
          input.classList.remove('is-wrong');
          save();
          // Move along the row, then down to the next one.
          if (input.value) inputs[inputs.indexOf(input) + 1]?.focus();
        });
        input.addEventListener('keydown', (e) => {
          const i = inputs.indexOf(input);
          if (e.key === 'Backspace' && !input.value) inputs[i - 1]?.focus();
          if (e.key === 'ArrowRight') inputs[i + 1]?.focus();
          if (e.key === 'ArrowLeft') inputs[i - 1]?.focus();
          if (e.key === 'ArrowDown') inputs[i + n]?.focus();
          if (e.key === 'ArrowUp') inputs[i - n]?.focus();
        });
        inputs.push(input);
        grid.append(input);
      })
    );
    for (const dir of ['A', 'D']) {
      $(`[data-bonus-clues="${dir}"]`).replaceChildren(
        ...bonus.clues
          .filter((c) => c.dir === dir)
          .map((c) => {
            const li = document.createElement('li');
            li.value = c.num;
            li.textContent = c.clue;
            return li;
          })
      );
    }
    const paintBonus = () => {
      const done = game.bonus.solved || game.bonus.gaveUp;
      for (const input of inputs) {
        input.classList.toggle('is-wrong', game.bonus.wrong.includes(input.dataset.cell));
        input.readOnly = done;
      }
      $('[data-bonus-check]').hidden = done;
      $('[data-bonus-giveup]').hidden = done;
      box.classList.toggle('is-done', done);
      $('[data-bonus-status]').textContent = game.bonus.solved ? sp.bonusDone || 'Solved.' : game.bonus.gaveUp ? 'Here it is, unwrapped.' : '';
    };
    const send = async (giveUp) => {
      const rows = bonus.pattern.map((row, r) => [...row].map((ch, c) => (ch === '#' ? '#' : game.bonus.letters[key(r, c)] || ' ')).join(''));
      try {
        const res = await api('/listings/bonus', { date, grid: rows, giveUp });
        if (res.solution) {
          res.solution.forEach((row, r) => [...row].forEach((ch, c) => ch !== '#' && (game.bonus.letters[key(r, c)] = ch)));
          inputs.forEach((input) => (input.value = game.bonus.letters[input.dataset.cell] || ''));
        }
        game.bonus.solved = res.solved || giveUp;
        game.bonus.gaveUp = giveUp && !res.solved;
        game.bonus.wrong = res.solved || giveUp ? [] : res.wrong.map(([r, c]) => key(r, c));
        save();
        paintBonus();
        $('[data-share-text]').textContent = shareText();
        if (!res.solved && !giveUp) {
          const filled = inputs.every((i) => i.value);
          $('[data-bonus-status]').textContent = res.wrong.length
            ? `${res.wrong.length} square${res.wrong.length === 1 ? ' is' : 's are'} ${filled ? 'wrong' : 'wrong or empty'}.`
            : '';
        }
      } catch (err) {
        $('[data-bonus-status]').textContent = `Couldn't check it: ${err.message}`;
      }
    };
    $('[data-bonus-check]').onclick = () => send(false);
    const giveUpButton = $('[data-bonus-giveup]');
    giveUpButton.onclick = () => {
      if (!giveUpButton.dataset.armed) {
        giveUpButton.dataset.armed = '1';
        giveUpButton.textContent = 'Sure? Click again';
        return setTimeout(() => {
          delete giveUpButton.dataset.armed;
          giveUpButton.textContent = 'Show me the answers';
        }, 4000);
      }
      send(true);
    };
    paintBonus();
    box.hidden = false;
    if (location.hash === '#bonus') box.scrollIntoView({ block: 'start' });
  }

  $('[data-share-copy]').addEventListener('click', async (e) => {
    try {
      await navigator.clipboard.writeText(shareText());
      e.target.textContent = 'Copied';
    } catch {
      e.target.textContent = 'Select the text to copy it';
    }
    setTimeout(() => (e.target.textContent = 'Copy'), 2500);
  });
  $('[data-share-native]').addEventListener('click', () => navigator.share({ text: shareText() }).catch(() => {}));
  $('[data-end-login]').addEventListener('click', () => window.xmSite?.promptLogin());

  /* ---- Saving a win: the login box or the streak panel ---------------------------------- */

  async function renderSave() {
    if (!game.result) return;
    const me = window.xmSite?.me?.();
    const saveBox = $('[data-end-save]');
    const streakBox = $('[data-end-streak]');
    if (!me) {
      streakBox.hidden = true;
      saveBox.hidden = game.result !== 'solved' || !window.xmSite?.loginAvailable?.();
      return;
    }
    saveBox.hidden = true;
    try {
      if (!game.saved) {
        // Solved as a guest, logged in since: send the finished grid again to record it.
        await api('/listings/finish', { date, grid: game.result === 'solved' ? gridRows() : [], stats: stats(), giveUp: game.result !== 'solved', resend: true });
        game.saved = true;
        save();
      }
      const s = await api('/listings/me');
      $('[data-streak-title]').textContent = s.streak === 1 ? '1-day streak' : `${s.streak}-day streak`;
      const week = $('[data-week]');
      week.innerHTML = s.week
        .map((d) => {
          const day = asDay(d.date, { weekday: 'narrow' });
          const kind = d.date === date && d.result === 'solved' ? 'today' : d.result === 'solved' ? 'solved' : d.result ? 'gave-up' : 'missed';
          return `<div class="week-day"><span class="week-box week-${kind}"></span><span>${day}</span></div>`;
        })
        .join('');
      const solvedDays = s.week.filter((d) => d.result === 'solved').length;
      week.setAttribute('aria-label', `Solved ${solvedDays} of the last 7 days`);
      $('[data-streak-totals]').textContent = `${s.solved} grid${s.solved === 1 ? '' : 's'} solved since you started. Best streak: ${s.best} day${s.best === 1 ? '' : 's'}.`;
      streakBox.hidden = false;
    } catch {
      streakBox.hidden = true;
    }
  }
  document.addEventListener('xm:me', () => {
    if (game.result) renderSave();
  });

  /* ---- Start ------------------------------------------------------------------------------- */

  $('[data-listings-date]').textContent = `The Listings · ${dayLabel}`;
  // A special edition says so once the grid is in (see start()).
  let waitingForAdmin = false;
  async function start() {
    try {
      puzzle = await api(`/listings/grid?date=${date}`);
    } catch (err) {
      say(err.off ? 'The Listings is off the air for now.' : err.status === 404 ? "Today's grid isn't on the air yet. Check back soon." : `The grid didn't load: ${err.message}`);
      // Off the air, admins can still play: try again once an admin's login is in.
      if (err.off && !waitingForAdmin) {
        waitingForAdmin = true;
        document.addEventListener('xm:me', (e) => {
          if (e.detail?.isAdmin && !puzzle) start();
        });
      }
      return;
    }
    if (waitingForAdmin) say('Off the air: only admins can see this grid.');
    $('[data-listings-title]').textContent = puzzle.title;
    if (puzzle.special) {
      $('[data-listings-date]').textContent = `The Listings · ${puzzle.special.name} · ${dayLabel}`;
      root.classList.add('is-special');
      const dek = $('.listings-dek');
      if (dek) dek.textContent = `${puzzle.special.tagline} Same grid for everyone, new at midnight Eastern.`;
    }
    document.title = `${puzzle.title}: The Listings | Xennial Memes`;
    slots = buildSlots();
    const first = slots[0];
    cur = { r: first.cells[0][0], c: first.cells[0][1], dir: first.dir };
    drawGrid();
    drawClues();
    if (!waitingForAdmin) say('');
    if (game.result && game.end) {
      showEnd(false);
      return;
    }
    $('[data-listings-play]').hidden = false;
    $('[data-listings-clock]').hidden = false;
    timeEl.textContent = fmt(game.seconds);
    paint();
    // On a touch screen, bring the puzzle (not the site header) into view.
    if (matchMedia('(pointer: coarse)').matches) root.scrollIntoView({ block: 'start' });
    ticking = setInterval(tick, 1000);
    document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && save());
  }
  start();
})();
