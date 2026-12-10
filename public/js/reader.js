/* 多格式阅读器适配器：TXT/HTML、EPUB、PDF */
(function () {
  'use strict';

  const CHAPTER_RE = /^[ \t]*(?:第[0-9零〇一二三四五六七八九十百千万两]+[章节卷篇部集回][^\n]{0,40}|楔子[^\n]{0,20}|番外[^\n]{0,30}|[Cc]hapter\s+[0-9IVXLC]+[^\n]{0,60})[ \t]*$/gm;

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function textFromHtml(html) {
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      doc.querySelectorAll('script,style,noscript').forEach((n) => n.remove());
      return (doc.body.innerText || doc.body.textContent || '').replace(/\n{3,}/g, '\n\n');
    } catch { return html; }
  }

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

  function walkTextNodes(root, cb) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        const p = node.parentElement;
        if (p && /^(SCRIPT|STYLE|MARK)$/.test(p.tagName)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach(cb);
  }

  function highlight(root, query) {
    clearHighlight(root);
    if (!query) return 0;
    const q = query.trim();
    if (!q) return 0;
    let count = 0;
    const lower = q.toLocaleLowerCase();
    walkTextNodes(root, (node) => {
      const text = node.nodeValue;
      const idxs = [];
      let from = 0, i;
      while ((i = text.toLocaleLowerCase().indexOf(lower, from)) !== -1) {
        idxs.push(i); from = i + q.length;
        if (idxs.length > 200) break;
      }
      if (!idxs.length) return;
      const frag = document.createDocumentFragment();
      let pos = 0;
      idxs.forEach((idx) => {
        if (idx > pos) frag.appendChild(document.createTextNode(text.slice(pos, idx)));
        const mark = document.createElement('mark');
        mark.className = 'hit';
        mark.textContent = text.slice(idx, idx + q.length);
        frag.appendChild(mark);
        pos = idx + q.length;
        count++;
      });
      if (pos < text.length) frag.appendChild(document.createTextNode(text.slice(pos)));
      node.parentNode.replaceChild(frag, node);
    });
    return count;
  }

  function clearHighlight(root) {
    root.querySelectorAll('mark.hit').forEach((m) => {
      const t = document.createTextNode(m.textContent);
      m.parentNode.replaceChild(t, m);
    });
    root.normalize();
  }

  // ---------------------------------------------------------- TXT / HTML ---
  function createTextReader(ctx) {
    const el = ctx.content;
    const body = ctx.readerBody;
    let text = ctx.source.text || '';
    if (/\.html?$/i.test(ctx.name)) text = textFromHtml(text);
    text = text.replace(/\r\n?/g, '\n');

    const lines = text.split('\n');
    let html = '';
    const toc = [];
    lines.forEach((line, i) => {
      CHAPTER_RE.lastIndex = 0;
      if (CHAPTER_RE.test(line.trim())) {
        const title = line.trim();
        toc.push({ id: 'ch-' + i, label: title, position: 0 });
        html += '<h2 class="chapter" id="ch-' + i + '" data-line="' + i + '">' + esc(title) + '</h2>';
      } else {
        html += esc(line) + '\n';
      }
    });
    if (!toc.length) toc.push({ id: 'ch-start', label: '全文', position: 0 });
    el.innerHTML = html;
    el.hidden = false;

    function maxScroll() { return Math.max(1, body.scrollHeight - body.clientHeight); }
    function refreshTocPositions() {
      const max = maxScroll();
      toc.forEach((item) => {
        const node = el.querySelector('#' + CSS.escape(item.id));
        item.position = node ? clamp(node.offsetTop / max, 0, 1) : 0;
      });
    }
    requestAnimationFrame(refreshTocPositions);

    function nearestTitle() {
      const y = body.scrollTop + 20;
      let title = toc[0] ? toc[0].label : ctx.name;
      for (const item of toc) {
        const node = el.querySelector('#' + CSS.escape(item.id));
        if (node && node.offsetTop <= y) title = item.label;
        else break;
      }
      return title;
    }

    return {
      type: 'text',
      getProgress() { return clamp(body.scrollTop / maxScroll(), 0, 1); },
      seek(p) { body.scrollTop = clamp(p, 0, 1) * maxScroll(); refreshTocPositions(); },
      toc() { refreshTocPositions(); return toc.map((t) => ({ ...t })); },
      goto(position) { body.scrollTop = clamp(position, 0, 1) * maxScroll(); },
      bookmark() {
        const p = this.getProgress();
        return {
          id: 't-' + Date.now(),
          position: p,
          label: nearestTitle(),
          excerpt: Math.round(p * 100) + '% · ' + nearestTitle()
        };
      },
      setPrefs() { requestAnimationFrame(refreshTocPositions); },
      search(q) { return highlight(el, q); },
      clearSearch() { clearHighlight(el); },
      destroy() { el.innerHTML = ''; el.hidden = true; }
    };
  }

  // ----------------------------------------------------------------- EPUB ---
  function createEpubReader(ctx) {
    const host = ctx.epubHost;
    const viewer = ctx.epubViewer;
    host.hidden = false;
    viewer.innerHTML = '';

    const book = ePub(ctx.source.data);
    const rendition = book.renderTo(viewer, {
      width: '100%', height: '100%', spread: 'none', method: 'iframe', allowScriptedContent: false
    });
    let toc = [];
    let ready = false;

    const theme = window.Store.prefs();
    const computed = getComputedStyle(document.body);
    const readColor = computed.getPropertyValue('--read-text').trim() || '#2b2b2b';
    const readBg = computed.getPropertyValue('--read-bg').trim() || '#ffffff';
    rendition.themes.default({
      'body': {
        'font-family': 'Georgia, "Songti SC", "SimSun", serif !important',
        'line-height': theme.lineHeight + ' !important',
        'color': readColor + ' !important',
        'background': readBg + ' !important'
      },
      'p': { 'text-indent': '2em !important' }
    });
    rendition.themes.fontSize(theme.fontSize + 'px');

    const start = ctx.saved && ctx.saved.position;
    const promise = rendition.display(start || undefined).then(() => {
      ready = true;
      toc = (book.navigation && book.navigation.toc || []).map((item, idx) => ({
        id: 'e-' + idx,
        label: item.label.trim(),
        position: item.href
      }));
      return true;
    });

    rendition.on('relocated', (loc) => {
      if (!ready || !loc || !loc.start) return;
      const p = typeof loc.start.percentage === 'number' ? loc.start.percentage : 0;
      ctx.onProgress(p);
    });

    function currentCfi() {
      const loc = rendition.currentLocation();
      return loc && loc.start ? loc.start.cfi : undefined;
    }

    function currentLabel() {
      const loc = rendition.currentLocation();
      if (!loc || !loc.start || !toc.length) return ctx.name;
      const href = loc.start.href || '';
      const hit = toc.find((t) => href.endsWith(String(t.position).split('#')[0]));
      return hit ? hit.label : toc[0].label;
    }

    return {
      type: 'epub',
      ready: promise,
      getProgress() {
        const loc = rendition.currentLocation();
        return loc && loc.start && typeof loc.start.percentage === 'number' ? loc.start.percentage : 0;
      },
      seek(p) {
        // EPUB 使用 CFI/章节定位，进度条拖动时按百分比跳转到目录项
        const target = clamp(p, 0, 1) * Math.max(1, toc.length - 1);
        const item = toc[Math.round(target)];
        if (item) rendition.display(item.position);
      },
      toc() { return toc.map((t) => ({ ...t })); },
      goto(position) { if (position) rendition.display(position); },
      bookmark() {
        return {
          id: 'e-' + Date.now(),
          position: currentCfi(),
          label: currentLabel(),
          excerpt: currentLabel()
        };
      },
      setPrefs(p) {
        rendition.themes.fontSize(p.fontSize + 'px');
        const cs = getComputedStyle(document.body);
        const c = cs.getPropertyValue('--read-text').trim() || '#2b2b2b';
        const bg = cs.getPropertyValue('--read-bg').trim() || '#ffffff';
        rendition.themes.register('custom', {
          body: {
            'line-height': p.lineHeight + ' !important',
            'color': c + ' !important',
            'background': bg + ' !important'
          }
        });
        rendition.themes.select('custom');
      },
      search(q) {
        let count = 0;
        viewer.querySelectorAll('iframe').forEach((frame) => {
          try {
            const doc = frame.contentDocument;
            if (doc && doc.body) count += highlight(doc.body, q);
          } catch { /* 跨域 iframe 无法访问 */ }
        });
        return count;
      },
      clearSearch() {
        viewer.querySelectorAll('iframe').forEach((frame) => {
          try { if (frame.contentDocument && frame.contentDocument.body) clearHighlight(frame.contentDocument.body); }
          catch { /* ignore */ }
        });
      },
      destroy() {
        try { rendition.destroy(); } catch { /* ignore */ }
        try { book.destroy(); } catch { /* ignore */ }
        viewer.innerHTML = '';
        host.hidden = true;
      }
    };
  }

  // ------------------------------------------------------------------ PDF ---
  function createPdfReader(ctx) {
    const host = ctx.pdfPages;
    host.hidden = false;
    host.innerHTML = '';
    let pdf = null;
    let pageCount = 0;
    const rendered = new Set();
    const toc = [];
    const body = ctx.readerBody;

    const task = pdfjsLib.getDocument({ data: new Uint8Array(ctx.source.data) }).promise
      .then(async (doc) => {
        pdf = doc;
        pageCount = doc.numPages;
        // 先建占位容器，滚动到附近时渲染
        for (let i = 1; i <= pageCount; i++) {
          const wrap = document.createElement('div');
          wrap.className = 'pdf-page-wrap';
          wrap.dataset.page = String(i);
          wrap.style.minHeight = '200px';
          wrap.style.width = '100%';
          wrap.style.display = 'flex';
          wrap.style.justifyContent = 'center';
          const num = document.createElement('span');
          num.className = 'pdf-page-num';
          num.textContent = String(i);
          wrap.appendChild(num);
          host.appendChild(wrap);
        }
        const observer = new IntersectionObserver((entries) => {
          entries.forEach((entry) => {
            if (!entry.isIntersecting) return;
            const el = entry.target;
            const n = Number(el.dataset.page);
            if (rendered.has(n)) return;
            rendered.add(n);
            doc.getPage(n).then((page) => {
              const existing = el.querySelector('canvas');
              if (existing) return;
              const viewport = page.getViewport({ scale: Math.min(1.6, Math.max(1, (ctx.content.clientWidth || 760) / 600)) });
              const canvas = document.createElement('canvas');
              const canvasCtx = canvas.getContext('2d');
              canvas.width = Math.floor(viewport.width);
              canvas.height = Math.floor(viewport.height);
              canvas.style.width = Math.min(viewport.width, 900) + 'px';
              canvas.style.height = 'auto';
              el.insertBefore(canvas, el.firstChild);
              page.render({ canvasContext: canvas.getContext('2d'), viewport }).catch(() => {});
            });
          });
        }, { root: body, rootMargin: '600px' });
        host.querySelectorAll('.pdf-page-wrap').forEach((w) => observer.observe(w));

        try {
          const outline = await doc.getOutline();
          if (outline) {
            for (const item of outline) {
              try {
                const idx = await doc.getPageIndex(item.dest[0]);
                toc.push({ id: 'p-' + idx, label: item.title, position: idx + 1 });
                if (item.items && item.items.length) {
                  for (const sub of item.items.slice(0, 30)) {
                    try {
                      const si = await doc.getPageIndex(sub.dest[0]);
                      toc.push({ id: 'p-' + si + '-' + toc.length, label: sub.title, position: si + 1, sub: true });
                    } catch { /* ignore malformed sub item */ }
                  }
                }
              } catch { /* ignore malformed outline item */ }
            }
          }
        } catch { /* PDF 无目录 */ }
        if (!toc.length) {
          for (let i = 1; i <= Math.min(pageCount, 200); i++) {
            toc.push({ id: 'p-' + i, label: '第 ' + i + ' 页', position: i });
          }
        }
        return true;
      });

    function maxScroll() { return Math.max(1, body.scrollHeight - body.clientHeight); }
    function currentPage() {
      const p = clamp(body.scrollTop / maxScroll(), 0, 1);
      return Math.max(1, Math.min(pageCount || 1, Math.round(p * pageCount)));
    }

    return {
      type: 'pdf',
      ready: task,
      getProgress() { return clamp(body.scrollTop / maxScroll(), 0, 1); },
      seek(p) { body.scrollTop = clamp(p, 0, 1) * maxScroll(); },
      toc() { return toc.map((t) => ({ ...t })); },
      goto(position) {
        const wrap = host.querySelector('.pdf-page-wrap[data-page="' + position + '"]');
        if (wrap) wrap.scrollIntoView({ block: 'start' });
      },
      bookmark() {
        const page = currentPage();
        return {
          id: 'p-' + Date.now(),
          position: this.getProgress(),
          label: '第 ' + page + ' 页',
          excerpt: '第 ' + page + ' / ' + pageCount + ' 页'
        };
      },
      setPrefs() { rendered.clear(); },
      search(q) { ctx.onNotice ? ctx.onNotice('PDF 请使用浏览器查找功能（Ctrl+F）') : null; return 0; },
      clearSearch() {},
      destroy() {
        host.innerHTML = '';
        host.hidden = true;
        if (pdf) pdf.destroy().catch(() => {});
      }
    };
  }

  window.Reader = {
    open(options) {
      const ext = (options.ext || '').toLowerCase();
      if (ext === '.epub') return createEpubReader(options);
      if (ext === '.pdf') return createPdfReader(options);
      return createTextReader(options);
    },
    chapterRegex: CHAPTER_RE
  };
})();
