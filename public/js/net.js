/* 网络资源：书源管理、搜索、书架、网络书阅读调度。依赖 Store 与 SourceEngine。 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  let netMode = 'shelf';       // shelf | search
  let searchResults = [];
  let searchPage = 1;
  let currentNetBook = null;   // { sourceUrl, bookUrl, name, chapters, index }
  let hooks = {};

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function enabledSources() {
    return Object.values(Store.sources()).filter((s) => s.enabled !== false);
  }

  function setStatus(ok, text) {
    const dot = $('netStatusDot'), txt = $('netStatusText');
    if (!dot || !txt) return;
    dot.className = 'status-dot' + (ok === null ? '' : ok ? ' on' : ' err');
    txt.textContent = text;
  }

  // --------------------------------------------------------------- 书源管理 --
  function renderSourceList() {
    const box = $('sourceList');
    if (!box) return;
    const list = Object.values(Store.sources());
    if (!list.length) {
      box.innerHTML = '<div class="empty-hint" style="padding:18px">还没有书源，请在上方导入。</div>';
      return;
    }
    box.innerHTML = '';
    list.forEach((s) => {
      const row = document.createElement('div');
      row.className = 'source-row';
      row.innerHTML =
        '<div class="source-row-main">' +
          '<div class="source-row-name">' + esc(s.bookSourceName || s.bookSourceUrl) + '</div>' +
          '<div class="source-row-url">' + esc(s.bookSourceUrl) + '</div>' +
        '</div>' +
        '<button class="source-toggle ' + (s.enabled !== false ? 'on' : '') + '">' +
          (s.enabled !== false ? '启用' : '停用') + '</button>' +
        '<button class="source-del" title="删除">×</button>';
      row.querySelector('.source-toggle').onclick = () => {
        s.enabled = s.enabled === false;
        Store.saveSource(s);
        renderSourceList();
        renderList();
      };
      row.querySelector('.source-del').onclick = () => {
        if (!confirm('删除书源「' + (s.bookSourceName || s.bookSourceUrl) + '」？')) return;
        Store.removeSource(s.bookSourceUrl);
        renderSourceList();
        renderList();
      };
      box.appendChild(row);
    });
  }

  function openSourceModal() {
    $('sourceModal').hidden = false;
    $('sourceMsg').textContent = '';
    $('sourceMsg').className = 'modal-msg';
    renderSourceList();
  }
  function closeSourceModal() { $('sourceModal').hidden = true; }

  function doImport(text) {
    let data;
    try { data = JSON.parse(text); }
    catch (e) {
      $('sourceMsg').className = 'modal-msg err';
      $('sourceMsg').textContent = 'JSON 解析失败：' + e.message;
      return;
    }
    let list = Array.isArray(data) ? data : [data];
    // 兼容订阅返回 {sources:[...]} 或 {data:[...]}
    if (!Array.isArray(list) && data && typeof data === 'object') {
      list = data.sources || data.data || [data];
    }
    const n = Store.importSources(list);
    $('sourceMsg').className = 'modal-msg ' + (n ? 'ok' : 'err');
    $('sourceMsg').textContent = n ? ('已导入 ' + n + ' 个书源') : '未识别到有效书源';
    if (n) {
      $('sourceJson').value = '';
      renderSourceList();
      renderList();
      setStatus(true, '已导入 ' + Object.keys(Store.sources()).length + ' 个书源');
    }
  }

  async function importFromUrl() {
    const url = $('sourceUrl').value.trim();
    if (!url) { $('sourceMsg').textContent = '请填写订阅地址'; return; }
    $('sourceMsg').className = 'modal-msg';
    $('sourceMsg').textContent = '正在获取订阅…';
    try {
      const resp = await fetch('/api/proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url })
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || ('HTTP ' + resp.status));
      doImport(data.text || '');
      if (data.text) $('sourceUrl').value = '';
    } catch (e) {
      $('sourceMsg').className = 'modal-msg err';
      $('sourceMsg').textContent = '导入失败：' + e.message;
    }
  }

  // ------------------------------------------------------------------ 搜索 --
  async function doSearch(keyword, reset) {
    const sources = enabledSources();
    if (!sources.length) {
      setStatus(false, '请先导入书源');
      netMode = 'search';
      searchResults = [];
      renderList();
      return;
    }
    if (reset) { searchPage = 1; searchResults = []; }
    netMode = 'search';
    renderList();
    setStatus(null, '正在搜索 ' + sources.length + ' 个书源…');
    const needle = keyword.trim().toLowerCase();

    const tasks = sources.map(async (s) => {
      try {
        const items = await SourceEngine.search(s, keyword, searchPage);
        return items.map((it) => Object.assign(it, { __source: s.bookSourceUrl, __sourceName: s.bookSourceName || s.bookSourceUrl }));
      } catch (e) {
        return [];
      }
    });
    const groups = await Promise.all(tasks);
    const all = [].concat(...groups);
    // 去重（同名 + 同书地址）
    const seen = new Set();
    searchResults = all.filter((it) => {
      const key = (it.name || '') + '|' + (it.bookUrl || '');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).filter((it) => !needle || (it.name || '').toLowerCase().includes(needle));

    setStatus(true, '找到 ' + searchResults.length + ' 本');
    renderList();
  }

  // --------------------------------------------------------------- 列表渲染 --
  function renderList() {
    const list = $('netList');
    if (!list) return;
    list.innerHTML = '';

    if (netMode === 'search') {
      if (!searchResults.length) {
        list.innerHTML = '<div class="empty-hint">没有找到相关书籍。<br>可换个关键词，或检查书源是否有效。</div>';
        return;
      }
      searchResults.forEach((book) => {
        const row = document.createElement('div');
        row.className = 'net-item';
        const cached = Store.getNetBook(book.__source, book.bookUrl);
        const pct = cached && cached.progress ? Math.round(cached.progress * 100) : 0;
        row.innerHTML =
          '<div class="net-cover">' + (book.coverUrl ? '<img src="' + esc(book.coverUrl) + '" alt="" referrerpolicy="no-referrer">' : '书') + '</div>' +
          '<div class="net-meta">' +
            '<div class="net-name">' + esc(book.name) + '</div>' +
            '<div class="net-sub">' + esc(book.author || '未知作者') +
              (book.lastChapter ? ' · ' + esc(book.lastChapter) : '') + '</div>' +
            '<div class="net-sub"><span class="net-tag">' + esc(book.__sourceName) + '</span></div>' +
          '</div>' +
          (pct ? '<div class="net-progress"><i style="width:' + pct + '%"></i></div>' : '');
        row.onclick = () => openBook(book);
        list.appendChild(row);
      });
      return;
    }

    // 书架：本地缓存的网络书
    const books = Store.netBooks();
    if (!books.length) {
      list.innerHTML = '<div class="empty-hint">书架为空。<br>切到「搜索结果」搜书，打开后即加入书架并缓存。</div>';
      return;
    }
    books.forEach((nb) => {
      const row = document.createElement('div');
      row.className = 'net-item';
      const pct = nb.progress ? Math.round(nb.progress * 100) : 0;
      const cachedCount = Object.keys(nb.chapters || {}).length;
      row.innerHTML =
        '<div class="net-cover">书</div>' +
        '<div class="net-meta">' +
          '<div class="net-name">' + esc(nb.name || nb.bookUrl) + '</div>' +
          '<div class="net-sub">' + esc(nb.sourceName || '') + ' · 已缓存 ' + cachedCount + ' 章</div>' +
        '</div>' +
        '<button class="source-del" title="移出书架">×</button>';
      row.onclick = (e) => {
        if (e.target.classList.contains('source-del')) return;
        const source = Store.getSource(nb.sourceUrl);
        openBook({
          name: nb.name, bookUrl: nb.bookUrl, __source: nb.sourceUrl,
          __sourceName: nb.sourceName, book: nb, source
        });
      };
      row.querySelector('.source-del').onclick = (e) => {
        e.stopPropagation();
        if (!confirm('把《' + (nb.name || '这本书') + '》移出书架？缓存的章节也会删除。')) return;
        Store.removeNetBook(nb.sourceUrl, nb.bookUrl);
        renderList();
      };
      list.appendChild(row);
    });
  }

  function setMode(mode) {
    netMode = mode;
    document.querySelectorAll('.net-mode').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
    renderList();
  }

  // --------------------------------------------------------------- 打开书籍 --
  async function openBook(book) {
    const source = book.source || Store.getSource(book.__source);
    if (!source) {
      if (hooks.toast) hooks.toast('找不到该书源，请重新导入');
      return;
    }
    setStatus(null, '正在获取目录…');
    const cached = book.book || Store.getNetBook(book.__source, book.bookUrl) || {};
    let chapters = cached.toc || [];
    let info = { name: book.name, tocUrl: cached.tocUrl || book.bookUrl };
    if (!chapters.length) {
      try {
        info = await SourceEngine.bookInfo(source, book.bookUrl);
        chapters = await SourceEngine.toc(source, book.bookUrl, info);
      } catch (e) {
        setStatus(false, '获取目录失败：' + e.message);
        if (hooks.toast) hooks.toast('获取目录失败：' + e.message);
        return;
      }
    }
    if (!chapters.length) {
      setStatus(false, '未解析到章节');
      if (hooks.toast) hooks.toast('未解析到章节，书源规则可能已失效');
      return;
    }
    const name = book.name || info.name || '网络小说';
    const nb = Store.saveNetBook(book.__source, book.bookUrl, {
      name, sourceName: book.__sourceName || source.bookSourceName,
      toc: chapters, tocUrl: info.tocUrl || book.bookUrl
    });
    currentNetBook = {
      sourceUrl: book.__source,
      bookUrl: book.bookUrl,
      name,
      source,
      chapters,
      index: Math.max(0, Math.min(chapters.length - 1, (nb.lastIndex || 0)))
    };
    setStatus(true, chapters.length + ' 章');
    if (hooks.openReader) {
      hooks.openReader({
        name,
        chapterTitle: chapters[currentNetBook.index].title,
        havePrev: currentNetBook.index > 0,
        haveNext: currentNetBook.index < chapters.length - 1
      });
    }
    await loadChapter(currentNetBook.index);
  }

  async function loadChapter(index) {
    if (!currentNetBook) return;
    const nb = currentNetBook;
    if (index < 0 || index >= nb.chapters.length) return;
    nb.index = index;
    const ch = nb.chapters[index];
    const cached = Store.getNetBook(nb.sourceUrl, nb.bookUrl);
    let text = cached && cached.chapters && cached.chapters[ch.url];
    let fromCache = !!text;
    if (!text) {
      setStatus(null, '正在获取正文…');
      try {
        const result = await SourceEngine.content(nb.source, ch.url);
        text = result.text;
        Store.cacheChapter(nb.sourceUrl, nb.bookUrl, ch.url, text);
      } catch (e) {
        setStatus(false, '正文获取失败：' + e.message);
        if (hooks.showText) hooks.showText('正文获取失败：' + e.message + '\n可稍后重试。');
        return;
      }
    }
    Store.saveNetBook(nb.sourceUrl, nb.bookUrl, { lastIndex: index, progress: index / Math.max(1, nb.chapters.length - 1) });
    setStatus(true, (fromCache ? '已缓存 · ' : '') + (index + 1) + '/' + nb.chapters.length + ' 章');

    if (hooks.showText) hooks.showText(text, ch.title);
    if (hooks.chapterState) {
      hooks.chapterState({
        title: ch.title,
        havePrev: index > 0,
        haveNext: index < nb.chapters.length - 1,
        index, total: nb.chapters.length
      });
    }
    if (hooks.buildToc) hooks.buildToc();
  }

  function goChapter(delta) {
    if (!currentNetBook) return;
    loadChapter(currentNetBook.index + delta);
  }
  function gotoChapter(index) { loadChapter(index); }

  function currentChapters() {
    return currentNetBook ? currentNetBook.chapters.map((c, i) => ({ id: 'n-' + i, label: c.title, position: i })) : [];
  }
  function isNetReading() { return !!currentNetBook; }
  function exitReader() { currentNetBook = null; }

  function bind(h) {
    hooks = h || {};
    $('tabDav') && $('tabDav').addEventListener('click', () => hooks.switchTab && hooks.switchTab('dav'));
    $('tabNet') && $('tabNet').addEventListener('click', () => hooks.switchTab && hooks.switchTab('net'));
    $('btnSourceManage') && $('btnSourceManage').addEventListener('click', openSourceModal);
    $('btnCloseSourceModal') && $('btnCloseSourceModal').addEventListener('click', closeSourceModal);
    $('sourceModalMask') && $('sourceModalMask').addEventListener('click', closeSourceModal);
    $('btnImportSource') && $('btnImportSource').addEventListener('click', () => doImport($('sourceJson').value));
    $('btnImportSourceUrl') && $('btnImportSourceUrl').addEventListener('click', importFromUrl);
    $('btnNetRefresh') && $('btnNetRefresh').addEventListener('click', () => renderList());
    document.querySelectorAll('.net-mode').forEach((b) => {
      b.onclick = () => setMode(b.dataset.mode);
    });
    const input = $('netSearchInput');
    if (input) {
      let timer;
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { clearTimeout(timer); doSearch(input.value, true); }
      });
      input.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(() => { if (input.value.trim()) doSearch(input.value, true); else setMode('shelf'); }, 600);
      });
    }
  }

  window.Net = {
    bind, renderList, openBook, doSearch, setMode,
    goChapter, gotoChapter, loadChapter, currentChapters, isNetReading, exitReader,
    openSourceModal, enabledSources
  };
})();
