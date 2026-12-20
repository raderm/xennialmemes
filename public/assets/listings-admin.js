/* /admin/listings: the on/off switch for The Listings, the next two weeks,
   and the grids waiting for review (fix clues in place, approve for a date or
   as a spare, retire). Talks to /api/site/admin/listings through
   window.xmSite (site.js), which carries the admin's session. */
(() => {
  const root = document.querySelector('[data-ladmin]');
  if (!root) return;
  const $ = (sel, from = root) => from.querySelector(sel);

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === false || v == null) continue;
      if (k === 'text') node.textContent = v;
      else node.setAttribute(k, v === true ? '' : v);
    }
    node.append(...children);
    return node;
  }

  // Game days run midnight to midnight Eastern.
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const dayName = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

  async function api(path, body) {
    const init = body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined;
    const res = await window.xmSite.fetch(path, init);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `The server answered ${res.status}`);
    return data;
  }

  let data = null;
  let loaded = false;

  function flash(text) {
    const p = $('[data-ladmin-flash]');
    p.textContent = text || '';
    p.hidden = !text;
  }

  async function load(note) {
    try {
      data = await api('/admin/listings');
    } catch (err) {
      $('[data-ladmin-msg]').textContent = `Couldn't load the grids: ${err.message}`;
      return;
    }
    $('[data-ladmin-msg]').hidden = true;
    $('[data-ladmin-body]').hidden = false;
    drawSwitch();
    drawSchedule();
    drawLists();
    drawSpecials();
    flash(note);
  }

  /* ---- Specials, for the draft panel's "for" menu ---- */

  function drawSpecials() {
    const select = $('[data-draft-special]');
    const chosen = select.value;
    select.replaceChildren(
      el('option', { value: '' }, 'any day'),
      ...(data.specials || []).map((sp) => el('option', { value: sp.id }, `the ${sp.dayName} special (${dayName(sp.next)})`))
    );
    select.value = chosen;
  }

  /* ---- The switch ---- */

  function drawSwitch() {
    const b = $('[data-switch]');
    b.setAttribute('aria-checked', String(data.enabled));
    $('[data-switch-label]').textContent = data.enabled ? 'On' : 'Off';
    const todayGrid = data.schedule.days[0].listing;
    let note = data.enabled
      ? 'On: The Listings is in the nav and anyone can play. Turning it off hides it again; members keep their streaks.'
      : 'Off: the nav link and sitemap entry are hidden and only admins can open /listings, so you can try grids first.';
    if (!data.enabled && !todayGrid && !data.schedule.spares) note += ' Today has no grid and there are no spares yet: approve one before you turn it on.';
    $('[data-switch-note]').textContent = note;
  }

  $('[data-switch]').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    const turnOn = b.getAttribute('aria-checked') !== 'true';
    b.disabled = true;
    try {
      await api('/admin/listings/switch', { enabled: turnOn });
      await load(turnOn ? 'The Listings is on the air. The nav link shows up within a few minutes, as pages refresh.' : 'The Listings is off the air.');
    } catch (err) {
      flash(`Couldn't flip the switch: ${err.message}`);
    } finally {
      b.disabled = false;
    }
  });

  /* ---- The next two weeks ---- */

  const nextOpenDate = () => data.schedule.days.find((d) => !d.listing)?.date || '';

  function drawSchedule() {
    const { days, spares } = data.schedule;
    const empty = days.filter((d) => !d.listing).length;
    const spareNote =
      spares >= empty
        ? `${spares} spare${spares === 1 ? '' : 's'} ready, enough to cover every open day below.`
        : `${spares} spare${spares === 1 ? '' : 's'} ready for ${empty} open day${empty === 1 ? '' : 's'}. Approve more, or draft a new batch.`;
    $('[data-spares]').textContent = spareNote;
    let sparesLeft = spares;
    $('[data-days]').replaceChildren(
      ...days.map((d) => {
        let what;
        if (d.listing) what = el('a', { href: `#grid-${d.listing.id}` }, d.listing.title);
        else if (sparesLeft > 0) (sparesLeft--, (what = el('span', { class: 'ladmin-muted' }, 'Open: a spare fills it the day before')));
        else what = el('strong', { class: 'ladmin-warn' }, 'Open, and no spare left');
        return el('li', { class: d.listing ? '' : 'is-open' }, el('span', { class: 'ladmin-date' }, d.date === today ? `Today, ${dayName(d.date)}` : dayName(d.date)), what);
      })
    );
  }

  /* ---- Grid cards ---- */

  function miniGrid(solution) {
    const rows = solution.split('/');
    const box = el('div', { class: 'mini-grid', role: 'img', 'aria-label': `Solution: ${rows.join(', ').replace(/#/g, ' black ')}` });
    box.style.setProperty('--n', rows.length);
    for (const row of rows) for (const ch of row) box.append(el('span', { class: ch === '#' ? 'mini-black' : '' }, ch === '#' ? '' : ch));
    return box;
  }

  function card(l) {
    const status = el('p', { class: 'alert-status', role: 'status' });
    const title = el('input', { type: 'text', value: l.title, maxlength: '80', 'aria-label': 'Title' });
    const clueRows = (clues, blurbs = {}, prefix = '') => clues.map((c) => {
      const voice = el('input', { type: 'text', value: c.voice, maxlength: '120', 'aria-label': `${prefix}${c.num} ${c.dir === 'A' ? 'Across' : 'Down'} voice clue` });
      const straight = el('input', { type: 'text', value: c.straight, maxlength: '80', 'aria-label': `${prefix}${c.num} ${c.dir === 'A' ? 'Across' : 'Down'} straight clue` });
      const ours = blurbs[c.answer];
      return {
        c,
        voice,
        straight,
        tr: el(
          'tr',
          {},
          el('th', { scope: 'row' }, `${c.num}${c.dir}`),
          el('td', { class: 'ladmin-answer' }, c.answer, ours ? el('span', { class: 'ladmin-ours', title: ours.partOf ? `Half of ${ours.partOf}, from: ${ours.from}` : `Grid word, from: ${ours.from}` }, ours.partOf ? ` ★ (${ours.partOf})` : ' ★') : ''),
          el('td', {}, voice),
          el('td', {}, straight),
          el('td', { class: 'ladmin-diff' }, String(c.difficulty))
        )
      };
    });
    const rows = clueRows(l.clues, l.blurbs);
    // A special's 3x3 bonus has clues of its own.
    const bonusRows = l.bonus ? clueRows(l.bonus.clues, {}, 'Bonus ') : [];
    const special = l.special ? (data.specials || []).find((sp) => sp.id === l.special.id) : null;
    const clueTable = (list) =>
      el(
        'div',
        { class: 'ladmin-table-wrap' },
        el(
          'table',
          { class: 'ladmin-clues' },
          el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, ''), el('th', { scope: 'col' }, 'Answer'), el('th', { scope: 'col' }, 'Voice clue'), el('th', { scope: 'col' }, 'Straight clue'), el('th', { scope: 'col', title: 'Difficulty, 1-5' }, 'Diff.'))),
          el('tbody', {}, ...list.map((r) => r.tr))
        )
      );

    const run = async (label, body, button) => {
      button.disabled = true;
      status.textContent = 'Saving…';
      try {
        await api(`/admin/listings/${l.id}`, body);
        const name = `“${body.title || l.title}”`;
        const done = {
          Approve: body.air_date ? `${name} is approved for ${dayName(body.air_date)}.` : `${name} is approved as a spare.`,
          'Approve as a spare': `${name} is approved as a spare.`,
          Schedule: body.air_date ? `${name} now airs ${dayName(body.air_date)}.` : `${name} is a spare now.`,
          'Make it a spare': `${name} is a spare now.`,
          'Back to review': `${name} is back in review.`,
          Retire: `${name} is retired.`,
          'Save edits': `Saved your edits to ${name}.`
        };
        await load(done[label] || 'Saved.');
      } catch (err) {
        status.textContent = err.message;
        button.disabled = false;
      }
    };
    const edits = () => {
      const change = {};
      if (title.value.trim() !== l.title) change.title = title.value;
      const clues = rows
        .filter((r) => r.voice.value.trim() !== r.c.voice || r.straight.value.trim() !== r.c.straight)
        .map((r) => ({ num: r.c.num, dir: r.c.dir, voice: r.voice.value, straight: r.straight.value }));
      if (clues.length) change.clues = clues;
      const bonusClues = bonusRows
        .filter((r) => r.voice.value.trim() !== r.c.voice || r.straight.value.trim() !== r.c.straight)
        .map((r) => ({ num: r.c.num, dir: r.c.dir, voice: r.voice.value, straight: r.straight.value }));
      if (bonusClues.length) change.bonusClues = bonusClues;
      return change;
    };

    // A special's grid airs only on its own day.
    const date = el('input', { type: 'date', value: l.air_date || special?.next || nextOpenDate(), min: today, 'aria-label': 'Air date' });
    const save = el('button', { type: 'button', class: 'button-quiet' }, 'Save edits');
    save.addEventListener('click', () => {
      const change = edits();
      if (!Object.keys(change).length) return (status.textContent = 'Nothing has changed.');
      run('Save edits', change, save);
    });
    const actions = [];
    if (l.status === 'proposed') {
      const onDate = el('button', { type: 'button', class: 'button' }, 'Approve for this date');
      onDate.addEventListener('click', () => run('Approve', { ...edits(), status: 'approved', air_date: date.value || null }, onDate));
      const asSpare = el('button', { type: 'button', class: 'button-quiet' }, 'Approve as a spare');
      asSpare.addEventListener('click', () => run('Approve as a spare', { ...edits(), status: 'approved', air_date: null }, asSpare));
      actions.push(el('label', { class: 'ladmin-date-pick' }, 'Air date ', date), onDate);
      if (!special) actions.push(asSpare);
    } else {
      const move = el('button', { type: 'button', class: 'button' }, l.air_date ? 'Move to this date' : 'Schedule for this date');
      move.addEventListener('click', () => run('Schedule', { ...edits(), air_date: date.value || null }, move));
      actions.push(el('label', { class: 'ladmin-date-pick' }, 'Air date ', date), move);
      if (l.air_date && !special) {
        const unschedule = el('button', { type: 'button', class: 'button-quiet' }, 'Make it a spare');
        unschedule.addEventListener('click', () => run('Make it a spare', { air_date: null }, unschedule));
        actions.push(unschedule);
      }
      const back = el('button', { type: 'button', class: 'button-quiet' }, 'Back to review');
      back.addEventListener('click', () => run('Back to review', { status: 'proposed' }, back));
      actions.push(back);
    }
    const retire = el('button', { type: 'button', class: 'link-button ladmin-retire' }, 'Retire this grid');
    retire.addEventListener('click', () => {
      if (!retire.dataset.armed) {
        retire.dataset.armed = '1';
        retire.textContent = 'Click again to retire it';
        return setTimeout(() => {
          delete retire.dataset.armed;
          retire.textContent = 'Retire this grid';
        }, 4000);
      }
      run('Retire', { status: 'retired' }, retire);
    });

    const when = l.status === 'proposed' ? 'Waiting for review' : l.air_date ? `Airs ${l.air_date === today ? 'today' : dayName(l.air_date)}` : 'Spare';
    const notes = (l.notes || '').split('\n').filter(Boolean);
    return el(
      'li',
      { class: 'ladmin-card', id: `grid-${l.id}` },
      el('div', { class: 'ladmin-card-head' }, miniGrid(l.solution), el('div', { class: 'ladmin-card-title' }, el('p', { class: 'ladmin-meta' }, `#${l.id} · ${l.special ? `${l.special.name}, ${l.special.dayName} only · ` : ''}${when}`), title)),
      notes.length ? el('ul', { class: 'ladmin-notes', 'aria-label': 'Check notes' }, ...notes.map((n) => el('li', {}, n))) : '',
      (l.status === 'proposed' ? (x) => x : (x) => el('details', { class: 'ladmin-clue-box' }, el('summary', {}, 'Clues'), x))(clueTable(rows)),
      l.bonus
        ? el(
            'details',
            { class: 'ladmin-bonus', open: l.status === 'proposed' ? '' : null },
            el('summary', {}, `${l.special?.bonusName || 'Bonus'}: the 3x3 bonus`),
            el('div', { class: 'ladmin-card-head' }, miniGrid(l.bonus.solution)),
            clueTable(bonusRows)
          )
        : '',
      Object.keys(l.blurbs).length
        ? el('details', { class: 'ladmin-blurbs' }, el('summary', {}, 'Blurbs for the end card'), el('ul', {}, ...Object.entries(l.blurbs).map(([w, b]) => el('li', {}, el('strong', {}, w), ` (${b.from}): ${b.blurb}`))))
        : '',
      el('div', { class: 'form-row ladmin-actions' }, ...actions, save, retire),
      status
    );
  }

  function drawLists() {
    const proposed = data.listings.filter((l) => l.status === 'proposed');
    const approved = data.listings.filter((l) => l.status === 'approved');
    $('[data-proposed-count]').textContent = proposed.length ? String(proposed.length) : '';
    $('[data-proposed-count]').hidden = !proposed.length;
    $('[data-proposed-empty]').hidden = !!proposed.length;
    $('[data-approved-empty]').hidden = !!approved.length;
    $('[data-proposed]').replaceChildren(...proposed.map(card));
    $('[data-approved]').replaceChildren(...approved.map(card));
  }

  /* ---- Drafting new grids: fill here, clue on the server ---- */

  const wordLists = {};

  function parseCsv(text) {
    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') (field += '"'), i++;
        else if (ch === '"') quoted = false;
        else field += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',') row.push(field), (field = '');
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(field), rows.push(row), (row = []), (field = '');
      } else field += ch;
    }
    if (field || row.length) row.push(field), rows.push(row);
    const [head, ...body] = rows.filter((r) => r.length > 1 || r[0]);
    return body.map((r) => Object.fromEntries(head.map((k, i) => [k, r[i] ?? ''])));
  }

  /* For a special, its theme words stand in for our grid words. Plain holiday words
     (kind "everyday": SLED, NOG) are glue in the main grid, where the three theme
     words must be references; in the 3x3 bonus any theme word counts. */
  async function loadWordLists(special = '') {
    if (wordLists[special]) return wordLists[special];
    const { grid, everyday } = await api(`/admin/listings/words${special ? `?special=${encodeURIComponent(special)}` : ''}`);
    const theme = parseCsv(grid).filter((r) => r.sampled === 'yes');
    const every = parseCsv(everyday).map((r) => ({ entry: r.entry, quality: Number(r.quality) }));
    const ours = (r) => ({ entry: r.entry, quality: Number(r.quality), ours: true, from: r.from, note: r.note || '', partOf: r.part_of || '' });
    wordLists[special] = {
      main: [...theme.map((r) => (special && r.kind === 'everyday' ? { entry: r.entry, quality: 5 } : ours(r))), ...every],
      bonus: special ? [...theme.map(ours), ...every] : null
    };
    return wordLists[special];
  }

  const wordOut = (w) => ({ word: w.word, ours: w.ours, from: w.from, note: w.note, partOf: w.partOf, quality: w.quality });

  const nextFrame = () => new Promise((resolve) => setTimeout(resolve, 30));

  $('[data-draft]').addEventListener('click', async (e) => {
    const button = e.currentTarget;
    const count = Number($('[data-draft-count]').value) || 3;
    const special = $('[data-draft-special]').value;
    const progress = $('[data-draft-progress]');
    const say = (text) => (progress.textContent = text);
    button.disabled = true;
    const made = [];
    const problems = [];
    try {
      say('Loading the word lists…');
      const lists = await loadWordLists(special);
      const [{ buildLexicon, bestFills, rng }, { patternsFor }] = await Promise.all([import('/assets/listings/fill.js'), import('/assets/listings/patterns.js')]);
      const used = new Set(data.usedWords || []);
      const random = rng(Date.now() % 1e9);
      for (let i = 1; i <= count; i++) {
        say(`Filling grid ${i} of ${count}…`);
        await nextFrame();
        // A special's words are only for its day, so the daily grids' used words don't apply.
        const lexicon = buildLexicon(lists.main, { exclude: special ? [] : [...used] });
        const [best] = bestFills(lexicon, { patterns: patternsFor(5), random, attempts: 15, keep: 1 });
        if (!best) {
          problems.push(`Grid ${i}: no fill found.`);
          continue;
        }
        if (!special) for (const w of best.words) if (w.ours) used.add(w.word);
        // The special's 3x3 bonus, with none of the main grid's words.
        let bonus = null;
        if (special) {
          const [b] = bestFills(buildLexicon(lists.bonus, { exclude: best.words.map((w) => w.word) }), { patterns: [['...', '...', '...']], random, attempts: 15, keep: 1, minOurs: 1 });
          if (!b) {
            problems.push(`Grid ${i}: no bonus fill found.`);
            continue;
          }
          bonus = { pattern: b.pattern, rows: b.rows, words: b.words.map(wordOut) };
        }
        say(`Writing clues for grid ${i} of ${count}…`);
        try {
          const saved = await api('/admin/listings/draft', {
            pattern: best.pattern,
            rows: best.rows,
            words: best.words.map(wordOut),
            ...(special ? { special, bonus } : {})
          });
          made.push(saved);
        } catch (err) {
          problems.push(`Grid ${i}: ${err.message}`);
        }
      }
    } catch (err) {
      problems.push(err.message);
    } finally {
      button.disabled = false;
    }
    say(problems.join(' '));
    await load(made.length ? `Drafted ${made.length} new grid${made.length === 1 ? '' : 's'}: ${made.map((m) => `“${m.title}”`).join(', ')}. They're waiting for review below.` : '');
  });

  /* ---- Start when we know who's here (site.js sends xm:me) ---- */

  document.addEventListener('xm:me', (e) => {
    const me = e.detail;
    const msg = $('[data-ladmin-msg]');
    if (!me?.isAdmin) {
      msg.hidden = false;
      $('[data-ladmin-body]').hidden = true;
      msg.textContent = me ? 'This page is for admins.' : 'Log in as an admin to review grids.';
      return;
    }
    if (!loaded) {
      loaded = true;
      load();
    }
  });
})();
