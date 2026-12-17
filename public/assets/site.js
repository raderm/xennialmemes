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
      /* Caption (the title) is roughly a fifth of a column wide in height. */
      heights[shortest] += tileRatio(tile) + (tile.querySelector('.tile-title') ? 0.2 : 0.04);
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

  // Page settings arrive as a JSON block, not a script, so the Content Security Policy can forbid inline scripts.
  const cfg = (() => {
    try {
      return JSON.parse(document.getElementById('xm-config')?.textContent || '{}');
    } catch {
      return {};
    }
  })();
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

  // For page scripts loaded after this one (The Listings: /assets/listings.js): call the
  // site API with the member's session when there is one, open the login, and hear about
  // logins and logouts through the xm:me event.
  window.xmSite = {
    fetch: (path, init) => (state.id ? siteFetch(path, init) : fetch(`/api/site${path}`, init)),
    me: () => state.me,
    promptLogin,
    loginAvailable: () => !!state.id
  };

  /** /admin/... without the page cookie: once /me confirms an admin (and has set the cookie), load the real page. */
  const gateMark = (value) => {
    try {
      if (value === undefined) return sessionStorage.getItem('xm-gate-reload');
      if (value === null) sessionStorage.removeItem('xm-gate-reload');
      else sessionStorage.setItem('xm-gate-reload', value);
    } catch {
      return null; // storage blocked: at worst one extra reload is skipped
    }
    return null;
  };
  if (page !== 'admin-gate') gateMark(null);
  function renderAdminGate(me) {
    const note = $('[data-admin-gate-note]');
    if (me?.isAdmin) {
      // Reload once; if the cookie still didn't stick, say so instead of looping.
      if (gateMark() === location.pathname) {
        gateMark(null);
        if (note) note.textContent = "You're an admin, but the browser didn't keep the admin page cookie. Check that cookies are allowed for this site, then reload.";
        return;
      }
      gateMark(location.pathname);
      location.reload();
    } else if (me && note) {
      note.textContent = "This account isn't an admin.";
    }
  }

  function render() {
    const me = state.me;
    $$('.nav-favs').forEach((a) => (a.hidden = !me));
    $$('[data-admin-badge]').forEach((b) => (b.hidden = !me?.isAdmin));
    if (page === 'post') renderPost(me);
    if (page === 'favorites') renderFavorites(me);
    if (page === 'rewrites') renderRewrites(me);
    if (page === 'sources') renderSources(me);
    if (page === 'stats') renderStats(me);
    if (page === 'alerts') renderAlerts(me);
    if (page === 'duplicates') renderDuplicates(me);
    else if (me?.isAdmin) loadAlertCount();
    if (page === 'about') renderAbout(me);
    if (page === 'admin-gate') renderAdminGate(me);
    document.dispatchEvent(new CustomEvent('xm:me', { detail: me }));
  }

  /** About page: an admin edits the page in place, with a small formatting toolbar. */
  function initAbout() {
    const view = $('[data-about-body]');
    const editor = $('[data-about-editor]');
    const area = $('[data-about-area]');
    const empty = $('[data-about-empty]');
    const msg = $('[data-about-msg]');
    const editButton = $('[data-about-edit]');
    const linkRow = $('[data-link-row]');
    const linkInput = $('#about-link');
    let saved = null; // the selection to turn into a link while the address box has focus
    if (!view || !editor || !area || !editButton) return;

    const setEditing = (on) => {
      editor.hidden = !on;
      view.hidden = on;
      editButton.hidden = on || !state.me?.isAdmin;
      empty.hidden = on || !!view.innerHTML.trim();
    };

    editButton.addEventListener('click', () => {
      area.innerHTML = view.innerHTML.trim() || '<p><br></p>';
      msg.textContent = '';
      setEditing(true);
      try {
        document.execCommand('defaultParagraphSeparator', false, 'p');
      } catch {
        // Older browsers keep their own default; the server cleans either.
      }
      area.focus();
    });
    $('[data-about-cancel]').addEventListener('click', () => setEditing(false));

    // Pasted text arrives as plain text so no styles or markup from other pages sneak in.
    area.addEventListener('paste', (event) => {
      event.preventDefault();
      document.execCommand('insertText', false, (event.clipboardData || window.clipboardData).getData('text/plain'));
    });

    const toolbar = $('[data-editor-toolbar]');
    // mousedown would steal the selection from the text before the command runs.
    toolbar.addEventListener('mousedown', (event) => event.target.closest('button') && event.preventDefault());
    toolbar.addEventListener('click', (event) => {
      const cmd = event.target.closest('button')?.dataset.cmd;
      if (!cmd) return;
      area.focus();
      if (cmd === 'link') {
        const sel = getSelection();
        saved = sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
        linkRow.hidden = false;
        linkInput.value = '';
        linkInput.focus();
      } else if (cmd.startsWith('block:')) {
        document.execCommand('formatBlock', false, cmd.slice(6));
      } else {
        document.execCommand(cmd);
      }
    });

    const closeLink = () => {
      linkRow.hidden = true;
      area.focus();
    };
    $('[data-link-cancel]').addEventListener('click', closeLink);
    linkRow.addEventListener('submit', (event) => {
      event.preventDefault();
      const url = linkInput.value.trim();
      if (!/^https?:\/\//i.test(url)) {
        msg.textContent = 'Links start with https://';
        return;
      }
      msg.textContent = '';
      area.focus();
      const sel = getSelection();
      sel.removeAllRanges();
      if (saved) sel.addRange(saved);
      document.execCommand('createLink', false, url);
      closeLink();
    });

    $('[data-about-save]').addEventListener('click', async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      msg.textContent = 'Saving…';
      try {
        const res = await siteFetch('/admin/pages/about', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ html: area.innerHTML })
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `The site answered ${res.status}.`);
        view.innerHTML = body.html;
        editButton.textContent = body.html ? 'Edit this page' : 'Write this page';
        setEditing(false);
      } catch (err) {
        msg.textContent = `Couldn't save: ${err.message}`;
      }
      button.disabled = false;
    });
  }

  let aboutReady = false;
  function renderAbout(me) {
    $$('.admin-only').forEach((el) => (el.hidden = !me?.isAdmin || !!$('[data-about-editor]:not([hidden])')));
    if (!aboutReady) {
      aboutReady = true;
      initAbout();
    }
  }

  if (page === 'contact') initContact();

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

    // Count share-button presses (no cookie, no third party; see /admin/stats).
    const ping = (channel) => {
      try {
        navigator.sendBeacon('/api/site/track/share', new Blob([JSON.stringify({ channel, path: location.pathname })], { type: 'application/json' }));
      } catch {
        // Stats are optional.
      }
    };
    $('[data-bsky-share]')?.addEventListener('click', () => ping('bluesky'));
    $('[data-reddit-share]')?.addEventListener('click', () => ping('reddit'));

    // On phones, the system share sheet reaches every app (Bluesky, Messages, …).
    const nativeShare = $('[data-native-share]');
    if (nativeShare && navigator.share && matchMedia('(pointer: coarse)').matches) {
      nativeShare.hidden = false;
      nativeShare.addEventListener('click', async () => {
        ping('native');
        try {
          await navigator.share({ title: document.title, url: location.href.split('?')[0] });
        } catch {
          // Closing the share sheet rejects; nothing to do.
        }
      });
    }

    $('[data-share]').addEventListener('click', async (event) => {
      const button = event.currentTarget;
      ping('copy');
      try {
        await navigator.clipboard.writeText(location.href.split('?')[0]);
        button.textContent = 'Link copied';
      } catch {
        button.textContent = 'Copy failed';
      }
    });

    // Download: draws the meme with a "curated by" strip along the bottom, in the browser.
    const download = $('[data-download]');
    if (download && document.createElement('canvas').getContext) {
      download.hidden = false;
      download.addEventListener('click', async () => {
        const label = download.textContent;
        download.disabled = true;
        download.textContent = 'Preparing…';
        try {
          const blob = await watermarked(download.dataset.src);
          const link = document.createElement('a');
          link.href = URL.createObjectURL(blob);
          link.download = `${download.dataset.name}.png`;
          document.body.append(link);
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(link.href), 10000);
          ping('download');
          download.textContent = label;
        } catch {
          download.textContent = 'Download failed';
          setTimeout(() => (download.textContent = label), 3000);
        }
        download.disabled = false;
      });
    }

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
      const src = post.source || {};
      form.elements.source_name.value = src.name || '';
      form.elements.source_kind.value = src.kind || 'webcomic';
      form.elements.source_person.value = src.person_name || '';
      form.elements.source_url.value = src.url || '';
      // Picking a known source fills in the rest of its details.
      const known = post.known_sources || [];
      $('[data-source-list]').replaceChildren(...known.map((k) => el('option', { value: k.name })));
      form.elements.source_name.onchange = () => {
        const k = known.find((x) => x.name.toLowerCase() === form.elements.source_name.value.trim().toLowerCase());
        if (!k) return;
        form.elements.source_kind.value = k.kind;
        form.elements.source_person.value = k.person_name || '';
        form.elements.source_url.value = k.url || '';
      };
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
            tags: form.elements.tags.value.split(',').map((t) => t.trim()).filter(Boolean),
            source: {
              name: form.elements.source_name.value,
              kind: form.elements.source_kind.value,
              person_name: form.elements.source_person.value,
              url: form.elements.source_url.value
            }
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
    const repeats = $('[data-rewrites-repeats]');
    repeats.hidden = !c.repetitive;
    repeats.textContent = `Freshen repetitive (${c.repetitive})`;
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
      const extra = { retry: '&retry_failed=1', manual: '&manual=1', repeats: '&repeats=1' }[mode] || '';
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
    $('[data-rewrites-repeats]').addEventListener('click', () => generate('repeats'));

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

  /* ---- Source links (admin) ----------------------------------------------- */

  const KIND_NAMES = { webcomic: 'Webcomic', artist: 'Artist', author: 'Author', historical: 'Historical figure (quote)', publication: 'Publication or show', other: 'Other' };
  const kindSelect = (value, attrs = {}) =>
    el('select', attrs, ...Object.entries(KIND_NAMES).map(([k, label]) => el('option', { value: k, selected: k === value, text: label })));

  let sourcesWired = false;
  async function renderSources(me) {
    const msg = $('[data-sources-msg]');
    if (!me?.isAdmin) {
      msg.hidden = false;
      msg.textContent = me ? 'This page is for admins.' : 'Log in as an admin to review sources.';
      $('[data-sources-bar]').hidden = true;
      $('[data-sources-form]').hidden = true;
      $('[data-sources-registry]').hidden = true;
      return;
    }
    if (!sourcesWired) {
      sourcesWired = true;
      wireSources();
    }
    await loadSources();
  }

  function showSourceCounts(c) {
    const parts = [`${c.proposed} to review`];
    if (c.pending) parts.push(`${c.pending} waiting for lookup`);
    parts.push(`${c.applied} credited`, `${c.remaining} memes not checked yet`);
    if (c.skipped) parts.push(`${c.skipped} skipped`);
    if (c.manual) parts.push(`${c.manual} set by hand`);
    if (c.failed) parts.push(`${c.failed} failed`);
    $('[data-sources-counts]').textContent = parts.join(' · ');
    $('[data-sources-scan]').disabled = !c.remaining;
    $('[data-sources-resolve]').hidden = !c.pending;
    $('[data-sources-retry]').hidden = !c.failed;
  }

  function creditPreview(p) {
    const verbs = { webcomic: 'Comic by', artist: 'Art by', author: 'Words by', historical: 'Quote attributed to', publication: 'From', other: 'From' };
    const who = (p.kind !== 'historical' && p.person_name) || p.name;
    return `${verbs[p.kind] || 'From'} ${who}${p.url ? ` · ${p.url}` : ' (name only, no link)'}`;
  }

  async function loadSources(note) {
    const msg = $('[data-sources-msg]');
    const res = await siteFetch('/admin/sources');
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      msg.hidden = false;
      msg.textContent = body.error || `Couldn't load sources (error ${res.status}).`;
      return;
    }
    $('[data-sources-bar]').hidden = false;
    showSourceCounts(body.counts);
    const failures = $('[data-sources-failures]');
    const failed = body.failures || [];
    failures.hidden = !failed.length;
    $('ul', failures).replaceChildren(
      ...failed.map((f) => el('li', {}, el('a', { href: `/p/${f.slug}`, target: '_blank', text: f.name || f.title }), `: ${f.error || 'no reason recorded'}`))
    );

    const ruled = $('[data-sources-ruled-out]');
    const out = body.ruled_out || [];
    ruled.hidden = !out.length;
    $('ul', ruled).replaceChildren(
      ...out.map((r) => {
        const again = el('button', { type: 'button', class: 'button-quiet', text: 'Look up again' });
        again.addEventListener('click', async () => {
          again.disabled = true;
          const res = await siteFetch('/admin/sources/relookup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name_key: r.name_key }) });
          const b = await res.json().catch(() => ({}));
          await loadSources(res.ok ? `${r.name} will be looked up again after the next Drive check (or press "Look up waiting names now").` : b.error || `Something went wrong (error ${res.status}).`);
        });
        return el('li', {}, el('strong', { text: r.name }), ` (${r.memes} meme${r.memes === 1 ? '' : 's'}): ${r.reason} `, again);
      })
    );

    // Proposals arrive grouped by name: one decision per name, with every meme that names it shown.
    const groups = new Map();
    for (const p of body.proposals) {
      if (!groups.has(p.name_key)) groups.set(p.name_key, []);
      groups.get(p.name_key).push(p);
    }
    $('[data-sources-list]').replaceChildren(
      ...[...groups.values()].map((items) => {
        const p = items[0];
        const preview = el('p', { class: 'rewrite-old', 'data-preview': true, text: creditPreview(p) });
        const fields = el(
          'div',
          { class: 'rewrite-body' },
          el('label', { class: 'rewrite-check' }, el('input', { type: 'checkbox', checked: true, 'data-apply': true }), ` Apply${items.length > 1 ? ` to all ${items.length} memes` : ''}`),
          el('p', { class: 'rewrite-old' }, el('strong', { text: 'In the image: ' }), `${p.hint?.name || p.name}${p.hint?.evidence ? ` (${p.hint.evidence})` : ''}`),
          el('p', { class: 'rewrite-old' }, el('strong', { text: 'Claude: ' }), `${p.reason || 'no reason given'}${p.confidence ? ` (${p.confidence} confidence)` : ''}`),
          p.url ? el('p', { class: 'rewrite-old' }, el('a', { href: p.url, target: '_blank', rel: 'noopener', text: `Open ${p.url}` })) : '',
          el('label', { text: 'Name' }),
          el('input', { type: 'text', value: p.name || '', maxlength: 120, 'data-field': 'name' }),
          el('label', { text: 'Kind' }),
          kindSelect(p.kind, { 'data-field': 'kind' }),
          el('label', { text: 'Person behind it (optional)' }),
          el('input', { type: 'text', value: p.person_name || '', maxlength: 120, 'data-field': 'person_name' }),
          el('label', { text: 'Link: their own site, no social media (empty = name only, for notable people)' }),
          el('input', { type: 'url', value: p.url || '', maxlength: 500, 'data-field': 'url' }),
          el('p', { class: 'rewrite-old' }, el('strong', { text: 'Shows as: ' })),
          preview
        );
        fields.addEventListener('input', () => {
          const v = (f) => fields.querySelector(`[data-field=${f}]`).value.trim();
          preview.textContent = creditPreview({ name: v('name'), kind: v('kind'), person_name: v('person_name'), url: v('url') });
        });
        return el(
          'li',
          { class: 'rewrite source-proposal', 'data-post': p.post_id, 'data-posts': items.map((i) => i.post_id).join(',') },
          el(
            'div',
            { class: 'source-thumbs' },
            ...items.slice(0, 4).map((i) => el('a', { href: `/p/${i.slug}`, class: 'rewrite-thumb', target: '_blank' }, el('img', { src: `/i/${i.thumb_key || i.image_key}`, alt: i.alt_text, loading: 'lazy' })))
          ),
          fields
        );
      })
    );
    $('[data-sources-form]').hidden = !groups.size;
    msg.hidden = !!groups.size && !note;
    msg.textContent =
      note ||
      (body.counts.pending
        ? 'Names are waiting to be looked up. That happens after each Drive check, or press "Look up waiting names now".'
        : body.counts.remaining
          ? 'Nothing waiting for review. Press "Find sources" to check the next memes.'
          : 'Nothing waiting for review, and every meme has been checked.');

    const registry = body.registry || [];
    $('[data-sources-registry]').hidden = !registry.length;
    $('[data-sources-registry-count]').textContent = `${registry.length}`;
    $('[data-sources-registry-list]').replaceChildren(
      ...registry.map((s) => {
        const row = el(
          'li',
          { class: 'registry-item', 'data-source': s.id },
          el('input', { type: 'text', value: s.name, maxlength: 120, 'aria-label': 'Name', 'data-field': 'name' }),
          kindSelect(s.kind, { 'aria-label': 'Kind', 'data-field': 'kind' }),
          el('input', { type: 'text', value: s.person_name || '', maxlength: 120, placeholder: 'Person behind it', 'aria-label': 'Person behind it', 'data-field': 'person_name' }),
          el('input', { type: 'url', value: s.url || '', maxlength: 500, placeholder: 'No link (name only)', 'aria-label': 'Link', 'data-field': 'url' }),
          el('span', { class: 'registry-meta', text: `${s.posts} meme${s.posts === 1 ? '' : 's'}${s.link_status === 'broken' ? ' · link broken, hidden' : ''}` }),
          el('button', { type: 'button', class: 'button-quiet', 'data-registry-save': true, text: 'Save' }),
          el('button', { type: 'button', class: 'button-quiet', 'data-registry-delete': true, text: 'Remove' })
        );
        return row;
      })
    );
  }

  function wireSources() {
    const run = async (button, path, busy) => {
      const label = button.textContent;
      button.disabled = true;
      button.textContent = busy;
      try {
        const res = await siteFetch(path, { method: 'POST' });
        const body = await res.json().catch(() => ({}));
        let note = '';
        if (!res.ok) note = body.error || `Something went wrong (error ${res.status}).`;
        else if (body.failed?.length) note = `${body.failed.length} failed: ${body.failed[0].error}`;
        else if ('scanned' in body) note = `Checked ${body.scanned} memes: ${body.found} name a maker${body.credited ? `, ${body.credited} credited to known sources` : ''}.`;
        else if ('rechecked' in body)
          note = `Removed ${body.removed} credit source${body.removed === 1 ? '' : 's'}, dropped ${body.dropped} waiting name${body.dropped === 1 ? '' : 's'}, removed ${body.delinked} link${body.delinked === 1 ? '' : 's'}, re-checked ${body.rechecked}${body.remaining ? `; ${body.remaining} still to re-check (press again to continue)` : ''}.`;
        else if ('looked_up' in body) note = `Looked up ${body.looked_up} name${body.looked_up === 1 ? '' : 's'}${body.direct ? `; ${body.direct} linked from the address in the image` : ''}${body.reused ? `; ${body.reused} already ruled out before` : ''}${body.dropped ? `; ${body.dropped} dropped (not an identifiable or notable maker, or no site of their own)` : ''}${body.credited ? `; ${body.credited} memes matched known sources` : ''}.`;
        await loadSources(note);
      } finally {
        button.textContent = label;
        button.disabled = false;
      }
    };
    $('[data-sources-scan]').addEventListener('click', (e) => run(e.currentTarget, '/admin/sources/scan?limit=10', 'Looking…'));
    $('[data-sources-resolve]').addEventListener('click', (e) => run(e.currentTarget, '/admin/sources/resolve?limit=3', 'Asking Claude…'));
    $('[data-sources-retry]').addEventListener('click', (e) => run(e.currentTarget, '/admin/sources/resolve?limit=3&retry_failed=1', 'Retrying…'));
    $('[data-sources-recheck]').addEventListener('click', (e) => run(e.currentTarget, '/admin/sources/recheck?limit=3', 'Re-checking…'));

    const decide = async (which) => {
      const apply = [];
      const skip = [];
      for (const li of $$('[data-sources-list] .source-proposal')) {
        const v = (f) => li.querySelector(`[data-field=${f}]`).value.trim();
        if (li.querySelector('[data-apply]').checked) {
          if (which === 'apply') apply.push({ post_id: Number(li.dataset.post), name: v('name'), kind: v('kind'), person_name: v('person_name'), url: v('url') });
        } else if (which === 'skip') skip.push(...li.dataset.posts.split(',').map(Number));
      }
      if (!apply.length && !skip.length) return;
      const res = await siteFetch('/admin/sources/decide', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apply, skip })
      });
      const body = await res.json().catch(() => ({}));
      const problems = (body.errors || []).map((x) => x.error).join(' ');
      await loadSources(
        res.ok
          ? `${body.applied ? `Credited ${body.applied} meme${body.applied === 1 ? '' : 's'}. ` : ''}${body.skipped ? `Skipped ${body.skipped}. ` : ''}${problems}`.trim()
          : body.error || `Couldn't save (error ${res.status}).`
      );
    };
    $('[data-sources-form]').addEventListener('submit', (event) => {
      event.preventDefault();
      decide('apply');
    });
    $('[data-sources-skip]').addEventListener('click', () => decide('skip'));

    $('[data-sources-registry-list]').addEventListener('click', async (event) => {
      const li = event.target.closest('.registry-item');
      if (!li) return;
      const id = li.dataset.source;
      if (event.target.closest('[data-registry-save]')) {
        const v = (f) => li.querySelector(`[data-field=${f}]`).value.trim();
        const res = await siteFetch(`/admin/sources/registry/${id}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: v('name'), kind: v('kind'), person_name: v('person_name'), url: v('url') })
        });
        const body = await res.json().catch(() => ({}));
        await loadSources(res.ok ? `Saved ${body.name}.` : body.error || `Couldn't save (error ${res.status}).`);
      } else if (event.target.closest('[data-registry-delete]')) {
        const name = li.querySelector('[data-field=name]').value;
        if (!confirm(`Remove ${name}? Memes credited to it will show no credit.`)) return;
        const res = await siteFetch(`/admin/sources/registry/${id}`, { method: 'DELETE' });
        await loadSources(res.ok ? `Removed ${name}.` : `Couldn't remove it (error ${res.status}).`);
      }
    });
  }

  /* ---- Admin duplicates --------------------------------------------------- */

  const fileSize = (b) => (b ? (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`) : '');

  async function renderDuplicates(me) {
    const msg = $('[data-dupes-msg]');
    if (!me?.isAdmin) {
      msg.textContent = me ? 'This page is for admins.' : 'Log in as an admin to see duplicates.';
      return;
    }
    const res = await siteFetch('/admin/duplicates');
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      msg.textContent = data.error || `Couldn't load duplicates (error ${res.status}).`;
      return;
    }
    const review = data.items.filter((i) => i.status === 'review');
    const skipped = data.items.filter((i) => i.status === 'skipped');
    msg.textContent = review.length || skipped.length ? '' : 'No duplicates have been found. New files that match an existing meme will appear here.';
    msg.hidden = !!(review.length || skipped.length);
    const note = $('[data-dupes-note]');
    const notes = [];
    if (data.unhashed) notes.push(`Still fingerprinting ${data.unhashed} existing memes (10 per ingest run). Until that finishes, new files are only compared with the ones done so far.`);
    if (!data.lookAlikes) notes.push('The Images binding is off, so only identical files are caught, not resized or re-saved copies.');
    note.textContent = notes.join(' ');
    note.hidden = !notes.length;

    const card = (item) => {
      const status = el('p', { class: 'alert-status' });
      const decide = async (action, button) => {
        button.disabled = true;
        status.textContent = 'Saving…';
        const r = await siteFetch('/admin/duplicates/decide', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: item.id, action }) });
        const body = await r.json().catch(() => ({}));
        if (!r.ok) {
          status.textContent = body.error || `That didn't work (error ${r.status}).`;
          button.disabled = false;
          return;
        }
        status.textContent = action === 'add' ? 'Approved. It is added on the next ingest run, within 10 minutes.' : 'Skipped for good.';
        li.classList.add('dupe-done');
      };
      const add = el('button', { type: 'button', class: 'button' }, item.status === 'skipped' ? 'Add it anyway' : 'Not a duplicate, add it');
      add.addEventListener('click', () => decide('add', add));
      const skip = item.status === 'review' ? el('button', { type: 'button', class: 'button-quiet' }, 'Skip it') : null;
      skip?.addEventListener('click', () => decide('skip', skip));
      const size = [item.width && item.height ? `${item.width}×${item.height}` : '', fileSize(item.bytes)].filter(Boolean).join(', ');
      const li = el(
        'li',
        { class: 'dupe' },
        item.match
          ? el('a', { class: 'dupe-thumb', href: `/p/${item.match.slug}` }, el('img', { src: item.match.image, alt: '', loading: 'lazy' }))
          : '',
        el(
          'div',
          { class: 'dupe-body' },
          el('p', { class: 'dupe-title' }, el('strong', { text: item.name }), size ? ` (${size})` : '', ' ', el('a', { href: item.driveUrl, target: '_blank', rel: 'noopener' }, 'Open in Drive')),
          el(
            'p',
            {},
            item.kind === 'exact' ? 'The identical file is already on the site as ' : 'Looks very similar to ',
            item.match ? el('a', { href: `/p/${item.match.slug}` }, item.match.title) : 'a meme that is no longer on the site',
            item.kind === 'exact' ? '.' : '. It could be a copy, or the same template with different words.'
          ),
          el('div', { class: 'form-row' }, add, skip || '', status)
        )
      );
      return li;
    };
    $('[data-dupes-review-title]').hidden = !review.length;
    $('[data-dupes-review]').replaceChildren(...review.map(card));
    $('[data-dupes-skipped-box]').hidden = !skipped.length;
    $('[data-dupes-skipped]').replaceChildren(...skipped.map(card));
  }

  /* ---- Admin alerts ------------------------------------------------------- */

  /** Shows how many critical and warning alerts there are, on the nav badge and the Alerts tab. */
  function showAlertCount(counts) {
    const n = counts ? counts.critical + counts.warning : 0;
    $$('[data-alert-badge], [data-alert-count]').forEach((b) => {
      b.textContent = n ? String(n) : '';
      b.hidden = !n;
      b.setAttribute('aria-label', `${n} alert${n === 1 ? '' : 's'} need attention`);
    });
  }

  let alertCountLoaded = false;
  async function loadAlertCount() {
    if (alertCountLoaded) return;
    alertCountLoaded = true;
    try {
      const res = await siteFetch('/admin/alerts');
      if (res.ok) showAlertCount((await res.json()).counts);
    } catch {
      // The badge is a convenience.
    }
  }

  /** Text with `code` spans from plain strings, without ever treating the text as HTML. */
  function withCode(text) {
    return String(text)
      .split('`')
      .map((part, i) => (i % 2 ? el('code', { text: part }) : part));
  }

  let alertsWired = false;
  async function renderAlerts(me) {
    const msg = $('[data-alerts-msg]');
    if (!me?.isAdmin) {
      msg.textContent = me ? 'This page is for admins.' : 'Log in as an admin to see alerts.';
      return;
    }
    if (!alertsWired) {
      alertsWired = true;
      $('[data-alerts-refresh]').addEventListener('click', () => renderAlerts(state.me));
    }
    msg.textContent = 'Checking…';
    const res = await siteFetch('/admin/alerts');
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      msg.textContent = data.error || `Couldn't load alerts (error ${res.status}).`;
      return;
    }
    showAlertCount(data.counts);
    const c = data.counts;
    msg.hidden = true;
    $('[data-alerts-bar]').hidden = false;
    $('[data-alerts-summary]').textContent = data.alerts.length
      ? `${c.critical} critical, ${c.warning} warning, ${c.info} for information. Checked ${new Date(data.checkedAt).toLocaleTimeString()}.`
      : `All clear. Checked ${new Date(data.checkedAt).toLocaleTimeString()}.`;
    const labels = { critical: 'Critical', warning: 'Warning', info: 'For information' };
    $('[data-alerts-list]').replaceChildren(
      ...data.alerts.map((a) => {
        const status = el('p', { class: 'alert-status' });
        const act = a.action
          ? el('button', { type: 'button', class: 'button' }, a.action.label)
          : null;
        act?.addEventListener('click', async () => {
          act.disabled = true;
          status.textContent = 'Working…';
          const r = await siteFetch(a.action.type === 'retry-stuck' ? '/admin/alerts/retry-stuck' : '/admin/ingest', { method: 'POST' });
          const body = await r.json().catch(() => ({}));
          status.textContent = r.ok
            ? a.action.type === 'retry-stuck'
              ? `${body.requeued} file${body.requeued === 1 ? '' : 's'} put back in the queue. They are tried on the next run, within 10 minutes.`
              : `Done: ${body.created?.length || 0} added, ${body.failed?.length || 0} failed, ${body.pending || 0} waiting.`
            : body.error || `That didn't work (error ${r.status}).`;
          act.disabled = false;
          if (r.ok) setTimeout(() => renderAlerts(state.me), 1200);
        });
        return el(
          'li',
          { class: `alert alert-${a.severity}` },
          el('h2', {}, el('span', { class: 'alert-level', text: labels[a.severity] }), ` ${a.title}`),
          el('p', {}, ...withCode(a.detail)),
          a.items?.length ? el('ul', { class: 'alert-items' }, ...a.items.map((t) => el('li', { text: t }))) : '',
          a.error ? el('pre', { class: 'alert-error', text: a.error }) : '',
          a.steps.length
            ? el('div', { class: 'alert-steps' }, el('h3', { text: 'What to do' }), el('ol', {}, ...a.steps.map((t) => el('li', {}, ...withCode(t)))))
            : '',
          el('div', { class: 'form-row' }, act || '', a.link ? el('a', { class: 'button-quiet', href: a.link.href }, a.link.label) : '', status)
        );
      })
    );
  }

  /* ---- Admin stats -------------------------------------------------------- */

  let statsWired = false;
  let statsDays = 30;
  const nf = new Intl.NumberFormat('en-US');
  const compact = new Intl.NumberFormat('en-US', { notation: 'compact' });

  async function renderStats(me) {
    const note = $('[data-stats-note]');
    if (!me?.isAdmin) {
      note.textContent = me ? 'This page is for admins.' : 'Log in as an admin to see stats.';
      return;
    }
    if (!statsWired) {
      statsWired = true;
      $$('[data-stats-range] button').forEach((b) =>
        b.addEventListener('click', () => {
          statsDays = Number(b.dataset.days);
          loadStats();
          loadUsage();
        })
      );
    }
    await Promise.all([loadStats(), loadUsage()]);
  }

  /** Claude tokens by job, from the site's own records (independent of the analytics setup). */
  async function loadUsage() {
    const box = $('[data-usage]');
    if (!box) return;
    const res = await siteFetch(`/admin/usage?days=${statsDays}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.configured) {
      box.hidden = !res.ok ? true : false;
      if (res.ok) $('[data-usage-body]').replaceChildren(el('p', { class: 'empty-small', text: 'Usage isn\'t being recorded yet. Run npm run db:migrate:remote and deploy.' }));
      return;
    }
    box.hidden = false;
    $('[data-usage-days]').textContent = String(data.days);
    const t = data.totals;
    const p = data.prior;
    const used = (x) => x.input + x.output + x.cacheRead + x.cacheWrite;
    const cell = (text, cls) => el('td', { class: cls || 'num', text });
    const row = (name, x, note) => el('tr', {}, el('th', { scope: 'row' }, name, note ? el('small', { text: ` ${note}` }) : ''), cell(nf.format(x.calls)), cell(compact.format(x.input + x.cacheWrite)), cell(compact.format(x.cacheRead)), cell(compact.format(x.output)));
    $('[data-usage-body]').replaceChildren(
      t.calls
        ? el(
            'div',
            {},
            el('p', { class: 'usage-total', text: `${compact.format(used(t))} tokens in ${nf.format(t.calls)} calls (${delta(used(t), used(p)) || 'no change'} vs the ${data.days} days before).` }),
            el(
              'table',
              { class: 'usage-table' },
              el('thead', {}, el('tr', {}, el('th', { scope: 'col', text: 'Job' }), ...['Calls', 'Input', 'Cached input', 'Output'].map((h) => el('th', { scope: 'col', class: 'num', text: h })))),
              el('tbody', {}, ...data.jobs.map((j) => row(j.name, j, j.models.length ? `(${j.models.join(', ')})` : ''))),
              el('tfoot', {}, row('Total', t))
            ),
            el('p', { class: 'stats-note', text: 'Input counts new and newly cached tokens; cached input is read back at a lower cost. Tokens only, no prices.' })
          )
        : el('p', { class: 'empty-small', text: 'No Claude calls in this period.' })
    );
  }

  function delta(now, before, { points = false } = {}) {
    if (!before && !now) return '';
    if (points) return `${now >= before ? '+' : '−'}${Math.abs(Math.round((now - before) * 10) / 10)}`;
    if (!before) return 'new';
    const pct = Math.round(((now - before) / before) * 100);
    return `${pct >= 0 ? '+' : '−'}${Math.abs(pct)}%`;
  }

  function barList(rows, { unit = '', key = 'n' } = {}) {
    const max = Math.max(1, ...rows.map((r) => r[key]));
    return el(
      'ul',
      { class: 'bars' },
      ...rows.map((r) =>
        el(
          'li',
          {},
          el('span', { class: 'lab', title: r.name, text: r.name }),
          el('span', { class: 'track' }, el('i', { style: `width:${Math.round((r[key] / max) * 100)}%` })),
          el('span', { class: 'num', text: `${nf.format(r[key])}${unit}` })
        )
      )
    );
  }

  function trafficChart(daily) {
    const W = 760;
    const H = 220;
    const P = 44;
    const max = Math.max(10, ...daily.map((d) => d.views)) * 1.1;
    const n = daily.length;
    const x = (i) => P + (n > 1 ? (i * (W - P - 8)) / (n - 1) : 0);
    const y = (v) => H - 24 - (v / max) * (H - 40);
    const step = Math.pow(10, Math.floor(Math.log10(max)));
    const ticks = [0, step, step * 2, step * 5].filter((t) => t <= max).slice(0, 3);
    const grid = ticks
      .map((t) => `<line x1="${P}" x2="${W - 4}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}" class="grid"/><text x="${P - 6}" y="${(y(t) + 4).toFixed(1)}" class="ax" text-anchor="end">${compact.format(t)}</text>`)
      .join('');
    const bw = Math.max(3, Math.min(16, ((W - P) / Math.max(n, 1)) * 0.6));
    const bars = daily
      .map((d, i) => `<rect x="${(x(i) - bw / 2).toFixed(1)}" y="${y(d.views).toFixed(1)}" width="${bw.toFixed(1)}" height="${(H - 24 - y(d.views)).toFixed(1)}" class="bar"><title>${d.day}: ${nf.format(d.views)} page views, ${nf.format(d.visitors)} visitors</title></rect>`)
      .join('');
    const line = n ? `<path d="M${daily.map((d, i) => `${x(i).toFixed(1)},${y(d.visitors).toFixed(1)}`).join(' L')}" class="line"/>` : '';
    const fmt = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
    const labels = n
      ? [[0, 'start'], [Math.floor((n - 1) / 2), 'middle'], [n - 1, 'end']]
          .filter(([i], idx, arr) => arr.findIndex(([j]) => j === i) === idx)
          .map(([i, anchor]) => `<text x="${x(i).toFixed(1)}" y="${H - 6}" class="ax" text-anchor="${anchor}">${fmt(daily[i].day)}</text>`)
          .join('')
      : '';
    return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Daily page views and visitors">${grid}${bars}${line}${labels}</svg>`;
  }

  /** The News section: weekly posts' views, clicks through to articles, and where readers came from. */
  function newsStats(news, empty) {
    if (!news) return '';
    const t = news.totals;
    const p = news.prior;
    const small = (value, label, change) => el('div', { class: 'kpi' }, el('b', { text: value }), el('span', { text: label }), el('em', { text: change }));
    const weekDate = (slug) => new Date(`${slug}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
    return el(
      'section',
      { class: 'news-stats' },
      el('h2', {}, 'News ', el('small', { text: 'the weekly roundups' })),
      el(
        'div',
        { class: 'kpis' },
        small(nf.format(t.views), 'News page views', delta(t.views, p.views)),
        small(nf.format(t.visitors), 'News visitors', delta(t.visitors, p.visitors)),
        small(nf.format(news.listing.views), 'Views of /news', ''),
        small(nf.format(t.clicks), 'Article clicks', delta(t.clicks, p.clicks)),
        small(String(t.clicksPerView), 'Clicks per view', delta(t.clicksPerView, p.clicksPerView, { points: true }))
      ),
      el(
        'div',
        { class: 'stat-cols two' },
        el(
          'div',
          {},
          el('h3', { text: 'Weeks' }),
          news.weeks.length
            ? el(
                'div',
                { class: 'scroll' },
                el(
                  'table',
                  {},
                  el('thead', {}, el('tr', {}, ...['Week ending', 'Post', 'Views', 'Visitors', 'Clicks'].map((h) => el('th', { text: h })))),
                  el(
                    'tbody',
                    {},
                    ...news.weeks.map((w) =>
                      el(
                        'tr',
                        {},
                        el('td', { text: weekDate(w.slug) }),
                        el('td', {}, el('a', { href: `/news/${w.slug}`, text: w.title })),
                        el('td', { text: nf.format(w.views) }),
                        el('td', { text: nf.format(w.visitors) }),
                        el('td', { text: nf.format(w.clicks) })
                      )
                    )
                  )
                )
              )
            : empty('No News views yet.')
        ),
        el(
          'div',
          {},
          el('h3', {}, 'Most-clicked articles'),
          news.articles.length ? barList(news.articles.map((a) => ({ name: a.source ? `${a.title} (${a.source})` : a.title, n: a.clicks }))) : empty('No article clicks yet.'),
          el('h3', { text: 'Where News readers come from' }),
          news.sources.length ? barList(news.sources) : empty('Nothing yet.')
        )
      )
    );
  }

  /** The Listings section: plays, solves and hints per grid, each beside its day's solve-rate target. */
  function listingsStats(game, empty) {
    if (!game) return '';
    const t = game.totals;
    const p = game.prior;
    const small = (value, label, change) => el('div', { class: 'kpi' }, el('b', { text: value }), el('span', { text: label }), el('em', { text: change }));
    const clock = (s) => (s ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : '–');
    const day = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
    const vsTarget = (g) => {
      if (!g.plays || !g.target) return '';
      const [lo, hi] = g.target;
      return g.solveRate < lo ? 'harder than planned' : g.solveRate > hi ? 'easier than planned' : 'on target';
    };
    return el(
      'section',
      { class: 'news-stats listings-stats' },
      el('h2', {}, 'The Listings ', el('small', { text: 'the daily crossword' })),
      el(
        'div',
        { class: 'kpis' },
        small(nf.format(t.plays), 'Plays', delta(t.plays, p.plays)),
        small(nf.format(t.solved), 'Solved', delta(t.solved, p.solved)),
        small(`${t.solveRate}%`, 'Solve rate', delta(t.solveRate, p.solveRate, { points: true })),
        small(clock(t.avgSeconds), 'Average solve time', ''),
        small(String(t.hintsPerPlay), 'Hints per play', delta(t.hintsPerPlay, p.hintsPerPlay, { points: true })),
        small(nf.format(t.members), 'Members who finished', '')
      ),
      game.grids.length
        ? el(
            'div',
            { class: 'scroll' },
            el(
              'table',
              {},
              el('thead', {}, el('tr', {}, ...['Day', 'Grid', 'Plays', 'Solved', 'Rate', 'Target', 'Avg time', 'Gave up', 'Straight', 'Tracking', 'Rewinds', 'Ejects'].map((h) => el('th', { text: h })))),
              el(
                'tbody',
                {},
                ...game.grids.map((g) =>
                  el(
                    'tr',
                    {},
                    el('td', { text: day(g.date) }),
                    el('td', { text: g.title || '(retired)' }),
                    el('td', { text: nf.format(g.plays) }),
                    el('td', { text: nf.format(g.solved) }),
                    el('td', { text: g.plays ? `${g.solveRate}%` : '–' }),
                    el('td', { title: vsTarget(g), text: g.target ? `${g.target[0] === g.target[1] ? g.target[0] : g.target.join('–')}%${vsTarget(g) && vsTarget(g) !== 'on target' ? (g.solveRate < g.target[0] ? ' ▲' : ' ▼') : ''}` : '' }),
                    el('td', { text: clock(g.avgSeconds) }),
                    el('td', { text: nf.format(g.gaveUp) }),
                    el('td', { text: nf.format(g.hints.straight) }),
                    el('td', { text: nf.format(g.hints.check) }),
                    el('td', { text: nf.format(g.hints.rewind) }),
                    el('td', { text: nf.format(g.hints.eject) })
                  )
                )
              )
            )
          )
        : empty('No plays yet.'),
      el('p', { class: 'stats-note', text: 'A play is one visitor opening that day’s grid. ▲ played harder than its day’s target solve rate, ▼ easier; both are worth a look when you review the next batch. Your own plays are left out.' })
    );
  }

  async function loadStats() {
    const note = $('[data-stats-note]');
    const body = $('[data-stats-body]');
    $('[data-stats-range]').hidden = false;
    $$('[data-stats-range] button').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.days) === statsDays)));
    note.textContent = 'Loading…';
    const res = await siteFetch(`/admin/stats?days=${statsDays}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      note.textContent = data.error || `Couldn't load stats (error ${res.status}).`;
      return;
    }
    if (!data.configured) {
      body.hidden = true;
      note.textContent = `Stats aren't set up yet. Missing: ${data.missing.join(', ')}. See "Stats" in the README.`;
      return;
    }
    const auto = data.automated || {};
    const dropped = [
      auto.neverLoaded ? `${nf.format(auto.neverLoaded)} pages sent that never loaded in a browser` : '',
      auto.dataCenter ? `${nf.format(auto.dataCenter)} from hosting networks` : ''
    ].filter(Boolean);
    note.textContent = `Last ${data.days} days, compared with the ${data.days} before.${dropped.length ? ` Left out as automated: ${dropped.join(', ')}.` : ''}`;
    const t = data.totals;
    const p = data.prior;
    const kpi = (value, label, change) => el('div', { class: 'kpi' }, el('b', { text: value }), el('span', { text: label }), el('em', { text: change }));
    const chart = el('div', { class: 'chart' });
    chart.innerHTML = trafficChart(data.daily);
    chart.append(
      el(
        'div',
        { class: 'legend' },
        el('span', {}, el('i', { style: 'background:var(--paper-2);border:1px solid var(--line)' }), 'Page views'),
        el('span', {}, el('i', { style: 'background:var(--accent)' }), 'Visitors')
      )
    );
    const empty = (text) => el('p', { class: 'empty-small', text });
    body.replaceChildren(
      el(
        'div',
        { class: 'kpis' },
        kpi(nf.format(t.views), 'Page views', delta(t.views, p.views)),
        kpi(nf.format(t.visitors), 'Visitors (estimated)', delta(t.visitors, p.visitors)),
        kpi(String(t.pagesPerVisit), 'Pages per visit', delta(t.pagesPerVisit, p.pagesPerVisit, { points: true })),
        kpi(nf.format(t.shares), 'Shares', delta(t.shares, p.shares)),
        kpi(nf.format(t.favorites), 'New favorites', delta(t.favorites, p.favorites)),
        kpi(nf.format(t.comments), 'New comments', delta(t.comments, p.comments))
      ),
      el('section', {}, el('h2', {}, 'Traffic ', el('small', { text: 'page views by day, visitors as the line' })), chart),
      el(
        'section',
        { class: 'stat-cols two' },
        el(
          'div',
          {},
          el('h2', { text: 'Top memes' }),
          data.memes.length
            ? el(
                'div',
                { class: 'scroll' },
                el(
                  'table',
                  {},
                  el('thead', {}, el('tr', {}, ...['Meme', 'Views', 'Shares', 'Favorites'].map((h) => el('th', { text: h })))),
                  el(
                    'tbody',
                    {},
                    ...data.memes.map((m) =>
                      el('tr', {}, el('td', {}, el('a', { href: `/p/${m.slug}`, text: m.title })), el('td', { text: nf.format(m.views) }), el('td', { text: nf.format(m.shares) }), el('td', { text: nf.format(m.favorites) }))
                    )
                  )
                )
              )
            : empty('No meme views yet.')
        ),
        el('div', {}, el('h2', {}, 'Top topics ', el('small', { text: 'tag page views' })), data.topics.length ? barList(data.topics.map((r) => ({ name: r.label, n: r.views }))) : empty('No topic views yet.'))
      ),
      newsStats(data.news, empty),
      listingsStats(data.listings, empty),
      el(
        'section',
        { class: 'stat-cols' },
        el('div', {}, el('h2', { text: 'Where visitors come from' }), data.sources.length ? barList(data.sources) : empty('Nothing yet.')),
        el('div', {}, el('h2', { text: 'Shares by button' }), data.shares.length ? barList(data.shares) : empty('No shares yet.')),
        el(
          'div',
          {},
          el('h2', { text: 'Devices and countries' }),
          data.devices.length ? barList(data.devices.map((r) => ({ name: r.name, n: r.pct })), { unit: '%' }) : empty('Nothing yet.'),
          data.countries.length ? barList(data.countries.map((r) => ({ name: r.name, n: r.pct })), { unit: '%' }) : ''
        )
      )
    );
    body.hidden = false;
  }

  /* ---- Count this page as viewed (see /admin/stats) ----------------------- */

  // The server counts a page only when this ping arrives, so scrapers that
  // download the HTML without running it are left out. Older-page links
  // (?before=) are paging, not a new visit.
  if (!new URLSearchParams(location.search).has('before')) {
    try {
      const body = JSON.stringify({ path: location.pathname, referrer: document.referrer || '' });
      navigator.sendBeacon('/api/site/track/view', new Blob([body], { type: 'application/json' }));
    } catch {
      // Stats are optional.
    }
  }

  /* ---- News: count presses on article links (see /admin/stats) ------------ */

  if (page === 'news-post') {
    const ping = (ev) => {
      if (ev.type === 'auxclick' && ev.button !== 1) return; // middle-click opens a tab too
      const a = ev.target.closest?.('.news-item h3 a');
      if (!a) return;
      try {
        // Address only: the query string (gift-link codes) never leaves the page.
        const u = new URL(a.href);
        const body = JSON.stringify({ path: location.pathname.replace(/\/$/, ''), link: `${u.origin}${u.pathname}` });
        navigator.sendBeacon('/api/site/track/news', new Blob([body], { type: 'application/json' }));
      } catch {
        // Stats are optional.
      }
    };
    document.addEventListener('click', ping);
    document.addEventListener('auxclick', ping);
  }

  /* ---- Start login ------------------------------------------------------- */

  if (!window.engine9Id || !cfg.publicKey) {
    // Login is unavailable (library blocked or site not set up yet). Browsing still works.
    $$('[data-comment-gate] p').forEach((p) => (p.textContent = 'Comments and favorites need login, which is not available right now.'));
    render();
    return;
  }

  state.id = window.engine9Id.mount({
    core: { apiUrl: '/api', publicApiKey: cfg.publicKey },
    // Accept a Delegate sign-in up to 30 days old, so returning members aren't sent back to Google every 8 hours.
    maxAge: 30 * 24 * 60 * 60
  });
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
      // The admin page cookie is HttpOnly, so only the server can clear it.
      fetch('/api/site/logout', { method: 'POST' }).catch(() => {});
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

/** The meme with a strip along the bottom reading "curated by xennialmemes.com", as a PNG blob. */
async function watermarked(src) {
  const img = new Image();
  img.src = src;
  await img.decode();
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  // The strip scales with the picture so the text stays readable on big and small memes.
  const bar = Math.max(36, Math.round(w * 0.055));
  const size = Math.round(bar * 0.42);
  const font = `500 ${size}px "IBM Plex Mono", ui-monospace, monospace`;
  try {
    // Don't wait long on a slow font; the fallback monospace face is fine.
    await Promise.race([document.fonts.load(font, 'curated by xennialmemes.com'), new Promise((r) => setTimeout(r, 1500))]);
  } catch {
    // Same: carry on with the fallback.
  }
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h + bar;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#e6e5df';
  ctx.fillRect(0, h, w, bar);
  ctx.drawImage(img, 0, 0, w, h);
  ctx.fillStyle = '#15171c';
  ctx.font = font;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('curated by xennialmemes.com', w / 2, h + bar / 2, w - bar);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob'))), 'image/png'));
}

/** Contact form: sends the fields and the Turnstile token to the site, which emails them on. */
function initContact() {
  const form = document.querySelector('[data-contact-form]');
  if (!form) return;
  const msg = form.querySelector('[data-contact-msg]');
  const button = form.querySelector('button[type="submit"]');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const data = Object.fromEntries(new FormData(form));
    data.token = data['cf-turnstile-response'] || '';
    delete data['cf-turnstile-response'];
    button.disabled = true;
    msg.textContent = 'Sending…';
    try {
      const res = await fetch('/api/site/contact', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || 'The message could not be sent.');
      form.reset();
      form.querySelectorAll('input, textarea, button').forEach((el) => (el.disabled = true));
      msg.textContent = 'Sent. Thank you, you will hear back by email if a reply is needed.';
    } catch (err) {
      msg.textContent = err.message;
      button.disabled = false;
      if (window.turnstile) window.turnstile.reset();
    }
  });
}
