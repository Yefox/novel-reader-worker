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
    return next;
  }
  function removeNetBook(sourceUrl, bookUrl) { set(netKey(sourceUrl, bookUrl), null); }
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

  return {
    get, set, books, getBook, saveBook, removeBook, clearBooks,
    addBookmark, removeBookmark, prefs, setPrefs,
    sources, getSource, saveSource, removeSource, importSources, replaceSources,
    getNetBook, saveNetBook, removeNetBook, netBooks
  };
})();
