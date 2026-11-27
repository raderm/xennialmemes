/* xennialmemes.com browser code: mosaic layout, infinite scroll, login, favorites, comments. */
(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const page = document.body.dataset.page;

  /* ---- Mosaic ----------------------------------------------------------
     Tiles are placed shortest-column-first so the grid stays balanced and
     tiles added by infinite scroll never reshuffle the ones above them. */

  const MIN_COLUMN = 230;

  function tileRatio(tile) {
    const img = tile.querySelector('img');
    const w = Number(img?.getAttribute('width')) || 1;
    const h = Number(img?.getAttribute('height')) || 1;
    return h / w;
  }

  function createMosaic(container) {
    const tiles = $$('.tile', container);
    let columns = [];
    let heights = [];

    function columnCount() {
      const width = container.clientWidth || window.innerWidth;
      return Math.max(2, Math.min(6, Math.floor(width / MIN_COLUMN)));
    }

    function place(tile) {
      let shortest = 0;
      for (let i = 1; i < heights.length; i++) if (heights[i] < heights[shortest] - 0.01) shortest = i;
      columns[shortest].appendChild(tile);
      /* Caption (title and topic) is roughly a quarter of a column wide in height. */
      heights[shortest] += tileRatio(tile) + (tile.querySelector('.tile-title') ? 0.28 : 0.04);
    }

    function layout() {
      const count = columnCount();
      if (count === columns.length) return;
      container.classList.add('is-js');
      container.replaceChildren();
      columns = Array.from({ length: count }, () => {
        const col = document.createElement('div');
        col.className = 'mosaic-col';
        container.appendChild(col);
        return col;
      });
      heights = new Array(count).fill(0);
      tiles.forEach(place);
    }

    function add(newTiles) {
      newTiles.forEach((tile) => {
        tiles.push(tile);
        place(tile);
      });
    }

    function clear() {
      tiles.length = 0;
      columns = [];
      layout();
    }

    layout();
    let timer;
    window.addEventListener('resize', () => {
      clearTimeout(timer);
      timer = setTimeout(layout, 120);
    });
    return { add, clear };
  }

  function tilesFromHtml(html) {
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    return $$('.tile', tpl.content);
  }

  function infiniteScroll(container, mosaic) {
    const more = $('[data-load-more]');
    if (!more || !container.dataset.feed) return;
    let next = container.dataset.next;
    let loading = false;

    async function load() {
      if (loading || !next) return;
      loading = true;
      more.textContent = 'Loading…';
      try {
        const url = new URL(container.dataset.feed, location.origin);
        url.searchParams.set('before', next);
        const res = await fetch(url);
        if (!res.ok) throw new Error(String(res.status));
        const body = await res.json();
        mosaic.add(tilesFromHtml(body.html));
        next = body.next ? String(body.next) : '';
      } catch {
        more.textContent = 'Couldn’t load more. Try again';
        loading = false;
        return;
      }
      loading = false;
      if (next) {
        more.textContent = 'Show more memes';
        more.href = `?before=${next}`;
      } else {
        more.closest('.more')?.remove();
        observer.disconnect();
      }
    }

    more.addEventListener('click', (event) => {
      event.preventDefault();
      load();
    });
    const observer = new IntersectionObserver((entries) => entries.some((x) => x.isIntersecting) && load(), {
      rootMargin: '1200px 0px'
    });
    observer.observe(more);
  }

  const mosaicEl = $('.mosaic[data-feed]');
  if (mosaicEl) infiniteScroll(mosaicEl, createMosaic(mosaicEl));
  // Other server-rendered grids (More like this) get the same balanced layout.
  $$('.mosaic:not([data-feed]):not([data-favorites-grid])').forEach((el) => el.children.length && createMosaic(el));

  /* ---- Topics filter ---------------------------------------------------- */

  const filter = $('[data-topic-filter]');
  if (filter) {
    const items = $$('[data-topic]');
    const groups = $$('.topic-group');
    const count = $('[data-topic-count]');
    filter.addEventListener('input', () => {
      const q = filter.value.trim().toLowerCase();
      let shown = 0;
      items.forEach((li) => {
        const hit = !q || li.dataset.topic.includes(q);
        li.hidden = !hit;
        if (hit) shown++;
      });
      groups.forEach((g) => (g.hidden = !g.querySelector('[data-topic]:not([hidden])')));
      count.textContent = q ? (shown ? `${shown} topic${shown === 1 ? '' : 's'}` : 'No topics match. Try a shorter word.') : '';
    });
  }

  /* ---- Accounts ----------------------------------------------------------
     @engine9/id logs the visitor in with delegate; engine9 core's
     /api/auth/login turns that into a session, which id.core.fetch sends
     with every /api/site call. */

  const cfg = window.XM || {};
  const state = { me: null, id: null, widget: null };

  function siteFetch(path, init) {
    return state.id.core.fetch(`/site${path}`, init);
  }

  /** One line under the masthead for login and account problems; empty hides it. */
  function accountMsg(text) {
    const el = $('[data-account-msg]');
    if (!el) return;
    el.textContent = text || '';
    el.hidden = !text;
  }

  /** Turns the Identity Token into a core session. Returns an error message, or null. */
  async function coreLogin() {
    try {
      const result = await state.id.core.login();
      if (result && result.ok === false) return result.error || 'the server refused the login';
      return null;
    } catch (err) {
      return err?.message || String(err);
    }
  }

  async function refreshMe({ retryLogin = true } = {}) {
    if (!state.id || !state.id.getIdentity()) {
      state.me = null;
      accountMsg('');
      return render();
    }
    let res = await siteFetch('/me');
    let loginError = null;
    if (res.status === 401 && retryLogin) {
      // The Identity Token is still good but the core session lapsed: renew it.
      loginError = await coreLogin();
      res = await siteFetch('/me');
    }
    if (res.ok) {
      state.me = await res.json();
      accountMsg(state.me.adminNote || '');
    } else {
      state.me = null;
      const body = await res.json().catch(() => ({}));
      const why = body.error || `the site answered ${res.status}`;
      accountMsg(`You're signed in, but the site couldn't start your session: ${loginError || why}. Favorites and comments won't work until this is fixed. Try logging out and back in.`);
      console.warn('xennialmemes: session problem', { status: res.status, body, loginError });
    }
    render();
  }

  function promptLogin() {
    if (state.widget?.open) state.widget.open();
    else $('[data-e9-login-widget] button, [data-e9-login-widget]')?.click();
  }

  function render() {
    const me = state.me;
    $$('.nav-favs').forEach((a) => (a.hidden = !me));
    $$('[data-admin-badge]').forEach((b) => (b.hidden = !me?.isAdmin));
    if (page === 'post') renderPost(me);
    if (page === 'favorites') renderFavorites(me);
    if (page === 'rewrites') renderRewrites(me);
  }

  /* ---- Post page ---------------------------------------------------------- */

  const article = $('.post[data-post-id]');
  const postId = article ? Number(article.dataset.postId) : null;

  function renderPost(me) {
    const fav = $('[data-fav]');
    const on = !!me && me.favorites.includes(postId);
    fav.setAttribute('aria-pressed', String(on));
    $('[data-fav-label]').textContent = on ? 'Favorited' : 'Favorite';
    $('[data-comment-form]').hidden = !me;
    $('[data-comment-gate]').hidden = !!me;
    $('[data-handle]').textContent = me?.handle || 'you';
    $$('.admin-only').forEach((el) => (el.hidden = !me?.isAdmin));
    if (me) markComments();
    else $$('[data-delete-comment]').forEach((b) => (b.hidden = true));
  }

  async function markComments() {
    const res = await siteFetch(`/comments?post_id=${postId}`);
    if (!res.ok) return;
    const { comments } = await res.json();
    const mine = new Set(comments.filter((c) => c.mine).map((c) => String(c.id)));
    $$('.comment').forEach((li) => {
      const button = $('[data-delete-comment]', li);
      if (button) button.hidden = !(mine.has(li.dataset.commentId) || state.me?.isAdmin);
    });
  }

  function commentHtml(c) {
    const li = document.createElement('li');
    li.className = 'comment';
    li.dataset.commentId = c.id;
    const meta = document.createElement('p');
    meta.className = 'comment-meta';
    const who = document.createElement('strong');
    who.textContent = c.handle;
    const when = document.createElement('time');
    when.dateTime = c.created_at;
    when.textContent = 'just now';
    meta.append(who, ' ', when);
    const body = document.createElement('p');
    body.className = 'comment-body';
    body.textContent = c.body;
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'link-button';
    del.dataset.deleteComment = '';
    del.textContent = 'Delete';
    li.append(meta, body, del);
    return li;
  }

  function askForHandle() {
    const dialog = $('[data-handle-dialog]');
    const form = $('[data-handle-form]');
    const input = $('#handle-input');
    const msg = $('[data-handle-msg]');
    msg.textContent = '';
    const suggested = (state.id.getIdentity()?.fields?.display_name || '').split(/\s+/)[0] || '';
    input.value = suggested.replace(/[^A-Za-z0-9_]/g, '').slice(0, 24);
    dialog.showModal();
    input.focus();
    return new Promise((resolve) => {
      const done = (value) => {
        form.removeEventListener('submit', onSubmit);
        $('[data-handle-cancel]').removeEventListener('click', onCancel);
        dialog.close();
        resolve(value);
      };
      const onCancel = () => done(null);
      const onSubmit = async (event) => {
        event.preventDefault();
        const res = await siteFetch('/profile', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ handle: input.value.trim() })
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          msg.textContent = body.error || 'Could not save that handle.';
          return;
        }
        state.me.handle = body.handle;
        $('[data-handle]').textContent = body.handle;
        done(body.handle);
      };
      form.addEventListener('submit', onSubmit);
      $('[data-handle-cancel]').addEventListener('click', onCancel);
    });
  }

  if (article) {
    $('[data-fav]').addEventListener('click', async () => {
      if (!state.me) return promptLogin();
      const res = await siteFetch('/favorites', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ post_id: postId })
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        $('[data-post-msg]').textContent = `Couldn't save that favorite: ${body.error || `error ${res.status}`}`;
        return;
      }
      $('[data-post-msg]').textContent = '';
      const { favorited, count } = await res.json();
      state.me.favorites = favorited
        ? [...state.me.favorites, postId]
        : state.me.favorites.filter((x) => x !== postId);
      $('[data-fav-count]').textContent = count;
      renderPost(state.me);
    });

    // On phones, the system share sheet reaches every app (Bluesky, Messages, …).
    const nativeShare = $('[data-native-share]');
    if (nativeShare && navigator.share && matchMedia('(pointer: coarse)').matches) {
      nativeShare.hidden = false;
      nativeShare.addEventListener('click', async () => {
        try {
          await navigator.share({ title: document.title, url: location.href.split('?')[0] });
        } catch {
          // Closing the share sheet rejects; nothing to do.
        }
      });
    }

    $('[data-share]').addEventListener('click', async (event) => {
      const button = event.currentTarget;
      try {
        await navigator.clipboard.writeText(location.href.split('?')[0]);
        button.textContent = 'Link copied';
      } catch {
        button.textContent = 'Copy failed';
      }
    });

    $('[data-edit-post]')?.addEventListener('click', async () => {
      const dialog = $('[data-edit-dialog]');
      const form = $('[data-edit-form]');
      const msg = $('[data-edit-msg]');
      msg.textContent = 'Loading…';
      const res = await siteFetch(`/admin/posts/${postId}`);
      const post = await res.json().catch(() => ({}));
      if (!res.ok) {
        $('[data-post-msg]').textContent = `Couldn't open the editor: ${post.error || `error ${res.status}`}`;
        return;
      }
      msg.textContent = '';
      form.elements.title.value = post.title || '';
      form.elements.description.value = post.description || '';
      form.elements.alt_text.value = post.alt_text || '';
      form.elements.tags.value = (post.tags || []).map((t) => t.label || t.slug).join(', ');
      dialog.showModal();
      form.elements.title.focus();
    });

    $('[data-edit-cancel]')?.addEventListener('click', () => $('[data-edit-dialog]').close());

    $('[data-edit-form]')?.addEventListener('submit', async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const msg = $('[data-edit-msg]');
      const button = form.querySelector('button[type=submit]');
      button.disabled = true;
      msg.textContent = 'Saving…';
      try {
        const res = await siteFetch(`/admin/posts/${postId}/edit`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: form.elements.title.value,
            description: form.elements.description.value,
            alt_text: form.elements.alt_text.value,
            tags: form.elements.tags.value.split(',').map((t) => t.trim()).filter(Boolean)
          })
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          msg.textContent = body.error || `Couldn't save (error ${res.status}).`;
          return;
        }
        msg.textContent = 'Saved.';
        location.reload();
      } finally {
        button.disabled = false;
      }
    });

    $('[data-hide-post]')?.addEventListener('click', async (event) => {
      const button = event.currentTarget;
      if (!confirm('Hide this meme from the site? You can bring it back from the admin API.')) return;
      const res = await siteFetch(`/admin/posts/${postId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'hidden' })
      });
      button.textContent = res.ok ? 'Hidden' : 'Could not hide';
    });

    $('[data-comment-form]').addEventListener('submit', async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const msg = $('[data-comment-msg]');
      const textarea = form.elements.body;
      if (!state.me) return promptLogin();
      if (!state.me.handle && !(await askForHandle())) return;
      const button = form.querySelector('button[type=submit]');
      button.disabled = true;
      msg.textContent = '';
      try {
        const res = await siteFetch('/comments', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ post_id: postId, body: textarea.value })
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          msg.textContent = body.error || 'Could not post that comment.';
          return;
        }
        $('[data-no-comments]')?.remove();
        $('[data-comments]').appendChild(commentHtml(body.comment));
        textarea.value = '';
        msg.textContent = 'Posted.';
      } finally {
        button.disabled = false;
      }
    });

    $('[data-comments]').addEventListener('click', async (event) => {
      const button = event.target.closest('[data-delete-comment]');
      if (!button) return;
      const li = button.closest('.comment');
      if (!confirm('Delete this comment?')) return;
      const res = await siteFetch(`/comments/${li.dataset.commentId}`, { method: 'DELETE' });
      if (res.ok) li.remove();
    });
  }

  /* ---- Favorites page ---------------------------------------------------- */

  let favMosaic = null;
  async function renderFavorites(me) {
    const msg = $('[data-favorites-msg]');
    const grid = $('[data-favorites-grid]');
    if (!me) {
      msg.hidden = false;
      msg.textContent = 'Log in to see the memes you’ve saved.';
      grid.hidden = true;
      return;
    }
    const res = await siteFetch('/favorites');
    const body = res.ok ? await res.json() : { html: '', count: 0 };
    if (!body.count) {
      msg.hidden = false;
      msg.textContent = 'Nothing saved yet. Open any meme and press Favorite to keep it here.';
      grid.hidden = true;
      return;
    }
    msg.hidden = true;
    grid.hidden = false;
    if (!favMosaic) favMosaic = createMosaic(grid);
    favMosaic.clear();
    favMosaic.add(tilesFromHtml(body.html));
  }

  /* ---- Voice rewrites (admin) ------------------------------------------- */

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

  let rewritesLoaded = false;
  async function renderRewrites(me) {
    const msg = $('[data-rewrites-msg]');
    if (!me?.isAdmin) {
      msg.hidden = false;
      msg.textContent = me ? 'This page is for admins.' : 'Log in as an admin to review rewrites.';
      $('[data-rewrites-bar]').hidden = true;
      $('[data-rewrites-form]').hidden = true;
      return;
    }
    if (!rewritesLoaded) {
      rewritesLoaded = true;
      wireRewrites();
    }
    await loadRewrites();
  }

  function showCounts(c) {
    const parts = [`${c.proposed} to review`, `${c.remaining} not started`, `${c.applied} applied`];
    if (c.skipped) parts.push(`${c.skipped} skipped`);
    if (c.manual) parts.push(`${c.manual} hand-edited (left alone)`);
    if (c.failed) parts.push(`${c.failed} failed`);
    $('[data-rewrites-counts]').textContent = parts.join(' · ');
    $('[data-rewrites-retry]').hidden = !c.failed;
    const manual = $('[data-rewrites-manual]');
    manual.hidden = !c.manual;
    manual.textContent = `Re-review hand-edited (${c.manual})`;
    $('[data-rewrites-generate]').disabled = !c.remaining;
  }

  async function loadRewrites(note) {
    const msg = $('[data-rewrites-msg]');
    const res = await siteFetch('/admin/rewrites');
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      msg.hidden = false;
      msg.textContent = body.error || `Couldn't load rewrites (error ${res.status}).`;
      return;
    }
    $('[data-rewrites-bar]').hidden = false;
    showCounts(body.counts);
    const failures = $('[data-rewrites-failures]');
    const failed = body.failures || [];
    failures.hidden = !failed.length;
    $('ul', failures).replaceChildren(
      ...failed.map((f) => el('li', {}, el('a', { href: `/p/${f.slug}`, target: '_blank', text: f.title }), `: ${f.error || 'no reason recorded'}`))
    );
    const list = $('[data-rewrites-list]');
    list.replaceChildren(
      ...body.proposals.map((p) =>
        el(
          'li',
          { class: 'rewrite', 'data-post': p.post_id },
          el('a', { href: `/p/${p.slug}`, class: 'rewrite-thumb', target: '_blank' }, el('img', { src: `/i/${p.thumb_key || p.image_key}`, alt: p.alt_text, loading: 'lazy' })),
          el(
            'div',
            { class: 'rewrite-body' },
            el('label', { class: 'rewrite-check' }, el('input', { type: 'checkbox', checked: true, 'data-apply': true }), ' Apply'),
            el('p', { class: 'rewrite-old' }, el('strong', { text: 'Now: ' }), `${p.title} — ${p.description || ''}`),
            el('label', { text: 'New title' }),
            el('input', { type: 'text', value: p.new_title, maxlength: 120, 'data-field': 'title' }),
            el('label', { text: 'New description' }),
            el('textarea', { rows: 2, maxlength: 300, 'data-field': 'description' }, p.new_description || '')
          )
        )
      )
    );
    $('[data-rewrites-form]').hidden = !body.proposals.length;
    msg.hidden = !!body.proposals.length && !note;
    msg.textContent =
      note ||
      (body.counts.remaining
        ? 'Nothing waiting for review. Press "Propose 5 more" to have Claude rewrite the next batch.'
        : 'All done: every meme has been reviewed.');
  }

  function wireRewrites() {
    const generate = async (mode) => {
      const button = $('[data-rewrites-generate]');
      button.disabled = true;
      button.textContent = 'Asking Claude…';
      const extra = mode === 'retry' ? '&retry_failed=1' : mode === 'manual' ? '&manual=1' : '';
      try {
        const res = await siteFetch(`/admin/rewrites/generate?limit=5${extra}`, { method: 'POST' });
        const body = await res.json().catch(() => ({}));
        const note = !res.ok
          ? body.error || `Couldn't propose rewrites (error ${res.status}).`
          : body.failed?.length
            ? `${body.failed.length} failed: ${body.failed[0].error}`
            : '';
        await loadRewrites(note);
      } finally {
        button.textContent = 'Propose 5 more';
      }
    };
    $('[data-rewrites-generate]').addEventListener('click', () => generate(''));
    $('[data-rewrites-retry]').addEventListener('click', () => generate('retry'));
    $('[data-rewrites-manual]').addEventListener('click', () => generate('manual'));

    const decide = async (which) => {
      const apply = [];
      const skip = [];
      for (const li of $$('[data-rewrites-list] .rewrite')) {
        const id = Number(li.dataset.post);
        if (li.querySelector('[data-apply]').checked) {
          if (which === 'apply')
            apply.push({
              post_id: id,
              title: li.querySelector('[data-field=title]').value,
              description: li.querySelector('[data-field=description]').value
            });
        } else if (which === 'skip') skip.push(id);
      }
      if (!apply.length && !skip.length) return;
      const res = await siteFetch('/admin/rewrites/decide', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apply, skip })
      });
      const body = await res.json().catch(() => ({}));
      await loadRewrites(
        res.ok
          ? `${body.applied ? `Applied ${body.applied}. ` : ''}${body.skipped ? `Skipped ${body.skipped}.` : ''}`.trim()
          : body.error || `Couldn't save (error ${res.status}).`
      );
    };
    $('[data-rewrites-form]').addEventListener('submit', (event) => {
      event.preventDefault();
      decide('apply');
    });
    $('[data-rewrites-skip]').addEventListener('click', () => decide('skip'));
  }

  /* ---- Start login ------------------------------------------------------- */

  if (!window.engine9Id || !cfg.publicKey) {
    // Login is unavailable (library blocked or site not set up yet). Browsing still works.
    $$('[data-comment-gate] p').forEach((p) => (p.textContent = 'Comments and favorites need login, which is not available right now.'));
    render();
    return;
  }

  state.id = window.engine9Id.mount({ core: { apiUrl: '/api', publicApiKey: cfg.publicKey } });
  state.widget = window.engine9Id.loginWidget({
    id: state.id,
    siteName: cfg.siteName,
    labels: { login: 'Log in' },
    async onLogin() {
      const loginError = await coreLogin();
      await refreshMe({ retryLogin: false });
      if (loginError && !state.me) {
        accountMsg(`You're signed in, but the site couldn't start your session: ${loginError}. Favorites and comments won't work until this is fixed.`);
      }
      return undefined; // let the widget show what delegate shared
    },
    onLogout() {
      state.me = null;
      accountMsg('');
      render();
    }
  });
  Promise.resolve(state.id.ready)
    .then(() => refreshMe())
    .catch((err) => {
      accountMsg(`Login couldn't start: ${err?.message || err}`);
      render();
    });
})();
