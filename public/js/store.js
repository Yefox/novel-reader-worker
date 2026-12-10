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

  return {
    get, set, books, getBook, saveBook, removeBook, clearBooks,
    addBookmark, removeBookmark, prefs, setPrefs
  };
})();
