'use strict';

(() => {
  const PAGE = 150;
  const MAX_IMPORT_BYTES = 4 * 1024 * 1024;

  // ---------------------------------------------------------------- helpers
  const $ = (selector, root = document) => root.querySelector(selector);

  function h(tag, props = {}, ...kids) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === false || value == null) continue;
      if (key === 'class') node.className = value;
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else if (key in node) node[key] = value;
      else node.setAttribute(key, value === true ? '' : value);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return node;
  }

  const svg = (paths) =>
    `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  const ICONS = {
    rename: svg('<path d="M5 7V5h14v2"/><path d="M12 5v14"/><path d="M9 19h6"/>'),
    edit: svg('<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>'),
    move: svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M9 13h6"/><path d="M13 11l2 2-2 2"/>'),
    delete: svg('<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/><path d="M10 11v6"/><path d="M14 11v6"/>'),
  };

  function iconButton(act, label, extra = '') {
    const button = h('button', {
      type: 'button',
      class: 'icon-btn ' + extra,
      title: label,
      'aria-label': label,
      dataset: { act },
    });
    button.innerHTML = ICONS[act];
    return button;
  }

  const store = {
    get(key) { try { return localStorage.getItem(key); } catch { return null; } },
    set(key, value) { try { localStorage.setItem(key, value); } catch { /* storage unavailable */ } },
  };

  const plural = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

  function hostOf(url) {
    try {
      const host = new URL(url).hostname.replace(/^www\./, '');
      return host || url;
    } catch { return url; }
  }

  function shortUrl(url) {
    try {
      const u = new URL(url);
      if (!u.hostname) return url;
      const path = (u.pathname === '/' ? '' : u.pathname) + u.search;
      return u.hostname.replace(/^www\./, '') + path;
    } catch { return url; }
  }

  function toneOf(text) {
    let total = 0;
    for (const ch of text) total = (total * 31 + ch.charCodeAt(0)) % 997;
    return total % 6;
  }

  // ------------------------------------------------------------------ state
  const state = {
    folders: [],
    currentId: null,
    cache: new Map(),          // folder id -> bookmarks[]
    search: null,              // { q, results, total, loading }
    searchToken: 0,
    selectMode: false,
    selected: new Map(),       // "folder:id" -> { folder_id, id }
    sort: store.get('bm.sort') || 'new',
    shown: PAGE,
    loadingId: null,           // folder id currently being fetched
  };
  let dragItems = null;

  const els = {
    login: $('#login-view'), app: $('#app-view'),
    loginForm: $('#login-form'), loginPassword: $('#login-password'),
    loginError: $('#login-error'), loginSubmit: $('#login-submit'),
    folderList: $('#folder-list'), title: $('#view-title'), sub: $('#view-sub'),
    list: $('#bm-list'), empty: $('#empty'), more: $('#show-more'),
    headActions: $('#head-actions'), addBm: $('#add-bm'),
    renameFolder: $('#rename-folder'), deleteFolder: $('#delete-folder'),
    sort: $('#sort'), selectToggle: $('#select-toggle'),
    bulk: $('#bulkbar'), bulkCount: $('#bulk-count'),
    bulkMove: $('#bulk-move'), bulkDelete: $('#bulk-delete'),
    search: $('#search'), moreBtn: $('#more-btn'), moreMenu: $('#more-menu'),
    scrim: $('#scrim'), modal: $('#modal'),
  };

  const folderById = (id) => state.folders.find((f) => f.id === id);
  const folderName = (id) => (folderById(id) || {}).name || 'that folder';
  const itemKey = (fid, id) => `${fid}:${id}`;
  const refOf = (bm) => ({ folder_id: bm.folder_id, id: bm.id });

  function bumpCount(fid, delta) {
    const folder = folderById(fid);
    if (folder) folder.count = Math.max(0, folder.count + delta);
  }

  function findAny(fid, id) {
    const cached = (state.cache.get(fid) || []).find((b) => b.id === id);
    if (cached) return cached;
    return state.search ? state.search.results.find((b) => b.id === id) : undefined;
  }

  function currentList() {
    if (state.search) return state.search.results;
    return state.cache.get(state.currentId) || [];
  }

  function sortedList(list) {
    const copy = list.slice();
    const byName = (a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true });
    switch (state.sort) {
      case 'old': copy.sort((a, b) => a.added - b.added); break;
      case 'az': copy.sort(byName); break;
      case 'za': copy.sort((a, b) => byName(b, a)); break;
      default: copy.sort((a, b) => b.added - a.added);
    }
    return copy;
  }

  // -------------------------------------------------------------------- api
  async function api(path, opts = {}) {
    const init = { method: opts.method || 'GET', credentials: 'same-origin', headers: {} };
    if (opts.json !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.json);
    }
    if (opts.body !== undefined) init.body = opts.body;
    let res;
    try {
      res = await fetch('/api' + path, init);
    } catch {
      throw new Error("Couldn't reach the server. Check your connection and try again.");
    }
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    if (res.status === 401 && !opts.quiet401) {
      showLogin();
      throw new Error('Your session ended. Sign in again.');
    }
    if (!res.ok) throw new Error((data && data.error) || `Something went wrong (error ${res.status}).`);
    return data;
  }

  async function guarded(task) {
    try { return await task(); } catch (err) { toast(err.message, 'error'); return undefined; }
  }

  function toast(message, kind = '') {
    const node = h('div', { class: 'toast ' + kind, role: kind === 'error' ? 'alert' : 'status' }, message);
    $('#toasts').append(node);
    setTimeout(() => node.remove(), kind === 'error' ? 6500 : 3500);
  }

  // ----------------------------------------------------------------- dialog
  // Builds a small form dialog. Resolves with onSubmit's result (or the field
  // values), or null when the person cancels.
  function askForm({ title, intro, fields = [], submit = 'Save', danger = false, onSubmit }) {
    return new Promise((resolve) => {
      const dlg = els.modal;
      const inputs = {};
      const errorBox = h('p', { class: 'error', role: 'alert', hidden: true });
      const form = h('form', { class: 'modal-form', novalidate: true });
      form.append(h('h2', {}, title));
      if (intro) form.append(h('p', { class: 'muted' }, intro));

      for (const f of fields) {
        let input;
        if (f.type === 'select') {
          input = h('select', { name: f.name },
            f.options.map((o) => h('option', { value: o.value, selected: o.value === f.value }, o.label)));
        } else if (f.type === 'file') {
          input = h('input', { type: 'file', name: f.name, accept: f.accept });
        } else {
          input = h('input', {
            type: 'text', name: f.name, value: f.value || '', placeholder: f.placeholder || '',
            maxlength: f.maxlength, autocomplete: 'off', inputmode: f.inputmode, spellcheck: false,
          });
        }
        inputs[f.name] = input;
        form.append(h('label', { class: 'field' }, h('span', {}, f.label), input,
          f.hint ? h('small', { class: 'muted' }, f.hint) : null));
      }

      const cancel = h('button', { type: 'button', class: 'btn' }, 'Cancel');
      const ok = h('button', { type: 'submit', class: 'btn ' + (danger ? 'danger' : 'primary') }, submit);
      form.append(errorBox, h('div', { class: 'modal-actions' }, cancel, ok));

      let finished = false;
      const onClose = () => finish(null);
      const finish = (value) => {
        if (finished) return;
        finished = true;
        dlg.removeEventListener('close', onClose);
        if (dlg.open) dlg.close();
        dlg.replaceChildren();
        resolve(value);
      };

      cancel.addEventListener('click', () => finish(null));
      dlg.addEventListener('close', onClose);
      dlg.onclick = (event) => { if (event.target === dlg) finish(null); };

      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const values = {};
        for (const f of fields) {
          const input = inputs[f.name];
          values[f.name] = f.type === 'file' ? input.files[0] : f.type === 'select' ? input.value : input.value.trim();
          const problem = f.required && !values[f.name]
            ? (f.type === 'file' ? 'Choose a file.' : `Enter ${f.label.toLowerCase()}.`)
            : null;
          if (problem) {
            errorBox.textContent = problem;
            errorBox.hidden = false;
            input.focus();
            return;
          }
        }
        ok.disabled = true;
        errorBox.hidden = true;
        try {
          const result = onSubmit ? await onSubmit(values) : values;
          finish(result === undefined ? true : result);
        } catch (err) {
          errorBox.textContent = err.message;
          errorBox.hidden = false;
          ok.disabled = false;
        }
      });

      dlg.setAttribute('aria-label', title);
      dlg.replaceChildren(form);
      dlg.showModal();
      const first = form.querySelector('input, select');
      if (first) {
        first.focus();
        if (first.type === 'text') first.select();
      } else {
        ok.focus();
      }
    });
  }

  const folderOptions = (excludeIds = []) =>
    state.folders.filter((f) => !excludeIds.includes(f.id)).map((f) => ({ value: f.id, label: f.name }));

  // ---------------------------------------------------------------- render
  function renderFolders() {
    els.folderList.replaceChildren(...state.folders.map((f) => {
      const active = f.id === state.currentId && !state.search;
      return h('li', {},
        h('button', {
          type: 'button',
          class: 'folder' + (active ? ' active' : ''),
          'aria-current': active ? 'true' : false,
          dataset: { id: f.id },
        }, h('span', { class: 'folder-name' }, f.name), h('span', { class: 'count' }, f.count.toLocaleString())));
    }));
  }

  function bookmarkRow(bm) {
    const key = itemKey(bm.folder_id, bm.id);
    const picked = state.selected.has(key);
    const host = hostOf(bm.url);
    const row = h('li', {
      class: 'bm' + (picked ? ' selected' : ''),
      draggable: true,
      dataset: { fid: bm.folder_id, id: bm.id },
    });
    if (state.selectMode) {
      row.append(h('input', { type: 'checkbox', class: 'pick', checked: picked, 'aria-label': `Select ${bm.title}` }));
    }
    row.append(
      h('span', { class: 'tile tone-' + toneOf(host), 'aria-hidden': 'true' }, (host[0] || '?').toUpperCase()),
      h('div', { class: 'bm-main' },
        h('a', { class: 'bm-title', href: bm.url, target: '_blank', rel: 'noopener noreferrer' }, bm.title),
        h('span', { class: 'bm-url' }, shortUrl(bm.url)),
        state.search ? h('span', { class: 'bm-folder' }, bm.folder_name || folderName(bm.folder_id)) : null),
      h('div', { class: 'bm-actions' },
        iconButton('rename', 'Rename'),
        iconButton('edit', 'Edit'),
        iconButton('move', 'Move to another folder'),
        iconButton('delete', 'Delete', 'warn')));
    return row;
  }

  function renderBulk() {
    els.bulk.hidden = !state.selectMode;
    els.selectToggle.textContent = state.selectMode ? 'Done selecting' : 'Select';
    const n = state.selected.size;
    els.bulkCount.textContent = n === 0 ? 'Nothing selected' : `${plural(n, 'bookmark', 'bookmarks')} selected`;
    els.bulkMove.disabled = n === 0;
    els.bulkDelete.disabled = n === 0;
  }

  function renderEmpty(searching, folder) {
    els.empty.replaceChildren();
    if (searching) {
      els.empty.append(
        h('h2', {}, `Nothing matches “${state.search.q}”`),
        h('p', {}, 'Try fewer words. Search looks at names and web addresses in every folder.'));
    } else if (!folder) {
      els.empty.append(
        h('h2', {}, 'No folders yet'),
        h('p', {}, 'Create a folder to start saving bookmarks.'),
        h('button', { type: 'button', class: 'btn primary', onclick: newFolder }, 'New folder'));
    } else {
      els.empty.append(
        h('h2', {}, `No bookmarks in ${folder.name} yet`),
        h('p', {}, 'Add a link, drag bookmarks here from another folder, or import a browser bookmarks file.'),
        h('button', { type: 'button', class: 'btn primary', onclick: () => addBookmark() }, 'Add bookmark'));
    }
  }

  function renderMain() {
    const searching = Boolean(state.search);
    const folder = folderById(state.currentId);
    const items = sortedList(currentList());

    els.title.textContent = searching ? `Results for “${state.search.q}”` : (folder ? folder.name : 'Bookmarks');
    if (searching) {
      const s = state.search;
      els.sub.textContent = s.loading ? 'Searching…'
        : s.total > s.results.length
          ? `Showing the newest ${s.results.length.toLocaleString()} of ${s.total.toLocaleString()} matches`
          : plural(s.total, 'match', 'matches');
    } else if (state.loadingId === state.currentId && state.currentId) {
      els.sub.textContent = 'Loading…';
    } else {
      els.sub.textContent = folder ? plural(items.length, 'bookmark', 'bookmarks') : '';
    }

    els.headActions.hidden = searching || !folder;

    const visible = items.slice(0, state.shown);
    els.list.replaceChildren(...visible.map(bookmarkRow));

    const busy = searching
      ? state.search.loading
      : Boolean(state.currentId) && state.loadingId === state.currentId;
    els.empty.hidden = busy || items.length > 0;
    if (!els.empty.hidden) renderEmpty(searching, folder);

    const left = items.length - visible.length;
    els.more.hidden = left <= 0;
    els.more.textContent = `Show ${Math.min(left, PAGE)} more (${left.toLocaleString()} left)`;

    els.sort.value = state.sort;
    renderBulk();
  }

  function renderAll() {
    renderFolders();
    renderMain();
  }

  // ------------------------------------------------------------ navigation
  function closeDrawer() {
    document.body.classList.remove('drawer-open');
    els.scrim.hidden = true;
  }

  function clearSelection() {
    state.selected.clear();
  }

  async function loadFolder(fid, { force = false } = {}) {
    if (!force && state.cache.has(fid)) return;
    state.loadingId = fid;
    renderMain();
    try {
      const rows = await api(`/folders/${encodeURIComponent(fid)}/bookmarks`);
      state.cache.set(fid, rows);
    } finally {
      if (state.loadingId === fid) state.loadingId = null;
    }
  }

  // Keep an open folder in sync with changes made elsewhere (another tab,
  // browser, or device) without the person having to reload the page.
  const REFRESH_MS = 20000;
  let refreshing = false;

  async function silentRefresh() {
    if (refreshing || document.hidden) return;
    refreshing = true;
    try {
      if (state.currentId && !state.search) {
        const rows = await api(`/folders/${encodeURIComponent(state.currentId)}/bookmarks`, { quiet401: true });
        state.cache.set(state.currentId, rows);
        if (state.currentId && !state.search) renderMain();
      }
      const folders = await api('/folders', { quiet401: true });
      for (const f of folders) {
        const existing = folderById(f.id);
        if (existing) existing.count = f.count;
      }
      renderFolders();
    } catch {
      // A quiet background refresh shouldn't interrupt the person; the next
      // real action (clicking a folder, adding a bookmark, etc.) will still
      // surface a login prompt or error if the session actually ended.
    } finally {
      refreshing = false;
    }
  }

  function startAutoRefresh() {
    setInterval(silentRefresh, REFRESH_MS);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) silentRefresh();
    });
    window.addEventListener('focus', silentRefresh);
  }

  async function selectFolder(fid) {
    state.search = null;
    state.searchToken++;
    els.search.value = '';
    state.currentId = fid;
    state.shown = PAGE;
    clearSelection();
    store.set('bm.folder', fid);
    closeDrawer();
    renderAll();
    await guarded(() => loadFolder(fid));
    if (state.currentId === fid && !state.search) renderAll();
  }

  let searchTimer = null;
  function onSearchInput() {
    clearTimeout(searchTimer);
    const q = els.search.value.trim();
    if (q.length < 2) {
      if (state.search) {
        state.search = null;
        state.searchToken++;
        state.shown = PAGE;
        clearSelection();
        renderAll();
      }
      return;
    }
    searchTimer = setTimeout(() => runSearch(q), 300);
  }

  async function runSearch(q) {
    const token = ++state.searchToken;
    state.search = { q, results: [], total: 0, loading: true };
    state.shown = PAGE;
    clearSelection();
    renderAll();
    try {
      const data = await api('/search?q=' + encodeURIComponent(q));
      if (token !== state.searchToken) return;
      state.search = { q, results: data.results, total: data.total, loading: false };
    } catch (err) {
      if (token !== state.searchToken) return;
      state.search = { q, results: [], total: 0, loading: false };
      toast(err.message, 'error');
    }
    renderAll();
  }

  // -------------------------------------------------- local state updates
  function removeLocal(fid, id) {
    const rows = state.cache.get(fid);
    if (rows) {
      const index = rows.findIndex((b) => b.id === id);
      if (index >= 0) rows.splice(index, 1);
    }
    if (state.search) {
      const before = state.search.results.length;
      state.search.results = state.search.results.filter((b) => b.id !== id);
      if (state.search.results.length < before) state.search.total = Math.max(0, state.search.total - 1);
    }
    bumpCount(fid, -1);
    state.selected.delete(itemKey(fid, id));
  }

  function moveLocal(fid, id, toFid) {
    if (fid === toFid) return;
    const snapshot = findAny(fid, id);
    const rows = state.cache.get(fid);
    if (rows) {
      const index = rows.findIndex((b) => b.id === id);
      if (index >= 0) rows.splice(index, 1);
    }
    const destination = state.cache.get(toFid);
    if (destination && snapshot) {
      destination.push({ id, folder_id: toFid, title: snapshot.title, url: snapshot.url, added: snapshot.added });
    }
    if (state.search) {
      const hit = state.search.results.find((b) => b.id === id);
      if (hit) { hit.folder_id = toFid; hit.folder_name = folderName(toFid); }
    }
    bumpCount(fid, -1);
    bumpCount(toFid, 1);
    state.selected.delete(itemKey(fid, id));
  }

  function patchLocal(fid, id, patch) {
    const rows = state.cache.get(fid);
    const row = rows && rows.find((b) => b.id === id);
    if (row) Object.assign(row, patch);
    if (state.search) {
      const hit = state.search.results.find((b) => b.id === id);
      if (hit) Object.assign(hit, patch);
    }
  }

  // ------------------------------------------------------ bookmark actions
  async function addBookmark() {
    const defaultFolder = state.currentId || (state.folders[0] && state.folders[0].id);
    if (!defaultFolder) return;
    const result = await askForm({
      title: 'Add bookmark',
      fields: [
        { name: 'url', label: 'Web address', placeholder: 'https://example.com', required: true, inputmode: 'url', maxlength: 4000 },
        { name: 'title', label: 'Name', hint: 'Leave blank to use the site name.', maxlength: 300 },
        { name: 'folder', label: 'Folder', type: 'select', value: defaultFolder, options: folderOptions() },
      ],
      submit: 'Save bookmark',
      onSubmit: async (v) => api(`/folders/${encodeURIComponent(v.folder)}/bookmarks`, {
        method: 'POST', json: { url: v.url, title: v.title },
      }),
    });
    if (!result || result === true) return;
    const rows = state.cache.get(result.folder_id);
    if (rows) rows.push(result);
    bumpCount(result.folder_id, 1);
    renderAll();
    toast(result.folder_id === state.currentId ? 'Bookmark saved' : `Saved to ${folderName(result.folder_id)}`);
  }

  async function renameBookmark(bm) {
    const result = await askForm({
      title: 'Rename bookmark',
      intro: 'Only the name changes. The saved web address stays the same.',
      fields: [{ name: 'title', label: 'Name', value: bm.title, required: true, maxlength: 300 }],
      submit: 'Save name',
      onSubmit: async (v) => api(`/folders/${encodeURIComponent(bm.folder_id)}/bookmarks/${encodeURIComponent(bm.id)}`, {
        method: 'PUT', json: { title: v.title },
      }),
    });
    if (!result || result === true) return;
    patchLocal(bm.folder_id, bm.id, { title: result.title });
    renderMain();
    toast('Renamed');
  }

  async function editBookmark(bm) {
    const result = await askForm({
      title: 'Edit bookmark',
      fields: [
        { name: 'title', label: 'Name', value: bm.title, required: true, maxlength: 300 },
        { name: 'url', label: 'Web address', value: bm.url, required: true, inputmode: 'url', maxlength: 4000 },
        { name: 'folder', label: 'Folder', type: 'select', value: bm.folder_id, options: folderOptions() },
      ],
      submit: 'Save changes',
      onSubmit: async (v) => api(`/folders/${encodeURIComponent(bm.folder_id)}/bookmarks/${encodeURIComponent(bm.id)}`, {
        method: 'PUT', json: { title: v.title, url: v.url, folder_id: v.folder },
      }),
    });
    if (!result || result === true) return;
    const from = bm.folder_id;
    patchLocal(from, bm.id, { title: result.title, url: result.url });
    if (result.folder_id !== from) moveLocal(from, bm.id, result.folder_id);
    renderAll();
    toast('Changes saved');
  }

  async function moveItems(items) {
    if (!items.length) return;
    const sources = [...new Set(items.map((i) => i.folder_id))];
    const options = folderOptions(sources.length === 1 ? sources : []);
    if (!options.length) { toast('Create another folder to move bookmarks into.', 'error'); return; }
    const count = items.length;
    const result = await askForm({
      title: count === 1 ? 'Move bookmark' : `Move ${plural(count, 'bookmark', 'bookmarks')}`,
      fields: [{ name: 'to', label: 'Move to folder', type: 'select', value: options[0].value, options }],
      submit: 'Move',
      onSubmit: async (v) => {
        const data = await api('/bookmarks/bulk', { method: 'POST', json: { action: 'move', items, to: v.to } });
        return { to: v.to, count: data.count };
      },
    });
    if (!result || result === true) return;
    for (const item of items) moveLocal(item.folder_id, item.id, result.to);
    renderAll();
    toast(`Moved ${plural(items.length, 'bookmark', 'bookmarks')} to ${folderName(result.to)}`);
  }

  async function deleteItems(items) {
    if (!items.length) return;
    const single = items.length === 1 ? findAny(items[0].folder_id, items[0].id) : null;
    const ok = await askForm({
      title: single ? `Delete “${single.title}”?` : `Delete ${plural(items.length, 'bookmark', 'bookmarks')}?`,
      intro: 'This can’t be undone. Export your bookmarks first if you want a backup.',
      submit: single ? 'Delete bookmark' : 'Delete bookmarks',
      danger: true,
      onSubmit: async () => {
        if (single) {
          await api(`/folders/${encodeURIComponent(single.folder_id)}/bookmarks/${encodeURIComponent(single.id)}`, { method: 'DELETE' });
        } else {
          await api('/bookmarks/bulk', { method: 'POST', json: { action: 'delete', items } });
        }
        return true;
      },
    });
    if (!ok) return;
    for (const item of items) removeLocal(item.folder_id, item.id);
    renderAll();
    toast(items.length === 1 ? 'Bookmark deleted' : `Deleted ${plural(items.length, 'bookmark', 'bookmarks')}`);
  }

  // -------------------------------------------------------- folder actions
  async function newFolder() {
    const result = await askForm({
      title: 'New folder',
      fields: [{ name: 'name', label: 'Folder name', required: true, maxlength: 80 }],
      submit: 'Create folder',
      onSubmit: async (v) => api('/folders', { method: 'POST', json: { name: v.name } }),
    });
    if (!result || result === true) return;
    state.folders.push(result);
    state.cache.set(result.id, []);
    await selectFolder(result.id);
    toast(`Created ${result.name}`);
  }

  async function renameCurrentFolder() {
    const folder = folderById(state.currentId);
    if (!folder) return;
    const result = await askForm({
      title: 'Rename folder',
      fields: [{ name: 'name', label: 'Folder name', value: folder.name, required: true, maxlength: 80 }],
      submit: 'Save name',
      onSubmit: async (v) => api(`/folders/${encodeURIComponent(folder.id)}`, { method: 'PUT', json: { name: v.name } }),
    });
    if (!result || result === true) return;
    folder.name = result.name;
    renderAll();
    toast('Folder renamed');
  }

  async function deleteCurrentFolder() {
    const folder = folderById(state.currentId);
    if (!folder) return;
    const others = folderOptions([folder.id]);
    const hasItems = folder.count > 0;
    const fields = hasItems ? [{
      name: 'move_to',
      label: `What should happen to its ${plural(folder.count, 'bookmark', 'bookmarks')}?`,
      type: 'select',
      value: '',
      options: [{ value: '', label: 'Delete them with the folder' }, ...others.map((o) => ({ value: o.value, label: `Move them to ${o.label}` }))],
    }] : [];
    const result = await askForm({
      title: `Delete “${folder.name}”?`,
      intro: hasItems ? 'This can’t be undone.' : 'This folder is empty.',
      fields,
      submit: 'Delete folder',
      danger: true,
      onSubmit: async (v) => {
        const query = v.move_to ? `?move_to=${encodeURIComponent(v.move_to)}` : '';
        await api(`/folders/${encodeURIComponent(folder.id)}${query}`, { method: 'DELETE' });
        return { moveTo: v.move_to || '' };
      },
    });
    if (!result || result === true) return;
    state.folders = state.folders.filter((f) => f.id !== folder.id);
    state.cache.delete(folder.id);
    if (result.moveTo) {
      bumpCount(result.moveTo, folder.count);
      state.cache.delete(result.moveTo);
    }
    const next = result.moveTo || (state.folders[0] && state.folders[0].id) || null;
    state.currentId = next;
    if (next) await selectFolder(next); else renderAll();
    toast(`Deleted ${folder.name}`);
  }

  // --------------------------------------------------------- import/export
  async function refreshAll() {
    state.cache.clear();
    state.search = null;
    els.search.value = '';
    clearSelection();
    state.folders = await api('/folders');
    const keep = state.folders.find((f) => f.id === state.currentId) || state.folders[0];
    state.currentId = keep ? keep.id : null;
    renderAll();
    if (keep) await selectFolder(keep.id);
  }

  async function importBookmarks() {
    const result = await askForm({
      title: 'Import bookmarks',
      intro: 'Choose the HTML file you exported from Chrome, Edge, Firefox or Safari. Your current bookmarks stay as they are, and links already saved in the same folder are skipped.',
      fields: [
        { name: 'file', label: 'Bookmarks file', type: 'file', accept: '.html,.htm,text/html', required: true },
        {
          name: 'nested', label: 'Folders inside folders', type: 'select', value: 'leaf',
          options: [
            { value: 'leaf', label: 'Use the innermost folder name' },
            { value: 'path', label: 'Keep the full path, like Music / Rap' },
          ],
        },
      ],
      submit: 'Import',
      onSubmit: async (v) => {
        if (v.file.size > MAX_IMPORT_BYTES) {
          throw new Error('That file is larger than 4 MB. Split the export into smaller files and import them one at a time.');
        }
        return api('/import?nested=' + encodeURIComponent(v.nested), { method: 'POST', body: v.file });
      },
    });
    if (!result || result === true) return;
    await guarded(refreshAll);
    const parts = [`Imported ${plural(result.added, 'bookmark', 'bookmarks')}`];
    if (result.folders_created) parts.push(`${plural(result.folders_created, 'new folder', 'new folders')}`);
    if (result.duplicates) parts.push(`${plural(result.duplicates, 'duplicate', 'duplicates')} skipped`);
    if (result.skipped_unsupported) parts.push(`${plural(result.skipped_unsupported, 'unsupported link', 'unsupported links')} skipped`);
    toast(parts.join(', '));
  }

  // ------------------------------------------------------------------ auth
  function showLogin(message) {
    if (els.modal.open) els.modal.close();
    clearTimeout(searchTimer);
    state.folders = [];
    state.cache.clear();
    state.search = null;
    state.currentId = null;
    clearSelection();
    els.list.replaceChildren();
    els.folderList.replaceChildren();
    closeDrawer();
    els.app.hidden = true;
    els.login.hidden = false;
    els.loginPassword.value = '';
    els.loginSubmit.disabled = false;
    els.loginError.hidden = !message;
    if (message) els.loginError.textContent = message;
    els.loginPassword.focus();
  }

  async function boot() {
    els.login.hidden = true;
    els.app.hidden = false;
    state.selectMode = false;
    try {
      state.folders = await api('/folders');
    } catch (err) {
      toast(err.message, 'error');
      return;
    }
    const saved = store.get('bm.folder');
    const start = state.folders.find((f) => f.id === saved) || state.folders[0];
    state.currentId = start ? start.id : null;
    renderAll();
    if (start) await selectFolder(start.id);
  }

  async function logout() {
    await guarded(() => api('/logout', { method: 'POST', quiet401: true }));
    showLogin();
  }

  // ---------------------------------------------------------------- events
  els.loginForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    els.loginSubmit.disabled = true;
    els.loginError.hidden = true;
    try {
      await api('/login', { method: 'POST', json: { password: els.loginPassword.value }, quiet401: true });
      els.loginPassword.value = '';
      await boot();
    } catch (err) {
      els.loginError.textContent = err.message;
      els.loginError.hidden = false;
      els.loginSubmit.disabled = false;
      els.loginPassword.select();
    }
  });

  els.folderList.addEventListener('click', (event) => {
    const button = event.target.closest('button.folder');
    if (button) selectFolder(button.dataset.id);
  });

  els.list.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-act]');
    if (!button) return;
    const row = button.closest('li.bm');
    const bm = row && findAny(row.dataset.fid, row.dataset.id);
    if (!bm) return;
    const act = button.dataset.act;
    if (act === 'rename') renameBookmark(bm);
    else if (act === 'edit') editBookmark(bm);
    else if (act === 'move') moveItems([refOf(bm)]);
    else if (act === 'delete') deleteItems([refOf(bm)]);
  });

  els.list.addEventListener('change', (event) => {
    if (!event.target.classList.contains('pick')) return;
    const row = event.target.closest('li.bm');
    const key = itemKey(row.dataset.fid, row.dataset.id);
    if (event.target.checked) state.selected.set(key, { folder_id: row.dataset.fid, id: row.dataset.id });
    else state.selected.delete(key);
    row.classList.toggle('selected', event.target.checked);
    renderBulk();
  });

  // Drag bookmarks onto a folder in the sidebar to move them.
  els.list.addEventListener('dragstart', (event) => {
    const row = event.target.closest && event.target.closest('li.bm');
    if (!row) return;
    const key = itemKey(row.dataset.fid, row.dataset.id);
    dragItems = state.selectMode && state.selected.has(key)
      ? [...state.selected.values()]
      : [{ folder_id: row.dataset.fid, id: row.dataset.id }];
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', 'bookmarks');
  });
  els.list.addEventListener('dragend', () => {
    dragItems = null;
    els.folderList.querySelectorAll('.drop-target').forEach((n) => n.classList.remove('drop-target'));
  });
  els.folderList.addEventListener('dragover', (event) => {
    const target = event.target.closest('button.folder');
    if (!dragItems || !target) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    target.classList.add('drop-target');
  });
  els.folderList.addEventListener('dragleave', (event) => {
    const target = event.target.closest('button.folder');
    if (target) target.classList.remove('drop-target');
  });
  els.folderList.addEventListener('drop', async (event) => {
    const target = event.target.closest('button.folder');
    if (!dragItems || !target) return;
    event.preventDefault();
    target.classList.remove('drop-target');
    const to = target.dataset.id;
    const items = dragItems.filter((i) => i.folder_id !== to);
    dragItems = null;
    if (!items.length) return;
    await guarded(async () => {
      await api('/bookmarks/bulk', { method: 'POST', json: { action: 'move', items, to } });
      for (const item of items) moveLocal(item.folder_id, item.id, to);
      renderAll();
      toast(`Moved ${plural(items.length, 'bookmark', 'bookmarks')} to ${folderName(to)}`);
    });
  });

  els.addBm.addEventListener('click', addBookmark);
  els.renameFolder.addEventListener('click', renameCurrentFolder);
  els.deleteFolder.addEventListener('click', deleteCurrentFolder);
  $('#new-folder').addEventListener('click', newFolder);

  els.sort.addEventListener('change', () => {
    state.sort = els.sort.value;
    store.set('bm.sort', state.sort);
    renderMain();
  });

  els.more.addEventListener('click', () => {
    state.shown += PAGE;
    renderMain();
  });

  els.selectToggle.addEventListener('click', () => {
    state.selectMode = !state.selectMode;
    if (!state.selectMode) clearSelection();
    renderMain();
  });
  $('#bulk-done').addEventListener('click', () => {
    state.selectMode = false;
    clearSelection();
    renderMain();
  });
  $('#bulk-all').addEventListener('click', () => {
    for (const bm of sortedList(currentList()).slice(0, state.shown)) {
      state.selected.set(itemKey(bm.folder_id, bm.id), refOf(bm));
    }
    renderMain();
  });
  els.bulkMove.addEventListener('click', () => moveItems([...state.selected.values()]));
  els.bulkDelete.addEventListener('click', () => deleteItems([...state.selected.values()]));

  els.search.addEventListener('input', onSearchInput);

  $('#menu-btn').addEventListener('click', () => {
    const open = document.body.classList.toggle('drawer-open');
    els.scrim.hidden = !open;
  });
  els.scrim.addEventListener('click', closeDrawer);

  function setMenu(open) {
    els.moreMenu.hidden = !open;
    els.moreBtn.setAttribute('aria-expanded', String(open));
  }
  els.moreBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    setMenu(els.moreMenu.hidden);
  });
  els.moreMenu.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-act]');
    setMenu(false);
    if (!button) return;
    if (button.dataset.act === 'import') importBookmarks();
    else if (button.dataset.act === 'logout') logout();
  });
  document.addEventListener('click', (event) => {
    if (!els.moreMenu.hidden && !event.target.closest('.menu-wrap')) setMenu(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { setMenu(false); closeDrawer(); }
  });

  // ------------------------------------------------------------------ start
  (async () => {
    try {
      const status = await api('/session', { quiet401: true });
      if (status.authenticated) await boot();
      else showLogin();
    } catch (err) {
      showLogin(err.message);
    }
    startAutoRefresh();
  })();
})();
