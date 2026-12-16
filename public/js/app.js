/* 主程序：文件浏览与阅读器调度 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const SUPPORTED = /\.(txt|md|markdown|log|html?|epub|pdf)$/i;
  // 手机 / 平板判定：视口宽度或触摸指针，标记为移动端以便阅读时隐藏侧栏
  const isMobile = () => (window.matchMedia && matchMedia('(max-width: 700px)').matches)
    || ('ontouchstart' in window && navigator.maxTouchPoints > 0)
    || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  if (isMobile()) document.body.classList.add('is-mobile');

  const state = {
    configured: false,
    path: [],
    items: [],
    current: null,
    prefs: Store.prefs(),
    saveTimer: null,
    loading: false,
    davEnabled: false,    // APP_PASSWORD 是否设置（网盘锁是否启用）
    davUnlocked: true     // 本次会话网盘是否已解锁
  };

  // 手机端锁定为滚动模式：仅覆盖内存偏好，不写回本地存储，避免污染桌面端设置
  if (isMobile() && state.prefs.paginate !== 'scroll') state.prefs.paginate = 'scroll';

  // 网盘锁界面：锁定时隐藏目录相关元素，显示密码面板
  function applyDavLock(locked) {
    state.davUnlocked = !locked;
    $('davLock').hidden = !locked;
    $('davSearchBox').hidden = locked;
    $('fileList').hidden = locked;
    const pathbar = $('pathbar');
    if (pathbar) pathbar.hidden = locked;
  }

  async function unlockDav() {
    const pwd = $('davPwd').value;
    const msg = $('davLockMsg');
    msg.textContent = '';
    if (!pwd) { msg.textContent = '请输入密码'; return; }
    try {
      await api('/api/dav-login', { method: 'POST', body: JSON.stringify({ password: pwd }) });
      $('davPwd').value = '';
      applyDavLock(false);
      setStatus(true, 'WebDAV 已连接');
      await navigate([]);
    } catch (e) {
      msg.textContent = e.message || '解锁失败';
    }
  }

  // --------------------------------------------------------------- helpers --
  function toast(msg, ms = 2400) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => el.classList.remove('show'), ms);
  }

  function fmtSize(n) {
    if (!n) return '—';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function fmtTime(s) {
    if (!s) return '';
    const d = new Date(s);
    if (isNaN(d.getTime())) return '';
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  async function api(url, options = {}) {
    const headers = Object.assign({}, options.headers || {});
    if (options.body) headers['Content-Type'] = 'application/json';
    const resp = await fetch(url, Object.assign({}, options, { headers }));
    const ct = resp.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || ('HTTP ' + resp.status));
      return data;
    }
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    return resp.arrayBuffer();
  }

  function setStatus(ok, text) {
    $('statusDot').className = 'status-dot' + (ok === null ? '' : ok ? ' on' : ' err');
    $('statusText').textContent = text;
  }

  // ------------------------------------------------------------ file list --
  function renderPathbar() {
    const bar = $('pathbar');
    bar.innerHTML = '';
    const root = document.createElement('button');
    root.textContent = '网盘根目录';
    root.onclick = () => navigate([]);
    bar.appendChild(root);
    state.path.forEach((seg, i) => {
      const sep = document.createElement('span');
      sep.className = 'sep'; sep.textContent = '/'; bar.appendChild(sep);
      const b = document.createElement('button');
      b.textContent = seg;
      b.onclick = () => navigate(state.path.slice(0, i + 1));
      bar.appendChild(b);
    });
    $('sidebarTitle').textContent = state.path.length ? state.path[state.path.length - 1] : '我的网盘';
  }

  function iconFor(item) {
    if (item.isDir) return { cls: 'dir', label: 'DIR' };
    const ext = (item.name.match(/\.([^.]+)$/) || [, '?'])[1].toLowerCase();
    if (ext === 'epub') return { cls: 'epub', label: 'EPUB' };
    if (ext === 'pdf') return { cls: 'pdf', label: 'PDF' };
    return { cls: 'txt', label: ext.slice(0, 4).toUpperCase() || 'TXT' };
  }

  function renderFiles() {
    const list = $('fileList');
    const q = $('searchInput').value.trim().toLocaleLowerCase();
    const items = q ? state.items.filter((i) => i.name.toLocaleLowerCase().includes(q)) : state.items;
    list.innerHTML = '';
    if (!items.length) {
      list.innerHTML = '<div class="empty-hint">' + (q ? '没有匹配的文件' : '这个目录是空的') + '</div>';
      return;
    }
    items.forEach((item) => {
      const row = document.createElement('div');
      row.className = 'file-item';
      const icon = iconFor(item);
      icon.cls += item.isDir ? '' : '';
      const book = !item.isDir ? Store.getBook(item.path) : null;
      row.innerHTML =
        '<div class="file-icon ' + icon.cls + '">' + icon.label + '</div>' +
        '<div class="file-meta"><div class="file-name" title="' + item.name.replace(/"/g, '&quot;') + '">' +
        esc(item.name) + '</div><div class="file-sub">' +
        (item.isDir ? '文件夹' : fmtSize(item.size) + (item.mtime ? ' · ' + fmtTime(item.mtime) : '')) +
        '</div></div>' +
        (book && book.progress > 0 ? '<div class="file-progress" title="读过 ' + Math.round(book.progress * 100) + '%"><i style="width:' +
          Math.round(book.progress * 100) + '%"></i></div>' : '');
      row.onclick = () => {
        if (item.isDir) navigate(state.path.concat(item.name));
        else if (SUPPORTED.test(item.name)) openBook(item);
        else toast('暂不支持该格式：' + item.name);
      };
      list.appendChild(row);
    });
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  async function navigate(segments) {
    if (state.loading) return;
    state.path = segments.slice();
    renderPathbar();
    $('fileList').innerHTML = '<div class="empty-hint">正在读取目录…</div>';
    state.loading = true;
    try {
      const data = await api('/api/list?path=' + encodeURIComponent(segments.join('/')));
      if (state.davEnabled) applyDavLock(false);
      state.items = data.items || [];
      renderFiles();
      if (!state.configured) setStatus(true, '已连接 WebDAV');
    } catch (e) {
      state.items = [];
      if (/网盘已锁定/.test(e.message)) {
        applyDavLock(true);
        setStatus(null, '网盘已锁定');
      } else {
        $('fileList').innerHTML = '<div class="empty-hint">' + esc(e.message) + '<br><br>请检查设置中的 WebDAV 信息</div>';
        setStatus(false, '连接失败');
      }
    } finally {
      state.loading = false;
    }
  }

  // ---------------------------------------------------------------- shelf ---
  function renderShelf() {
    const section = $('shelfSection');
    const shelf = $('shelf');
    const books = Object.values(Store.books()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 12);
    shelf.innerHTML = '';
    if (!books.length) { section.hidden = true; return; }
    section.hidden = false;
    books.forEach((b) => {
      const pct = Math.round((b.progress || 0) * 100);
      const card = document.createElement('div');
      card.className = 'shelf-card';
      card.innerHTML =
        '<h3 title="' + esc(b.name) + '">' + esc(b.name) + '</h3>' +
        '<p>' + (b.encoding ? b.encoding + ' · ' : '') + (b.updatedAt ? new Date(b.updatedAt).toLocaleDateString('zh-CN') : '') + ' 阅读 · ' + pct + '%</p>' +
        '<div class="shelf-bar"><i style="width:' + pct + '%"></i></div>';
      card.onclick = () => {
        const segs = b.path.split('/').filter(Boolean);
        const name = segs.pop() || b.name;
        if (SUPPORTED.test(name)) openBook({ path: b.path, name, size: b.size || 0 });
        else toast('原文件已不可用');
      };
      shelf.appendChild(card);
    });
  }

  // --------------------------------------------------------------- reader --
  // 侧栏 Tab 切换：我的网盘 / 网络资源
  function switchSideTab(tab) {
    const isNet = tab === 'net';
    $('viewDav').hidden = isNet;
    $('viewNet').hidden = !isNet;
    $('tabDav').classList.toggle('active', !isNet);
    $('tabNet').classList.toggle('active', isNet);
    if (isNet) { Net.renderList(); }
  }

  function showReader() {
    $('welcomeView').hidden = true;
    $('readerView').hidden = false;
    $('sidebar').style.display = '';
    // 手机端进入阅读：隐藏网盘目录，正文全屏
    if (isMobile()) document.body.classList.add('reading');
  }

  function showLibrary() {
    if (state.current) stopReader();
    if (window.Net && Net.isNetReading()) Net.exitReader();
    $('readerView').hidden = true;
    $('welcomeView').hidden = false;
    document.body.classList.remove('reading');
    $('netChapterNav').hidden = true;
    renderShelf();
    if (window.Net) Net.renderList();
  }

  function applyPrefs() {
    document.body.dataset.theme = state.prefs.theme;
    document.body.dataset.paginate = state.prefs.paginate;
    document.documentElement.style.setProperty('--read-font-size', state.prefs.fontSize + 'px');
    document.documentElement.style.setProperty('--read-line-height', String(state.prefs.lineHeight));
    document.documentElement.style.setProperty('--read-width', state.prefs.width + 'px');
    $('fontSizeLabel').textContent = state.prefs.fontSize + 'px';
    $('lineHeightLabel').textContent = state.prefs.lineHeight.toFixed(1);
    $('widthLabel').textContent = state.prefs.width + 'px';
    document.querySelectorAll('.theme-dot').forEach((b) => b.classList.toggle('active', b.dataset.theme === state.prefs.theme));
    document.querySelectorAll('.pill[data-paginate]').forEach((b) => {
      b.classList.toggle('active', b.dataset.paginate === state.prefs.paginate);
      // 手机端锁定滚动：分页选项置灰不可选
      const lockedPage = isMobile() && b.dataset.paginate === 'page';
      b.disabled = lockedPage;
      b.title = lockedPage ? '手机端固定为滚动模式' : '';
    });
    if (state.current && state.current.controller) state.current.controller.setPrefs(state.prefs);
  }

  // 目录面板开合：同步 body 类名，让正文在剩余可视区自动居中
  function setToc(open) {
    $('tocPanel').hidden = !open;
    document.body.classList.toggle('toc-open', open);
    if (open) buildToc();
  }

  function stopReader() {
    if (state.current && state.current.controller) {
      try { state.current.controller.destroy(); } catch { /* ignore */ }
    }
    state.current = null;
    setToc(false);
    $('readerSettingsPanel').hidden = true;
    $('progressRange').value = 0;
    $('progressLabel').textContent = '0%';
  }

  function flushProgress() {
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => {
      if (!state.current) return;
      const c = state.current;
      try {
        const progress = c.controller.getProgress();
        const position = c.controller.type === 'epub'
          ? (c.controller.bookmark().position)
          : progress;
        Store.saveBook(c.path, {
          name: c.name,
          size: c.size,
          progress,
          position,
          encoding: c.encoding || undefined
        });
      } catch { /* ignore */ }
    }, 350);
  }

  function buildToc() {
    // 网络书：目录来自 Net 模块的章节列表
    if (window.Net && Net.isNetReading()) {
      const list = $('tocList');
      list.innerHTML = '';
      const chapters = Net.currentChapters();
      const head = document.createElement('div');
      head.className = 'panel-head';
      head.innerHTML = '<strong>目录</strong><span style="font-size:11px;color:var(--text-3)">' + chapters.length + ' 章</span>';
      list.appendChild(head);
      chapters.forEach((item) => {
        const b = document.createElement('button');
        b.className = 'toc-item';
        b.textContent = item.label;
        b.onclick = () => { Net.gotoChapter(item.position); setToc(false); };
        list.appendChild(b);
      });
      return;
    }
    if (!state.current) return;
    const list = $('tocList');
    list.innerHTML = '';
    const book = Store.getBook(state.current.path) || {};
    const chapters = state.current.controller.toc() || [];
    const head = document.createElement('div');
    head.className = 'panel-head';
    head.innerHTML = '<strong>目录</strong><span style="font-size:11px;color:var(--text-3)">' + chapters.length + ' 项</span>';
    list.appendChild(head);
    chapters.forEach((item) => {
      const b = document.createElement('button');
      b.className = 'toc-item' + (item.sub ? ' sub' : '');
      b.textContent = item.label;
      b.onclick = () => {
        state.current.controller.goto(item.position);
        buildToc();
      };
      list.appendChild(b);
    });
    const marks = book.bookmarks || [];
    if (marks.length) {
      const h = document.createElement('div');
      h.className = 'panel-head';
      h.style.marginTop = '12px';
      h.innerHTML = '<strong>书签</strong><span style="font-size:11px;color:var(--text-3)">' + marks.length + ' 个</span>';
      list.appendChild(h);
      marks.forEach((m) => {
        const row = document.createElement('button');
        row.className = 'toc-item';
        row.textContent = '☆ ' + (m.label || '书签') + (m.excerpt ? ' · ' + m.excerpt : '');
        row.onclick = () => { state.current.controller.goto(m.position); };
        const del = document.createElement('span');
        del.textContent = '×';
        del.style.cssText = 'float:right;color:var(--text-3);padding:0 6px';
        del.onclick = (e) => {
          e.stopPropagation();
          Store.removeBookmark(state.current.path, m.id);
          buildToc();
          toast('已删除书签');
        };
        row.appendChild(del);
        list.appendChild(row);
      });
    }
  }

  async function openBook(item) {
    if (state.davEnabled && !state.davUnlocked) {
      showLibrary();
      switchSideTab('dav');
      applyDavLock(true);
      toast('网盘已锁定，请先输入密码解锁');
      return;
    }
    if (state.current && state.current.path === item.path) {
      showReader(); return;
    }
    stopReader();
    showReader();
    $('netChapterNav').hidden = true; // 加载期间先隐藏，加载完成后由 localChapterState 显示
    $('readerTitle').textContent = item.name;
    $('readerMeta').textContent = fmtSize(item.size);
    $('readerLoading').hidden = false;
    $('readerLoading').textContent = '正在加载《' + item.name + '》…';
    $('readerContent').hidden = true;
    $('pdfPages').hidden = true;
    $('epubHost').hidden = true;
    document.body.scrollTop = 0;
    $('readerBody').scrollTop = 0;

    const ext = (item.name.match(/\.[^.]+$/) || [''])[0].toLowerCase();
    const saved = Store.getBook(item.path);

    try {
      const raw = await api('/api/file?path=' + encodeURIComponent(item.path));
      let source;
      let encoding = '';
      if (raw && typeof raw === 'object' && raw.type === 'text') {
        source = { type: 'text', text: raw.text };
        encoding = raw.encoding;
        $('readerMeta').textContent = fmtSize(raw.size || item.size) + (encoding ? ' · ' + encoding : '');
      } else {
        source = { type: 'binary', data: raw };
      }
      $('readerLoading').hidden = true;
      const ctx = {
        name: item.name,
        path: item.path,
        size: item.size,
        ext,
        source,
        saved,
        content: $('readerContent'),
        readerBody: $('readerBody'),
        epubHost: $('epubHost'),
        epubViewer: document.getElementById('epub-viewer'),
        pdfPages: $('pdfPages'),
        onProgress(p) {
          if (!state.current || state.current.path !== item.path) return;
          $('progressRange').value = Math.round(p * 1000);
          $('progressLabel').textContent = Math.round(p * 100) + '%';
          flushProgress();
          localChapterState();
        },
        onNotice(msg) { toast(msg); }
      };
      const controller = Reader.open(ctx);
      state.current = {
        path: item.path, name: item.name, size: item.size,
        ext, encoding, controller
      };
      if (controller.ready) await controller.ready;
      applyPrefs();
      if (saved) {
        if (controller.type === 'epub' && saved.position) controller.goto(saved.position);
        else if (saved.progress > 0) controller.seek(saved.progress);
      }
      buildToc();
      localChapterState();
      renderFiles();
      if (saved && saved.progress > 0) toast('已从 ' + Math.round(saved.progress * 100) + '% 继续阅读');
    } catch (e) {
      $('readerLoading').hidden = false;
      $('readerLoading').textContent = '加载失败：' + e.message;
      toast('加载失败：' + e.message, 4000);
    }
  }

  function onReaderScroll() {
    if (!state.current || !state.current.controller) return;
    if (state.current.net) return; // 网络书进度由 Net 模块按章节保存
    const c = state.current.controller;
    if (c.type === 'epub') return;
    const p = c.getProgress();
    $('progressRange').value = Math.round(p * 1000);
    $('progressLabel').textContent = Math.round(p * 100) + '%';
    flushProgress();
    localChapterState();
  }

  // ----------------------------------------------------------- 网络书阅读 --
  // 用纯文本阅读器显示网络章节（复用 reader.js 的 text reader）
  function showNetText(text, title) {
    stopReader();
    showReader();
    $('readerTitle').textContent = title || '网络小说';
    $('readerMeta').textContent = '网络书源';
    $('readerLoading').hidden = true;
    $('pdfPages').hidden = true;
    $('epubHost').hidden = true;
    $('readerContent').hidden = false;
    $('readerBody').scrollTop = 0;
    const ctx = {
      name: title || '网络小说',
      path: '',
      size: 0,
      ext: '.txt',
      source: { type: 'text', text },
      saved: null,
      content: $('readerContent'),
      readerBody: $('readerBody'),
      epubHost: $('epubHost'),
      epubViewer: document.getElementById('epub-viewer'),
      pdfPages: $('pdfPages'),
      onProgress(p) {
        $('progressRange').value = Math.round(p * 1000);
        $('progressLabel').textContent = Math.round(p * 100) + '%';
      },
      onNotice(msg) { toast(msg); }
    };
    const controller = Reader.open(ctx);
    state.current = { path: '', name: title, controller, net: true };
    applyPrefs();
  }

  // 统一的翻章按钮状态：网络书与本地书共用
  function setChapterNavButtons(havePrev, haveNext) {
    $('btnPrevChapter').disabled = !havePrev;
    $('btnNextChapter').disabled = !haveNext;
    $('btnPrevChapter').style.opacity = havePrev ? '1' : '.45';
    $('btnNextChapter').style.opacity = haveNext ? '1' : '.45';
  }

  function netChapterState(st) {
    $('netChapterNav').hidden = false;
    setChapterNavButtons(st.havePrev, st.haveNext);
  }

  // 本地书：按当前章节索引更新翻章按钮（网络书由 Net 模块接管）
  function localChapterState() {
    if (!state.current || state.current.net) return;
    const c = state.current.controller;
    if (!c || typeof c.currentChapterIndex !== 'function') return;
    const chapters = c.toc() || [];
    const idx = c.currentChapterIndex();
    $('netChapterNav').hidden = false;
    setChapterNavButtons(idx > 0, chapters.length > 1 && idx < chapters.length - 1);
  }

  // 本地书翻章：跳到相邻目录项
  function localGoChapter(delta) {
    if (!state.current || state.current.net) return;
    const c = state.current.controller;
    if (!c || typeof c.currentChapterIndex !== 'function') return;
    const chapters = c.toc() || [];
    const target = c.currentChapterIndex() + delta;
    if (target < 0 || target >= chapters.length) return;
    c.goto(chapters[target].position);
    localChapterState();
  }

  // ------------------------------------------------------------------ init --
  function bindEvents() {
    if (window.Net) {
      Net.bind({
        toast,
        switchTab: switchSideTab,
        openReader(info) {
          showReader();
          $('readerTitle').textContent = info.name;
          $('netChapterNav').hidden = false;
        },
        showText: showNetText,
        chapterState: netChapterState,
        buildToc
      });
    }
    $('btnPrevChapter').onclick = () => {
      if (window.Net && Net.isNetReading()) Net.goChapter(-1);
      else localGoChapter(-1);
    };
    $('btnNextChapter').onclick = () => {
      if (window.Net && Net.isNetReading()) Net.goChapter(1);
      else localGoChapter(1);
    };

    document.querySelectorAll('.side-tab').forEach((b) => {
      b.onclick = () => switchSideTab(b.dataset.tab);
    });

    $('brandHome').onclick = showLibrary;
    $('btnLibrary').onclick = showLibrary;
    $('btnBrowse').onclick = () => { switchSideTab('dav'); if (state.davUnlocked) navigate([]); };
    $('btnRefresh').onclick = () => navigate(state.path);
    $('searchInput').oninput = renderFiles;
    $('btnDavUnlock').onclick = unlockDav;
    $('davPwd').addEventListener('keydown', (e) => { if (e.key === 'Enter') unlockDav(); });
    $('btnCloseToc').onclick = () => setToc(false);
    $('btnCloseReaderSettings').onclick = () => { $('readerSettingsPanel').hidden = true; };

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        setToc(false);
        $('readerSettingsPanel').hidden = true;
      }
    });

    $('readerBody').addEventListener('scroll', onReaderScroll, { passive: true });

    $('btnBack').onclick = showLibrary;
    $('btnToc').onclick = () => {
      $('readerSettingsPanel').hidden = true;
      setToc($('tocPanel').hidden);
    };
    $('btnBookmark').onclick = () => {
      if (!state.current) return;
      const bm = state.current.controller.bookmark();
      Store.addBookmark(state.current.path, bm);
      toast('已添加书签：' + bm.label);
      if (!$('tocPanel').hidden) buildToc();
    };
    $('btnReaderSettings').onclick = () => {
      setToc(false);
      $('readerSettingsPanel').hidden = !$('readerSettingsPanel').hidden;
    };

    $('progressRange').oninput = (e) => {
      if (!state.current || !state.current.controller) return;
      const p = Number(e.target.value) / 1000;
      $('progressLabel').textContent = Math.round(p * 100) + '%';
      state.current.controller.seek(p);
      flushProgress();
    };

    document.querySelectorAll('.step-btn').forEach((btn) => {
      btn.onclick = () => {
        const p = state.prefs;
        switch (btn.dataset.act) {
          case 'font-inc': p.fontSize = Math.min(36, p.fontSize + 1); break;
          case 'font-dec': p.fontSize = Math.max(12, p.fontSize - 1); break;
          case 'line-inc': p.lineHeight = Math.min(3.2, +(p.lineHeight + 0.1).toFixed(1)); break;
          case 'line-dec': p.lineHeight = Math.max(1.2, +(p.lineHeight - 0.1).toFixed(1)); break;
          case 'width-inc': p.width = Math.min(1400, p.width + 40); break;
          case 'width-dec': p.width = Math.max(460, p.width - 40); break;
        }
        Store.setPrefs(p);
        applyPrefs();
      };
    });
    document.querySelectorAll('.theme-dot').forEach((btn) => {
      btn.onclick = () => { state.prefs.theme = btn.dataset.theme; Store.setPrefs(state.prefs); applyPrefs(); };
    });
    document.querySelectorAll('.pill[data-paginate]').forEach((btn) => {
      btn.onclick = () => {
        if (isMobile() && btn.dataset.paginate === 'page') return; // 手机端锁定滚动
        state.prefs.paginate = btn.dataset.paginate;
        Store.setPrefs(state.prefs);
        applyPrefs();
      };
    });

    $('btnClearShelf').onclick = () => {
      if (!confirm('确定清空所有阅读记录和书签吗？此操作不可撤销。')) return;
      Store.clearBooks();
      renderShelf();
      toast('阅读记录已清空');
    };

    // PDF worker
    if (window.pdfjsLib) pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
  }

  async function init() {
    bindEvents();
    applyPrefs();
    renderShelf();
    // 先检查网盘密码锁状态（会话级：关闭浏览器后需重新输入）
    try {
      const auth = await api('/api/dav-auth');
      state.davEnabled = !!auth.enabled;
      applyDavLock(state.davEnabled && !auth.unlocked);
    } catch { /* 接口不可用时按未锁处理，避免误锁 */ }
    try {
      const cfg = await api('/api/config');
      state.configured = cfg.configured;
      if (cfg.configured) {
        if (!state.davUnlocked) {
          setStatus(null, '网盘已锁定');
        } else {
          setStatus(true, 'WebDAV 已连接');
          await navigate([]);
          const book = new URLSearchParams(location.search).get('book');
          if (book) openBook({ path: book, name: book.split('/').pop() || book, size: 0 });
        }
      } else {
        setStatus(null, '未配置 WebDAV');
        if (state.davUnlocked) $('fileList').innerHTML = '<div class="empty-hint">请在 Worker Secrets 中<br>配置 WebDAV 信息</div>';
      }
    } catch (e) {
      setStatus(false, '接口不可用');
    }
    // 书源来自随代码部署的 shuyuan.json，启动时加载（与 WebDAV 是否配置无关）
    if (window.Net && Net.loadSources) await Net.loadSources();
    // 书架来自 WebDAV site/netlistshelf.json，所有访客共用一份（服务端为准）
    if (window.Net && Net.loadShelf) await Net.loadShelf();
  }

  init();
})();
