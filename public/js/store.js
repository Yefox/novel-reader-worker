/* 本地存储：阅读进度、书签、阅读设置 */
window.Store = (function () {
  const PREFIX = 'nwr:';

  function get(key, fallback) {
    try {
      const raw = localStorage.getItem(PREFIX + key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch { return fallback; }
  }

  function set(key, value) {
    try { localStorage.setItem(PREFIX + key, JSON.stringify(value)); }
    catch (e) { console.warn('[store] write failed', e); }
  }

  function books() { return get('books', {}); }

  function getBook(path) {
    return books()[path] || null;
  }

  function saveBook(path, patch) {
    const all = books();
    const prev = all[path] || {};
    all[path] = Object.assign({
      path,
      name: path.split('/').pop() || path,
      progress: 0,
      position: 0,
      bookmarks: [],
      createdAt: Date.now()
    }, prev, patch, { updatedAt: Date.now() });
    set('books', all);
    return all[path];
  }

  function removeBook(path) {
    const all = books();
    delete all[path];
    set('books', all);
  }

  function clearBooks() { set('books', {}); }

  function addBookmark(path, bookmark) {
    const book = getBook(path) || { path, bookmarks: [] };
    const list = book.bookmarks || [];
    if (!list.some((b) => b.id === bookmark.id)) {
      list.push(bookmark);
      list.sort((a, b) => (a.position || 0) - (b.position || 0));
    }
    return saveBook(path, { bookmarks: list });
  }

  function removeBookmark(path, id) {
    const book = getBook(path);
    if (!book) return;
    saveBook(path, { bookmarks: (book.bookmarks || []).filter((b) => b.id !== id) });
  }

  const DEFAULT_PREFS = {
    fontSize: 20,
    lineHeight: 1.9,
    width: 760,
    theme: 'light',
    paginate: 'scroll'
  };

  function prefs() { return Object.assign({}, DEFAULT_PREFS, get('prefs', {})); }
  function setPrefs(patch) { set('prefs', Object.assign(prefs(), patch)); }

  // ---- 网络书源 ----
  function sources() { return get('sources', {}); }
  function getSource(url) { return sources()[url] || null; }
  function saveSource(source) {
    const all = sources();
    all[source.bookSourceUrl] = Object.assign({ enabled: true }, source, { updatedAt: Date.now() });
    set('sources', all);
    return all[source.bookSourceUrl];
  }
  function removeSource(url) {
    const all = sources();
    delete all[url];
    set('sources', all);
  }
  function importSources(list) {
    let n = 0;
    for (const s of list) {
      if (s && s.bookSourceUrl && (s.searchUrl || s.ruleSearch)) { saveSource(s); n++; }
    }
    return n;
  }
  // 用静态书源文件的内容整体替换本地缓存（书源以文件为准）
  function replaceSources(list) {
    const all = {};
    for (const s of (Array.isArray(list) ? list : [])) {
      if (s && s.bookSourceUrl && (s.searchUrl || s.ruleSearch)) {
        all[s.bookSourceUrl] = Object.assign({ enabled: true }, s, { updatedAt: Date.now() });
      }
    }
    set('sources', all);
    return Object.keys(all).length;
  }

  // ---- 网络书：书架只存来源与目录，不缓存正文 ----
  // key 形如 net:<sourceUrl>|<bookUrl>
  function netKey(sourceUrl, bookUrl) { return 'net:' + sourceUrl + '|' + bookUrl; }
  // 兼容旧数据：读取时剔除历史存入的正文缓存并回写，释放浏览器空间。
  function stripCachedText(v) {
    if (!v || typeof v !== 'object') return v;
    if (v.chapters && typeof v.chapters === 'object' && Object.keys(v.chapters).length) {
      delete v.chapters;
      return v;
    }
    return v;
  }
  function getNetBook(sourceUrl, bookUrl) {
    const key = netKey(sourceUrl, bookUrl);
    const v = get(key, null);
    if (v && v.chapters && typeof v.chapters === 'object' && Object.keys(v.chapters).length) {
      const clean = stripCachedText(v);
      set(key, clean);
      return clean;
    }
    return v;
  }
  function saveNetBook(sourceUrl, bookUrl, patch) {
    const key = netKey(sourceUrl, bookUrl);
    const prev = stripCachedText(get(key, { sourceUrl, bookUrl, toc: [] })) || { sourceUrl, bookUrl, toc: [] };
    const next = Object.assign(prev, patch, { updatedAt: Date.now() });
    set(key, next);
    markShelfDirty(); // 任何书架写入都安排同步到服务端
    return next;
  }
  function removeNetBook(sourceUrl, bookUrl) {
    set(netKey(sourceUrl, bookUrl), null);
    markShelfDirty();
  }
  function netBooks() {
    const out = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.indexOf(PREFIX + 'net:') === 0) {
          const itemKey = k.slice(PREFIX.length);
          let v = get(itemKey, null);
          if (v && v.chapters && typeof v.chapters === 'object' && Object.keys(v.chapters).length) {
            v = stripCachedText(v);
            set(itemKey, v);
          }
          if (v && v.bookUrl) out.push(v);
        }
      }
    } catch { /* ignore */ }
    return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  // -------------------------------------------- 服务端共享书架（WebDAV site/netlistshelf.json） --
  const SHELF_FILE = 'netlistshelf.json';
  let shelfEtag = '';
  let shelfTimer = null;

  function setNetBooks(list) {
    try {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.indexOf(PREFIX + 'net:') === 0) keys.push(k);
      }
      keys.forEach((k) => localStorage.removeItem(k));
      (list || []).forEach((b) => {
        if (b && b.bookUrl && b.sourceUrl) set(netKey(b.sourceUrl, b.bookUrl), b);
      });
    } catch (e) { console.warn('[store] setNetBooks failed', e); }
  }

  // 同一本书取 updatedAt 较大的；本地+远端合并，避免多访客并发互相覆盖
  function mergeNetBooks(local, remote) {
    const map = new Map();
    (local || []).concat(remote || []).forEach((b) => {
      if (!b || !b.bookUrl || !b.sourceUrl) return;
      const k = b.sourceUrl + '|' + b.bookUrl;
      const prev = map.get(k);
      if (!prev || (b.updatedAt || 0) > (prev.updatedAt || 0)) map.set(k, b);
    });
    return Array.from(map.values());
  }

  async function saveShelfToServer() {
    const books = netBooks().map((b) => { const c = Object.assign({}, b); delete c.chapters; return c; });
    const data = { version: 1, updatedAt: Date.now(), books };
    const put = (etag, payload) => fetch('/api/site', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: SHELF_FILE, data: payload, baseEtag: etag })
    }).then(async (r) => ({ r, j: await r.json().catch(() => ({})) }));
    try {
      let { r, j } = await put(shelfEtag, data);
      if (r.status === 409 && j.conflict) {
        // 别人改过：合并远端后重试一次
        const merged = mergeNetBooks(books, j.data && j.data.books);
        setNetBooks(merged);
        shelfEtag = j.etag || '';
        const retry = { version: 1, updatedAt: Date.now(), books: merged };
        const res2 = await put(shelfEtag, retry);
        r = res2.r; j = res2.j;
      }
      if (!r.ok) return { ok: false, error: j.error || ('HTTP ' + r.status) };
      shelfEtag = j.etag || shelfEtag;
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
  }

  // 防抖：翻章/加书等频繁变更合并成一次写
  function markShelfDirty() {
    clearTimeout(shelfTimer);
    shelfTimer = setTimeout(() => { saveShelfToServer(); }, 800);
  }

  async function loadShelfFromServer() {
    try {
      const r = await fetch('/api/site?file=' + encodeURIComponent(SHELF_FILE), { cache: 'no-store' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return { ok: false, error: j.error || ('HTTP ' + r.status), books: netBooks() };
      shelfEtag = j.etag || '';
      if (j.missing || !j.data || !Array.isArray(j.data.books)) {
        // 服务端还没有书架文件：用本地数据做首次迁移
        if (netBooks().length) await saveShelfToServer();
        return { ok: true, books: netBooks(), migrated: true };
      }
      setNetBooks(j.data.books); // 服务端为准，所有访客看到同一份
      return { ok: true, books: netBooks() };
    } catch (e) { return { ok: false, error: e.message, books: netBooks() }; }
  }

  return {
    get, set, books, getBook, saveBook, removeBook, clearBooks,
    addBookmark, removeBookmark, prefs, setPrefs,
    sources, getSource, saveSource, removeSource, importSources, replaceSources,
    getNetBook, saveNetBook, removeNetBook, netBooks,
    setNetBooks, saveShelfToServer, markShelfDirty, loadShelfFromServer
  };
})();
