/* 网络书源引擎：解析阅读App(Legado)书源规则的常用子集，并通过 /api/proxy 抓取。
 *
 * 支持的规则语法（常用子集）：
 *   - CSS 选择器（默认）：div.list li a
 *   - 属性取值：selector@text / @html / @href / @src / @任意属性
 *   - 索引：selector.0 / selector!0 / selector@href@0
 *   - 显式前缀：@css: / @json: / @xpath:
 *   - JSONPath：$.data.list[*].name
 *   - 正则替换：规则##正则##替换
 *   - 兜底：规则A||规则B
 *   - 模板：{{key}} {{page}} {{baseUrl}} {{$.字段}}
 *   - URL 选项：地址,{"method":"POST","body":"...","headers":{...},"charset":"gbk"}
 * 不支持：JS 段、@put/@get 变量、XPath 复杂函数。多数公开书源不需要这些。
 */
(function () {
  'use strict';

  const UA_DEFAULT = 'Mozilla/5.0';

  // --------------------------------------------------------------- utilities --
  function absoluteUrl(href, base) {
    if (!href) return '';
    try { return new URL(String(href).trim(), base).toString(); }
    catch { return String(href).trim(); }
  }

  function stripTags(html) {
    const div = document.createElement('div');
    div.innerHTML = String(html || '');
    div.querySelectorAll('script,style,noscript').forEach((n) => n.remove());
    return div.textContent || div.innerText || '';
  }

  function normSpace(s) {
    return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  }

  // 拆分顶层分隔符（忽略括号/引号内的分隔）
  function splitTop(str, sep) {
    const out = [];
    let depth = 0, quote = '', buf = '';
    for (let i = 0; i < str.length; i++) {
      const c = str[i];
      if (quote) {
        buf += c;
        if (c === quote && str[i - 1] !== '\\') quote = '';
        continue;
      }
      if (c === '"' || c === "'") { quote = c; buf += c; continue; }
      if (c === '(' || c === '[' || c === '{') depth++;
      if (c === ')' || c === ']' || c === '}') depth--;
      if (c === sep && depth === 0) { out.push(buf); buf = ''; continue; }
      buf += c;
    }
    out.push(buf);
    return out;
  }

  // 解析索引记法：返回 {include:[..], exclude:[..]} 或 null
  function parseIndex(token) {
    if (!token) return null;
    const inc = [], exc = [];
    const parts = splitTop(token, ',');
    for (const raw of parts) {
      const p = raw.trim();
      if (!p) continue;
      const neg = p.startsWith('!');
      const body = neg ? p.slice(1) : p;
      const seg = body.split(':');
      const nums = [];
      for (const s of seg) {
        if (s === '') { nums.push(null); continue; }
        if (/^-?\d+$/.test(s)) nums.push(parseInt(s, 10));
      }
      if (nums.length === 1 && nums[0] != null) {
        (neg ? exc : inc).push(nums[0]);
      } else if (nums.length >= 2 && nums.some((n) => n != null)) {
        // 起:止:步长 —— 展开（限制长度防滥用）
        let start = nums[0] == null ? 0 : nums[0];
        let end = nums[1] == null ? 100 : nums[1];
        let step = nums[2] == null || nums[2] === 0 ? 1 : nums[2];
        let count = 0;
        if (step > 0) {
          for (let i = start; i <= end && count < 200; i += step, count++) (neg ? exc : inc).push(i);
        } else {
          for (let i = start; i >= end && count < 200; i += step, count++) (neg ? exc : inc).push(i);
        }
      }
    }
    return inc.length || exc.length ? { inc, exc } : null;
  }

  // 对选择出的元素应用索引：支持 .N / !N / @attr@index
  function applyIndex(nodes, idxSpec) {
    if (!idxSpec) return nodes;
    const { inc, exc } = idxSpec;
    if (exc.length) return nodes.filter((_, i) => !exc.includes(i));
    if (inc.length) return inc.map((i) => nodes[i < 0 ? nodes.length + i : i]).filter(Boolean);
    return nodes;
  }

  // ------------------------------------------------------------ JSONPath 子集 --
  function jsonPath(obj, path) {
    if (!path || path === '$') return obj;
    let cur = obj;
    const tokens = [];
    const re = /\[([^\]]+)\]|\.([^.\[\]]+)/g;
    let m;
    while ((m = re.exec(path)) !== null) {
      if (m[1] != null) tokens.push(m[1].replace(/^['"]|['"]$/g, ''));
      else tokens.push(m[2]);
    }
    if (/^\$/.test(path) && tokens.length && tokens[0] === '$') tokens.shift();
    for (const t of tokens) {
      if (cur == null) return '';
      if (t === '*') {
        if (Array.isArray(cur)) cur = cur;
        else if (typeof cur === 'object') cur = Object.values(cur);
        else return '';
        continue;
      }
      if (/^\d+$/.test(t)) { cur = cur[parseInt(t, 10)]; continue; }
      if (Array.isArray(cur)) {
        const next = [];
        for (const item of cur) if (item && typeof item === 'object' && item[t] != null) next.push(item[t]);
        cur = next;
        continue;
      }
      cur = cur[t];
    }
    if (cur == null) return '';
    if (typeof cur === 'object') {
      try { return JSON.stringify(cur); } catch { return String(cur); }
    }
    return cur;
  }

  // ------------------------------------------------------------ 单条规则求值 --
  // 返回字符串数组（列表规则可能多个值）
  function evalRule(input, rule, context) {
    if (rule == null || rule === '') return [];
    let r = String(rule).trim();

    // 快捷规则：input 本身是 DOM 元素，规则是纯属性/文本名（chapterName:"text" / chapterUrl:"href"）
    if (input && input.nodeType === 1 && /^(text|owntext|html|all|outerhtml|textnodes|href|src|title|alt|value)$/i.test(r)) {
      return queryElement(input, '', r.toLowerCase(), context);
    }

    // || 兜底：依次尝试，取第一个非空结果
    if (r.includes('||')) {
      for (const alt of r.split('||')) {
        const vals = evalRule(input, alt.trim(), context);
        if (vals.length && vals.some((v) => String(v).length)) return vals;
      }
      return [];
    }

    // ## 替换：规则##正则##替换（只处理第一对）
    let replacePair = null;
    const hh = r.indexOf('##');
    if (hh >= 0) {
      const after = r.slice(hh + 2);
      const j = after.indexOf('##');
      if (j >= 0) {
        replacePair = { re: after.slice(0, j), to: after.slice(j + 2) };
        r = r.slice(0, hh);
      } else {
        // 只有一个 ##：视为「正则##空」，即删除匹配
        replacePair = { re: after, to: '' };
        r = r.slice(0, hh);
      }
    }

    let values = [];
    let isJson = false;

    // 显式前缀
    if (/^@json:/i.test(r)) { isJson = true; r = r.replace(/^@json:/i, '').trim(); }
    else if (r.startsWith('@css:') || r.startsWith('@jsoup:')) { r = r.replace(/^@(css|jsoup):/, '').trim(); }
    else if (r.startsWith('@xpath:')) r = r.replace(/^@xpath:/, '').trim();
    else if (/^\$\.?/.test(r) || /^\$\[/.test(r)) isJson = true;

    // 解析三段式 selector@attr@index（属性名段才作为 attr，纯数字/!N 作为 index）
    // 同时支持 Legado 链式：tag.x / class.x / id.x 作为后代选择器拼回 selector
    let selector = r, attr = '', idxSpec = null, jsExtract = null;
    const atParts = r.split('@');
    if (atParts.length > 1) {
      selector = atParts[0];
      const rest = atParts.slice(1);
      const attrTokens = [];
      const chainTokens = [];
      // 属性名白名单：这些段才当作「取属性」，其余按链式选择器处理
      const ATTRS = /^(text|owntext|html|all|outerhtml|textnodes|href|src|title|alt|value|content|id|class|name|data[-\w]*|onclick)$/i;
      for (const seg of rest) {
        const s = seg.trim();
        if (!s) continue;
        if (/^(\d+|!\d+|[\d,:\-]+)$/.test(s) && !isJson) { idxSpec = parseIndex(s); }
        else if (/^js:/i.test(s)) { jsExtract = s.slice(3); }
        else if (/^(tag|class|id)\./i.test(s)) { chainTokens.push(normalizeSelector(s)); }
        else if (ATTRS.test(s)) { attrTokens.push(s); }
        else { chainTokens.push(normalizeSelector(s)); }
      }
      if (chainTokens.length) selector = selector + ' ' + chainTokens.join(' ');
      attr = attrTokens[attrTokens.length - 1] || '';
    }

    // 索引后缀 .N / !N
    if (!idxSpec) {
      const m = selector.match(/^(.*?)\.(\d+)$/);
      if (m) { selector = m[1]; idxSpec = parseIndex(String(m[2])); }
      else {
        const m2 = selector.match(/^(.*?)!(\d+)$/);
        if (m2) { selector = m2[1]; idxSpec = parseIndex('!' + m2[2]); }
      }
    }

    if (isJson) {
      let data = input;
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch { data = null; }
      }
      if (data != null) {
        const v = jsonPath(data, selector.startsWith('$') ? selector : '$' + (selector ? '.' + selector : ''));
        if (v !== '' && v != null) values = [typeof v === 'string' ? v : String(v)];
      }
    } else if (input && input.nodeType) {
      // 输入直接是 DOM 节点（如列表项元素）
      values = queryElement(input, selector, attr, context);
    } else {
      const doc = parseHtml(String(input == null ? '' : input));
      values = queryElement(doc, selector, attr, context);
    }

    values = applyIndex(values, idxSpec);
    values = applyReplace(values, replacePair);
    if (jsExtract) values = applyJs(values, jsExtract, context);
    return values;
  }

  // 执行常见 @js: 提取片段（不 eval 任意代码，只识别安全模式）
  function applyJs(values, expr, context) {
    expr = String(expr).trim();
    const out = [];
    for (const raw of values) {
      const s = String(raw);
      let v = s;
      // result.match(/正则/)[n]
      let m = expr.match(/^result\.match\(\s*\/(.+?)\/([gimsuy]*)\s*\)\s*\[\s*(\d+)\s*\]/);
      if (m) {
        try {
          const re = new RegExp(m[1], m[2] || '');
          const mm = re.exec(s);
          v = mm ? (mm[Number(m[3])] || '') : '';
        } catch { v = ''; }
      } else {
        // result.replace(/正则/, '替换')
        m = expr.match(/^result\.replace\(\s*\/(.+?)\/([gimsuy]*)\s*,\s*['"](.*?)['"]\s*\)/);
        if (m) {
          try { v = s.replace(new RegExp(m[1], m[2] || 'g'), m[3]); } catch { /* keep */ }
        } else if (/^result$/.test(expr)) {
          v = s;
        } else if (/`\$\{book\.origin\}/.test(expr) || /\+\s*['"]/.test(expr)) {
          // 简单字符串拼接兜底：忽略，返回原值（封面等辅助字段不影响正文）
          v = s;
        }
      }
      if (v) out.push(v);
    }
    return out;
  }

  function applyReplace(values, pair) {
    if (!pair || !pair.re) return values;
    let re;
    try { re = new RegExp(pair.re, 'g'); }
    catch { return values; }
    return values.map((v) => String(v).replace(re, pair.to || ''));
  }

  function parseHtml(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    return doc;
  }

  // 把 Legado 选择器前缀归一化为标准 CSS：
  //   tag.a -> a, class.foo -> .foo, id.bar -> #bar, id.X@tag.a 由调用方拆段
  function normalizeSelector(selector) {
    return String(selector || '')
      .replace(/\bid\.([\w-]+)/g, '#$1')
      .replace(/\bclass\.([\w-]+)/g, '.$1')
      .replace(/\btag\.([a-zA-Z][\w-]*)/g, '$1')
      .trim();
  }

  // 逐段查询：支持选择器中嵌入的 .N / !N 索引（如 .item.1 .title）
  function querySelectorChain(root, selector) {
    let sel = normalizeSelector(selector);
    if (!sel) return root.nodeType === 9 ? [root.body] : [root];

    // 按空格拆段（简单情况；选择器内含空格的引号属性暂不处理）
    const segs = sel.split(/\s+/);
    let current = [root];
    for (const seg of segs) {
      if (!seg) continue;
      // 提取段尾索引 .N / !N（N 为纯数字）
      let idx = null, base = seg;
      const mIdx = base.match(/^(.*?)\.(\d+)$/);
      if (mIdx) { base = mIdx[1]; idx = parseIndex(String(mIdx[2])); }
      else {
        const mEx = base.match(/^(.*?)!(\d+)$/);
        if (mEx) { base = mEx[1]; idx = parseIndex('!' + mEx[2]); }
      }
      if (!base) continue;
      const next = [];
      for (const node of current) {
        try {
          const found = Array.from(node.querySelectorAll(base));
          next.push(...found);
        } catch { return []; }
      }
      current = idx ? applyIndex(next, idx) : next;
      if (!current.length) break;
    }
    return current;
  }

  function queryElement(root, selector, attr, context) {
    let nodes = [];
    if (!selector || selector === '*') {
      nodes = root.nodeType === 9 ? [root.body] : [root];
    } else {
      nodes = querySelectorChain(root, selector);
    }
    nodes = applyIndex(nodes, null);
    const out = [];
    const a = (attr || 'outerhtml').toLowerCase();
    for (const node of nodes) {
      if (a === 'text' || a === 'owntext') {
        // 去掉脚本样式再取文本
        const clone = node.cloneNode(true);
        clone.querySelectorAll?.('script,style,noscript').forEach((n) => n.remove());
        out.push(normSpace(clone.textContent || ''));
      } else if (a === 'html' || a === 'all') {
        const clone = node.cloneNode(true);
        clone.querySelectorAll?.('script,style,noscript').forEach((n) => n.remove());
        out.push(clone.innerHTML || '');
      } else if (a === 'outerhtml') {
        out.push(node.outerHTML || '');
      } else if (a === 'textnodes') {
        const texts = [];
        node.childNodes.forEach((n) => { if (n.nodeType === 3 && n.textContent.trim()) texts.push(n.textContent.trim()); });
        out.push(texts.join('\n'));
      } else {
        let v = node.getAttribute && node.getAttribute(a);
        if (v != null && String(v).trim()) {
          // 仅链接类属性转绝对地址；onclick/自定义属性保持原值供 @js: 提取
          if ((a === 'href' || a === 'src') && context && context.base) {
            v = absoluteUrl(String(v), context.base);
          }
          out.push(String(v).trim());
        }
      }
    }
    return out.filter((v) => v !== '' && v != null);
  }

  // ------------------------------------------------------------- 模板变量 --
  function fillTemplate(str, vars) {
    return String(str == null ? '' : str).replace(/\{\{([^}]+)\}\}/g, (_, expr) => {
      const key = String(expr).trim();
      if (vars[key] != null) return String(vars[key]);
      // Legado 常见表达式：java.encodeURI(key) / encodeURIComponent(key) / java.encodeURIComponent(key)
      // vars.key 已是 encodeURIComponent 结果，直接返回避免二次编码
      const enc = /^(?:java\.)?(?:encodeURIComponent|encodeURI|urlEncode)\(\s*(?:key|searchKey)\s*\)$/i.exec(key);
      if (enc) return vars.key != null ? String(vars.key) : '';
      if (key.startsWith('$.')) {
        const v = jsonPath(vars.__json || {}, key);
        return v == null ? '' : String(v);
      }
      return '';
    });
  }

  // 拆分 URL 后面的 ,{...} 请求选项
  function parseUrlOption(rawUrl, vars) {
    let url = String(rawUrl || '').trim();
    let options = {};
    // 找到顶层逗号 + JSON 对象
    const idx = url.indexOf(',{');
    if (idx > 0) {
      const optText = url.slice(idx + 1);
      const candidate = optText.trim();
      try {
        options = JSON.parse(candidate);
        url = url.slice(0, idx);
      } catch {
        // 宽松写法：单引号/无引号键，尝试括号闭合部分
        const close = url.lastIndexOf('}');
        if (close > idx) {
          let objText = url.slice(idx + 1, close + 1);
          objText = objText.replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":').replace(/'/g, '"');
          try { options = JSON.parse(objText); url = url.slice(0, idx); } catch { /* ignore */ }
        }
      }
    }
    const finalUrl = fillTemplate(url, vars);
    return { url: finalUrl, options };
  }

  // ------------------------------------------------------------------ fetch --
  // 解析书源级 header（Legado 常见 JSON 字符串或对象），供所有请求合并
  function parseSourceHeader(source) {
    const h = source && source.header;
    if (!h) return {};
    if (typeof h === 'object') return h;
    try {
      const o = JSON.parse(String(h));
      return o && typeof o === 'object' ? o : {};
    } catch { return {}; }
  }

  // 目标站点偶发限流（429）时的退避重试：间隔 1.5 秒，最多重试 3 次。
  const RETRY_429_DELAY = 1500;
  const RETRY_429_MAX = 3;

  async function fetchPage(rawUrl, vars, base, sourceHeader) {
    const { url, options } = parseUrlOption(rawUrl, vars);
    if (!url) throw new Error('空地址');
    const payload = {
      url: absoluteUrl(url, base),
      method: options.method || 'GET',
      headers: Object.assign({}, sourceHeader || {}, options.headers || {}),
      charset: options.charset || ''
    };
    if (options.body != null) {
      payload.body = typeof options.body === 'string' ? fillTemplate(options.body, vars) : options.body;
    }
    const body = JSON.stringify(payload);
    let data, resp;
    for (let attempt = 0; ; attempt++) {
      resp = await fetch('/api/proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
      });
      data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || ('抓取失败 HTTP ' + resp.status));
      // 代理把上游状态码放在 data.status；429 为限流，退避后重试
      if (data.ok === false && Number(data.status) === 429 && attempt < RETRY_429_MAX) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_429_DELAY));
        continue;
      }
      break;
    }
    if (data.ok === false) throw new Error('目标站点返回 ' + data.status);
    return { text: data.text || '', url: data.finalUrl || payload.url };
  }

  // ------------------------------------------------------------ 高层解析 API --
  function first(rule, input, ctx) {
    if (rule == null || rule === '') return '';
    // && 拼接：多段各自取值，取每段第一个非空并用空格连接
    if (String(rule).includes('&&')) {
      const segs = String(rule).split('&&').filter((x) => x.trim());
      if (segs.length > 1) {
        const parts = segs.map((seg) => {
          const vals = evalRule(input, seg.trim(), ctx);
          return vals.length ? String(vals[0]).trim() : '';
        }).filter(Boolean);
        return parts.join(' ');
      }
    }
    const vals = evalRule(input, rule, ctx);
    return vals.length ? String(vals[0]).trim() : '';
  }

  function listItems(rule, input, ctx) {
    if (!rule) return [];
    let r = String(rule).trim();
    // AllInOne 正则：以 : 开头（如 :<a href="(.+?)">(.+?)</a>）
    if (r.startsWith(':')) {
      const vals = [];
      try {
        const re = new RegExp(r.slice(1), 'g');
        let m;
        while ((m = re.exec(String(input))) !== null) {
          vals.push({ __regex: m });
          if (vals.length > 500) break;
        }
      } catch { /* ignore */ }
      return vals;
    }
    // 显式 json
    let isJson = false;
    if (/^@json:/i.test(r)) { isJson = true; r = r.replace(/^@json:/i, '').trim(); }
    else if (/^\$\.?/.test(r) || /^\$\[/.test(r)) isJson = true;

    if (isJson) {
      let data = input;
      if (typeof data === 'string') { try { data = JSON.parse(data); } catch { data = null; } }
      if (data == null) return [];
      let v = jsonPath(data, r.startsWith('$') ? r : '$' + (r ? '.' + r : ''));
      // jsonPath 对数组/对象会返回 stringify 结果；列表规则需要还原为真实数组
      if (typeof v === 'string' && /^[\[{]/.test(v)) {
        try { v = JSON.parse(v); } catch { /* keep string */ }
      }
      if (Array.isArray(v)) return v;
      if (v && typeof v === 'object') return [v];
      return [];
    }

    const doc = parseHtml(String(input || ''));
    // 列表规则：把 @ 链式段(tag./class./id.)拼回选择器，丢弃 @attr 段
    const atParts = r.split('@');
    let sel = normalizeSelector(atParts[0]);
    const chain = [];
    const ATTRS = /^(text|owntext|html|all|outerhtml|href|src|title|alt|value|content|data[-\w]*)$/i;
    for (const seg of atParts.slice(1)) {
      const s = seg.trim();
      if (!s || /^(\d+|!\d+|[\d,:\-]+)$/.test(s) || /^js:/i.test(s)) continue;
      if (/^(tag|class|id)\./i.test(s)) chain.push(normalizeSelector(s));
      else if (!ATTRS.test(s)) chain.push(normalizeSelector(s));
    }
    if (chain.length) sel = sel + ' ' + chain.join(' ');
    // 段尾索引 .N（如 tag.tbody.0 -> tbody.0 取第1个 tbody）
    let idxSpec = null;
    const mIdx = sel.match(/^(.*?)\.(\d+)$/);
    if (mIdx) { sel = mIdx[1]; idxSpec = parseIndex(mIdx[2]); }
    try {
      let nodes = Array.from(doc.querySelectorAll(sel));
      if (idxSpec) nodes = applyIndex(nodes, idxSpec);
      return nodes;
    } catch { return []; }
  }

  function fieldFromItem(rule, item, ctx) {
    if (!rule) return '';
    // 正则列表项：$1 $2
    if (item && item.__regex) {
      const m = item.__regex;
      return String(rule).replace(/\$(\d+)/g, (_, n) => m[parseInt(n, 10)] || '');
    }
    if (item && typeof item === 'object' && !(item.nodeType)) {
      // JSON 对象项：规则若含 {{$.xxx}} 模板，先按当前项填充再求值
      if (/\{\{\$\./.test(String(rule))) {
        const filled = fillTemplate(String(rule), { __json: item });
        // 纯 URL 模板（如 https://x.com/?id={{$.id}}）填充后直接作为值返回
        if (/^https?:\/\//i.test(filled)) return filled;
        return first(filled, item, ctx);
      }
      // JSON 对象项：把对象序列化后按 JSONPath 取
      return first(rule, item, ctx);
    }
    return first(rule, item, ctx);
  }

  // --------------------------------------------------------------- 书源操作 --
  function getSourceUrl(source, path) {
    return absoluteUrl(path || '', source.bookSourceUrl || '');
  }

  async function search(source, keyword, page) {
    const base = source.bookSourceUrl || '';
    const searchUrl = source.searchUrl || '';
    if (!searchUrl) return [];
    const extracted = parseUrlOption(searchUrl, {});
    const opts = extracted.options || {};
    const vars = {
      key: encodeURIComponent(keyword),
      searchKey: encodeURIComponent(keyword),
      page: String(page || 1),
      baseUrl: base
    };
    const pageResult = await fetchPage(searchUrl, vars, base, parseSourceHeader(source));
    const html = pageResult.text;
    const ctx = { base: pageResult.url };

    const rule = source.ruleSearch || {};
    const items = listItems(rule.bookList, html, ctx);
    const results = [];
    for (const item of items.slice(0, 100)) {
      const name = fieldFromItem(rule.name, item, ctx) ||
        (item.textContent ? normSpace(item.textContent).slice(0, 40) : '');
      if (!name) continue;
      let bookUrl = fieldFromItem(rule.bookUrl, item, ctx);
      if (!bookUrl && item.__regex) bookUrl = String(item.__regex[1] || '');
      results.push({
        name,
        author: fieldFromItem(rule.author, item, ctx),
        kind: fieldFromItem(rule.kind, item, ctx),
        lastChapter: fieldFromItem(rule.lastChapter, item, ctx),
        intro: fieldFromItem(rule.intro, item, ctx),
        coverUrl: fieldFromItem(rule.coverUrl, item, ctx),
        bookUrl: absoluteUrl(bookUrl, pageResult.url),
        sourceName: source.bookSourceName || source.bookSourceUrl
      });
    }
    void opts;
    return results;
  }

  async function bookInfo(source, bookUrl) {
    const base = source.bookSourceUrl || '';
    const page = await fetchPage(bookUrl, { baseUrl: base }, base, parseSourceHeader(source));
    const ctx = { base: page.url };
    // 优先用详情规则，缺失字段才回退搜索规则（顺序不能反，否则同名规则被覆盖）
    const infoRule = source.ruleBookInfo || {};
    const searchRule = source.ruleSearch || {};
    const rule = Object.assign({}, searchRule, infoRule);
    const doc = parseHtml(page.text);
    const pick = (key) => first(rule[key] || rule['rule' + key], doc, ctx);
    return {
      name: pick('name'),
      author: pick('author'),
      intro: pick('intro'),
      coverUrl: pick('coverUrl'),
      lastChapter: pick('lastChapter'),
      tocUrl: absoluteUrl(pick('tocUrl') || bookUrl, page.url),
      bookUrl: page.url
    };
  }

  async function toc(source, bookUrl, info) {
    const base = source.bookSourceUrl || '';
    const tocUrl = (info && info.tocUrl) || bookUrl;
    const page = await fetchPage(tocUrl, { baseUrl: base }, base, parseSourceHeader(source));
    const ctx = { base: page.url };
    const rule = source.ruleToc || {};
    const items = listItems(rule.chapterList, page.text, ctx);
    const chapters = [];
    for (const item of items) {
      const title = fieldFromItem(rule.chapterName, item, ctx) ||
        (item.textContent ? normSpace(item.textContent).slice(0, 80) : '');
      if (!title) continue;
      let url = fieldFromItem(rule.chapterUrl, item, ctx);
      if (!url && item.__regex) url = String(item.__regex[1] || '');
      chapters.push({ title, url: absoluteUrl(url, page.url) });
    }
    return chapters;
  }

  async function content(source, chapterUrl) {
    const base = source.bookSourceUrl || '';
    const page = await fetchPage(chapterUrl, { baseUrl: base }, base, parseSourceHeader(source));
    const ctx = { base: page.url };
    const rule = source.ruleContent || {};
    let text = first(rule.content, page.text, ctx);
    if (!text) {
      // 兜底：取 body 文本
      text = normSpace(stripTags(page.text));
    }
    // 去掉 HTML 标签
    if (/<[a-z][\s\S]*>/i.test(text)) text = stripTags(text);
    // replaceRegex：##正则##替换
    const rr = rule.replaceRegex;
    if (rr) {
      const cleaned = String(rr).replace(/^##/, '');
      const parts = cleaned.split('##');
      const re = parts[0];
      const to = parts[1] || '';
      try { text = text.replace(new RegExp(re, 'gm'), to); } catch { /* ignore */ }
    }
    // 规整段落：按换行切，去掉空白行，保留段落
    text = String(text)
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => normSpace(line))
      .filter(Boolean)
      .join('\n\n');
    return { text, url: page.url };
  }

  window.SourceEngine = {
    search, bookInfo, toc, content,
    evalRule, first, jsonPath, absoluteUrl, parseUrlOption,
    // 供调试/测试
    _internal: { splitTop, parseIndex, queryElement, fillTemplate }
  };
})();
