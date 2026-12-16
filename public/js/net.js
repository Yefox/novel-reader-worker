/* 网络资源：书源加载（来自 shuyuan.json）、搜索、书架、网络书阅读调度。依赖 Store 与 SourceEngine。 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  let netMode = 'shelf';       // shelf | search
  let searchResults = [];
  let searchPage = 1;
  let currentNetBook = null;   // { sourceUrl, bookUrl, name, chapters, index }
  let hooks = {};

  // 批量抓正文的并发与批间延迟：降低被目标站限流（429）的概率
  const SAVE_BATCH_SIZE = 2;
  const SAVE_BATCH_DELAY = 400;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // 旧版本曾把抓取失败写成占位文本存进 TXT，识别出来当作无效正文，触发联网重抓
  // 占位固定格式：[章节名 获取失败：目标站点返回 XXX]，收紧匹配避免误伤含"获取失败"字样的正常正文
  function isFailedPlaceholder(text) {
    return /\[[^\]]{0,80}获取失败：目标站点返回\s*\d{3}[^\]]{0,40}\]/.test(String(text || ''));
  }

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

  // --------------------------------------- 网盘 TXT 存档（webbook/，正文不进 localStorage） --
  // TXT 用 <<<NWR:n>>> 作章节锚点，便于按章读取与增量追加；正文只留在服务器文件里。
  function simpleHash(s) {
    let h = 0;
    for (let i = 0; i < String(s).length; i++) h = ((h << 5) - h + String(s).charCodeAt(i)) | 0;
    return ('000000' + (h >>> 0).toString(16)).slice(-6);
  }
  function savedFileName(name, sourceUrl, bookUrl) {
    const raw = String(name || '网络小说').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 40) || '网络小说';
    return 'webbook/' + raw + '-' + simpleHash(sourceUrl + '|' + bookUrl) + '.txt';
  }
  function savedHeader(name, sourceName, count) {
    return '《' + name + '》\n书源：' + (sourceName || '') + '\n章节：' + count +
      '\n导出：' + new Date().toLocaleString('zh-CN') + '\n';
  }
  function savedBlock(i, ch, text) {
    return '\n<<<NWR:' + i + '>>>\n' + (ch && ch.title ? ch.title : '') + '\n' + String(text || '') + '\n';
  }
  function parseSavedTxt(txt) {
    const out = [];
    const re = /^<<<NWR:(\d+)>>>[ \t]*$/gm;
    let m, prev = null;
    const cut = (start, end) => {
      const seg = String(txt).slice(start, end).replace(/^\r?\n/, '').replace(/\s+$/, '');
      const nl = seg.indexOf('\n');
      return nl >= 0
        ? { title: seg.slice(0, nl).trim(), text: seg.slice(nl + 1).trim() }
        : { title: '', text: seg.trim() };
    };
    while ((m = re.exec(String(txt || ''))) !== null) {
      if (prev) out[prev.i] = cut(prev.start, m.index);
      prev = { i: Number(m[1]), start: m.index + m[0].length };
    }
    if (prev) out[prev.i] = cut(prev.start, String(txt).length);
    return out;
  }
  async function savedApi(method, path, text) {
    if (method === 'GET') {
      const r = await fetch('/api/saved?path=' + encodeURIComponent(path));
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
      return j.missing ? null : j.text;
    }
    const r = await fetch('/api/saved', {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, text: String(text || '') })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  }

  // ------------------------------------------- 书源：来自静态文件 shuyuan.json --
  // 书源随代码部署，前端启动读取；不提供管理界面，也不写入服务端。
  async function loadSources() {
    try {
      const resp = await fetch('/shuyuan.json', { cache: 'no-cache' });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const data = await resp.json();
      let list = Array.isArray(data) ? data : (data && (data.sources || data.data)) || [];
      const n = Store.replaceSources(list);
      setStatus(n > 0, n > 0 ? ('已加载 ' + n + ' 个书源') : '书源文件为空');
      renderList();
      return n;
    } catch (e) {
      setStatus(false, '书源文件读取失败：' + e.message);
      return 0;
    }
  }

  // ------------------------------------------------------------------ 搜索 --
  async function doSearch(keyword, reset) {
    const sources = enabledSources();
    if (!sources.length) {
      setStatus(false, '请先导入书源');
      netMode = 'search';
      searchResults = [];
      syncModeButtons();
      renderList();
      return;
    }
    if (reset) { searchPage = 1; searchResults = []; }
    netMode = 'search';
    syncModeButtons();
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
          (pct ? '<div class="net-progress"><i style="width:' + pct + '%"></i></div>' : '') +
          '<button class="small-btn net-add-btn" title="加入我的书架"' + (cached ? ' disabled' : '') + '>' +
            (cached ? '已在书架' : '加书架') + '</button>';
        // 点行只试读，不写入书架；只有点「加书架」才入库
        row.onclick = (e) => {
          if (e.target.closest('.net-add-btn')) return;
          openBook(book, { preview: true });
        };
        const addBtn = row.querySelector('.net-add-btn');
        if (!cached) addBtn.onclick = (e) => { e.stopPropagation(); addToShelf(book, addBtn); };
        list.appendChild(row);
      });
      return;
    }

    // 书架：本地保存的网络书（仅来源与目录，不含正文）
    const books = Store.netBooks();
    if (!books.length) {
      list.innerHTML = '<div class="empty-hint">书架为空。<br>切到「搜索结果」搜书，点结果上的「加书架」按钮才会加入（只保存目录，正文每次实时获取）。</div>';
      return;
    }
    books.forEach((nb) => {
      const row = document.createElement('div');
      row.className = 'net-item';
      const totalChapters = (nb.toc || []).length;
      const savedCount = nb.savedCount || 0;
      row.innerHTML =
        '<div class="net-cover">书</div>' +
        '<div class="net-meta">' +
          '<div class="net-name">' + esc(nb.name || nb.bookUrl) + '</div>' +
          '<div class="net-sub">' + esc(nb.sourceName || '') + ' · 共 ' + totalChapters + ' 章' +
            (nb.savedPath ? ' · 网盘已存 ' + savedCount + ' 章' : '') + '</div>' +
        '</div>' +
        '<button class="small-btn net-save-btn" title="保存到网盘 webbook/">' + (nb.savedPath ? '更新TXT' : '存TXT') + '</button>' +
        '<button class="source-del" title="移出书架">×</button>';
      row.onclick = (e) => {
        if (e.target.classList.contains('source-del') || e.target.classList.contains('net-save-btn')) return;
        const source = Store.getSource(nb.sourceUrl);
        openBook({
          name: nb.name, bookUrl: nb.bookUrl, __source: nb.sourceUrl,
          __sourceName: nb.sourceName, book: nb, source
        });
      };
      row.querySelector('.net-save-btn').onclick = (e) => {
        e.stopPropagation();
        saveBookToServer(nb, e.currentTarget);
      };
      row.querySelector('.source-del').onclick = (e) => {
        e.stopPropagation();
        if (!confirm('把《' + (nb.name || '这本书') + '》移出书架？阅读进度也会一并删除。' +
            (nb.savedPath ? '（网盘 TXT 不会删除）' : ''))) return;
        Store.removeNetBook(nb.sourceUrl, nb.bookUrl);
        renderList();
      };
      list.appendChild(row);
    });
  }

  function syncModeButtons() {
    document.querySelectorAll('.net-mode').forEach((b) => b.classList.toggle('active', b.dataset.mode === netMode));
  }
  function setMode(mode) {
    netMode = mode;
    syncModeButtons();
    renderList();
  }

  // ----------------------------------------------- 保存整本到网盘 webbook/*.txt --
  async function saveBookToServer(nb, btn) {
    const source = Store.getSource(nb.sourceUrl);
    if (!source) { if (hooks.toast) hooks.toast('书源已失效，无法保存'); return; }
    let chapters = nb.toc || [];
    if (!chapters.length) {
      setStatus(null, '正在获取目录…');
      try {
        const info = await SourceEngine.bookInfo(source, nb.bookUrl);
        chapters = await SourceEngine.toc(source, nb.bookUrl, info);
      } catch (e) {
        setStatus(false, '获取目录失败：' + e.message);
        return;
      }
    }
    if (!chapters.length) { setStatus(false, '目录为空，无法保存'); return; }
    const path = savedFileName(nb.name, nb.sourceUrl, nb.bookUrl);
    if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
    let done = 0, failed = 0;
    setStatus(null, '正在保存 ' + chapters.length + ' 章到网盘…');
    const texts = new Array(chapters.length);
    for (let i = 0; i < chapters.length; i += SAVE_BATCH_SIZE) {
      const batch = chapters.slice(i, i + SAVE_BATCH_SIZE);
      const got = await Promise.all(batch.map(async (ch) => {
        try { return (await SourceEngine.content(source, ch.url)).text; }
        catch (e) { failed++; return ''; } // 失败不写错误文本，留空以便下次联网重抓
      }));
      got.forEach((t, j) => { texts[i + j] = t; });
      done += got.length;
      if (i + SAVE_BATCH_SIZE < chapters.length) await sleep(SAVE_BATCH_DELAY); // 批间延迟，降低限流概率
      if (i % 40 === 0) setStatus(null, '正在保存 ' + done + '/' + chapters.length + ' 章…');
    }
    let txt = savedHeader(nb.name, nb.sourceName, chapters.length);
    chapters.forEach((ch, i) => {
      if (texts[i]) txt += savedBlock(i, ch, texts[i]); // 只写抓取成功的章节，失败章节不落盘
    });
    try {
      await savedApi('POST', path, txt);
      Store.saveNetBook(nb.sourceUrl, nb.bookUrl, {
        savedPath: path, savedCount: chapters.length, savedAt: Date.now()
      });
      if (currentNetBook && currentNetBook.sourceUrl === nb.sourceUrl && currentNetBook.bookUrl === nb.bookUrl) {
        currentNetBook.savedMap = parseSavedTxt(txt);
      }
      setStatus(true, '已保存 ' + chapters.length + ' 章到网盘' + (failed ? '（' + failed + ' 章抓取失败）' : ''));
      if (hooks.toast) hooks.toast('《' + nb.name + '》已保存到网盘 webbook/');
      renderList();
    } catch (e) {
      setStatus(false, '保存失败：' + e.message);
      if (hooks.toast) hooks.toast('保存失败：' + e.message);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '存TXT'; }
    }
  }

  // ----------------------------------------------------------- 加入书架 --
  async function addToShelf(book, btn) {
    const source = book.source || Store.getSource(book.__source);
    if (!source) { if (hooks.toast) hooks.toast('找不到该书源，请重新导入'); return; }
    if (btn) { btn.disabled = true; btn.textContent = '加入中…'; }
    setStatus(null, '正在获取目录…');
    let chapters = [], tocUrl = book.bookUrl, name = book.name;
    try {
      const info = await SourceEngine.bookInfo(source, book.bookUrl);
      chapters = await SourceEngine.toc(source, book.bookUrl, info);
      tocUrl = info.tocUrl || book.bookUrl;
      name = book.name || info.name;
    } catch (e) {
      setStatus(false, '加入失败：' + e.message);
      if (hooks.toast) hooks.toast('加入书架失败：' + e.message);
      if (btn) { btn.disabled = false; btn.textContent = '加书架'; }
      return;
    }
    if (!chapters.length) {
      setStatus(false, '未解析到章节');
      if (hooks.toast) hooks.toast('未解析到章节，无法加入书架');
      if (btn) { btn.disabled = false; btn.textContent = '加书架'; }
      return;
    }
    Store.saveNetBook(book.__source, book.bookUrl, {
      name: name || '网络小说',
      sourceName: book.__sourceName || source.bookSourceName,
      toc: chapters, tocUrl
    });
    setStatus(true, '已加入书架 · ' + chapters.length + ' 章');
    if (hooks.toast) hooks.toast('《' + (name || '这本书') + '》已加入书架');
    if (btn) { btn.disabled = true; btn.textContent = '已在书架'; }
  }

  // --------------------------------------------------------------- 打开书籍 --
  async function openBook(book, opts) {
    const preview = !!(opts && opts.preview);
    const source = book.source || Store.getSource(book.__source);
    if (!source) {
      if (hooks.toast) hooks.toast('找不到该书源，请重新导入');
      return;
    }
    const cached = Store.getNetBook(book.__source, book.bookUrl) || book.book || {};
    const savedPath = preview ? '' : (cached.savedPath || '');
    setStatus(null, '正在获取目录…');
    let chapters = cached.toc || [];
    let info = { name: book.name, tocUrl: cached.tocUrl || book.bookUrl };
    // 有网盘存档时也要刷新目录，用于发现新增章节；失败则沿用本地目录
    if (!chapters.length || savedPath) {
      try {
        info = await SourceEngine.bookInfo(source, book.bookUrl);
        const fresh = await SourceEngine.toc(source, book.bookUrl, info);
        if (fresh.length) chapters = fresh;
      } catch (e) {
        if (!chapters.length) {
          setStatus(false, '获取目录失败：' + e.message);
          if (hooks.toast) hooks.toast('获取目录失败：' + e.message);
          return;
        }
      }
    }
    if (!chapters.length) {
      setStatus(false, '未解析到章节');
      if (hooks.toast) hooks.toast('未解析到章节，书源规则可能已失效');
      return;
    }
    const name = book.name || info.name || cached.name || '网络小说';
    // 试读模式：只在内存里构造，不写入书架 localStorage
    const nb = preview
      ? { lastIndex: 0 }
      : Store.saveNetBook(book.__source, book.bookUrl, {
          name, sourceName: book.__sourceName || source.bookSourceName || cached.sourceName,
          toc: chapters, tocUrl: info.tocUrl || book.bookUrl
        });
    currentNetBook = {
      sourceUrl: book.__source,
      bookUrl: book.bookUrl,
      name,
      source,
      chapters,
      savedPath,
      savedMap: null,
      preview,
      index: Math.max(0, Math.min(chapters.length - 1, (nb.lastIndex || 0)))
    };

    // 优先读服务器存档
    let fromServer = false;
    if (savedPath) {
      setStatus(null, '正在读取网盘存档…');
      try {
        const txt = await savedApi('GET', savedPath);
        if (txt) {
          currentNetBook.savedMap = parseSavedTxt(txt);
          fromServer = true;
        }
      } catch (e) { /* 读取失败则回退到网络抓取 */ }
      // 章节更新：只抓新增章节并追加到服务器 TXT
      const have = Math.min(chapters.length, currentNetBook.savedMap ? currentNetBook.savedMap.length : (cached.savedCount || 0));
      if (chapters.length > have) {
        setStatus(null, '发现 ' + (chapters.length - have) + ' 个新章节，正在追加…');
        try {
          let append = '';
          for (let i = have; i < chapters.length; i += SAVE_BATCH_SIZE) {
            const batch = chapters.slice(i, i + SAVE_BATCH_SIZE);
            const texts = await Promise.all(batch.map(async (ch) => {
              try { return (await SourceEngine.content(source, ch.url)).text; }
              catch (e) { return ''; } // 失败不写错误文本，留空以便下次联网重抓
            }));
            texts.forEach((t, j) => {
              if (t) append += savedBlock(have + j, batch[j], t); // 只追加成功的章节
            });
            if (i + SAVE_BATCH_SIZE < chapters.length) await sleep(SAVE_BATCH_DELAY);
          }
          if (append) {
            await savedApi('PATCH', savedPath, append);
            const merged = parseSavedTxt((await savedApi('GET', savedPath)) || '');
            currentNetBook.savedMap = merged;
            Store.saveNetBook(book.__source, book.bookUrl, { savedCount: chapters.length, savedAt: Date.now() });
            fromServer = true;
          }
        } catch (e) { /* 追加失败不阻断阅读，新章节回退到实时抓取 */ }
      }
    }
    setStatus(true, chapters.length + ' 章' + (fromServer ? ' · 网盘存档' : ''));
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
    // 正文来源优先级：网盘存档 > 网络实时抓取；正文不写入 localStorage。
    let text = '';
    let fromServer = false;
    const entry = nb.savedMap && nb.savedMap[index];
    if (entry && entry.text && !isFailedPlaceholder(entry.text)) {
      text = entry.text;
      fromServer = true;
    }
    if (!text) {
      setStatus(null, '正在获取正文…');
      try {
        const result = await SourceEngine.content(nb.source, ch.url);
        text = result.text;
      } catch (e) {
        setStatus(false, '正文获取失败：' + e.message);
        if (hooks.showText) hooks.showText('正文获取失败：' + e.message + '\n可稍后重试。');
        return;
      }
      // 若已存档但缺该章，追加到服务器 TXT（增量补全）
      if (nb.savedPath && index >= (nb.savedCount || 0)) {
        try {
          await savedApi('PATCH', nb.savedPath, savedBlock(index, ch, text));
          if (!nb.savedMap) nb.savedMap = [];
          nb.savedMap[index] = { title: ch.title, text };
          await Store.saveNetBook(nb.sourceUrl, nb.bookUrl, { savedCount: Math.max(index + 1, nb.savedCount || 0), savedAt: Date.now() });
          fromServer = true;
        } catch (e) { /* 追加失败不影响本次阅读 */ }
      }
    }
    if (!nb.preview) {
      Store.saveNetBook(nb.sourceUrl, nb.bookUrl, { lastIndex: index, progress: index / Math.max(1, nb.chapters.length - 1) });
    }
    setStatus(true, (fromServer ? '网盘 · ' : '') + (index + 1) + '/' + nb.chapters.length + ' 章');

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
    $('btnNetRefresh') && $('btnNetRefresh').addEventListener('click', () => loadSources());
    document.querySelectorAll('.net-mode').forEach((b) => {
      b.onclick = () => setMode(b.dataset.mode);
    });
    const input = $('netSearchInput');
    const searchBtn = $('btnNetSearch');
    const triggerSearch = () => {
      const keyword = (input && input.value || '').trim();
      if (!keyword) {
        if (hooks.toast) hooks.toast('请输入书名后再搜索');
        setMode('shelf');
        return;
      }
      doSearch(keyword, true);
    };
    if (searchBtn) searchBtn.addEventListener('click', triggerSearch);
    if (input) {
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') triggerSearch();
      });
    }
  }

  // 启动时从 WebDAV site/netlistshelf.json 载入共享书架（服务端为准），再刷新列表
  async function loadShelf() {
    if (!Store.loadShelfFromServer) return;
    const res = await Store.loadShelfFromServer();
    if (!res.ok) setStatus(false, '书架同步失败：' + (res.error || '未知错误') + '（暂用本地数据）');
    renderList();
    return res;
  }

  window.Net = {
    bind, renderList, openBook, doSearch, setMode,
    goChapter, gotoChapter, loadChapter, currentChapters, isNetReading, exitReader,
    loadSources, enabledSources, saveBookToServer, loadShelf
  };
})();
