import iconv from 'iconv-lite';

/**
 * WebDAV 小说阅读器 · Cloudflare Worker
 *
 * WebDAV 凭据通过 Secrets 配置：
 *   WEBDAV_URL / WEBDAV_USER / WEBDAV_PASSWORD
 *
 * 接口：
 *   GET /api/config
 *   GET /api/list?path=
 *   GET /api/file?path=
 * 其余请求交给 Workers Static Assets。
 */

const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?>' +
  '<d:propfind xmlns:d="DAV:"><d:prop>' +
  '<d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:displayname/>' +
  '</d:prop></d:propfind>';

const TEXT_EXTS = new Set(['txt', 'md', 'markdown', 'log', 'html', 'htm']);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    }
  });
}

function fail(status, message) {
  return json({ error: message }, status);
}

function normalizeBaseUrl(input) {
  let s = String(input || '').trim();
  if (!s) throw new Error('WEBDAV_URL 未配置');
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  const u = new URL(s);
  if (!u.hostname) throw new Error('WEBDAV_URL 无效');
  u.hash = '';
  u.search = '';
  u.pathname = u.pathname.replace(/\/+$/, '') + '/';
  return u.toString();
}

function getConfig(env) {
  const raw = String(env.WEBDAV_URL || '').trim();
  if (!raw || !env.WEBDAV_USER || !env.WEBDAV_PASSWORD) return null;
  try {
    return {
      url: normalizeBaseUrl(raw),
      username: String(env.WEBDAV_USER),
      password: String(env.WEBDAV_PASSWORD)
    };
  } catch {
    return null;
  }
}

const SAVED_TXT_MAX = 20 * 1024 * 1024; // 单本 TXT 上限 20MB

// 仅允许 webbook/ 下的 .txt，文件名做白名单清理，拒绝路径穿越。
function validateSavedPath(raw) {
  const s = String(raw || '').trim().replace(/^\/+/, '');
  if (!/^webbook\//i.test(s)) return '';
  const name = s.slice('webbook/'.length);
  if (!name || name.includes('/') || name.includes('\\')) return '';
  if (name === '.' || name === '..' || name.startsWith('.') || !/\.txt$/i.test(name)) return '';
  // 允许中英文、数字、空格与常见标点，其余替换为下划线
  const safe = name.replace(/[^\w\u4e00-\u9fa5 .（）()《》【】\[\]·—\-_.]/g, '_').slice(0, 120);
  return 'webbook/' + safe;
}

const SITE_JSON_MAX = 5 * 1024 * 1024; // site/ 配置文件上限 5MB

// 仅允许 site/ 下的 .json 配置文件（网站配置统一放这里），文件名做白名单清理，拒绝路径穿越。
function validateSitePath(raw) {
  let s = String(raw || '').trim().replace(/^\/+/, '');
  if (/^site\//i.test(s)) s = s.slice('site/'.length); // 允许带或不带 site/ 前缀
  if (!s || s.includes('/') || s.includes('\\')) return '';
  if (s === '.' || s === '..' || s.startsWith('.') || !/\.json$/i.test(s)) return '';
  const safe = s.replace(/[^\w\u4e00-\u9fa5.\-_]/g, '_').slice(0, 120);
  return 'site/' + safe;
}

function normalizeSegments(input) {
  const out = [];
  for (const part of String(input || '').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { out.pop(); continue; }
    out.push(part);
  }
  return out;
}

function buildDavUrl(config, segments, isDir) {
  const base = new URL(config.url);
  const tail = segments.map((s) => encodeURIComponent(s)).join('/');
  const path = base.pathname + (tail ? tail + (isDir ? '/' : '') : '');
  return new URL(path, base.origin).toString();
}

function basicHeader(config) {
  const bytes = new TextEncoder().encode(config.username + ':' + config.password);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return 'Basic ' + btoa(binary);
}

async function davRequest(config, method, segments, options = {}) {
  const url = buildDavUrl(config, segments, options.isDir === true);
  const headers = {
    'Authorization': basicHeader(config),
    'User-Agent': 'NovelWebDAVReader-Worker/1.0',
    ...(options.headers || {})
  };
  const init = { method, headers, redirect: 'follow' };
  if (options.body) init.body = options.body;
  const resp = await fetch(url, init);
  return resp;
}

function xmlDecode(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function pick(xml, tag) {
  const re = new RegExp('<(?:[\\w.-]+:)?' + tag + '\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?' + tag + '>', 'i');
  const m = xml.match(re);
  return m ? xmlDecode(m[1].trim()) : '';
}

function parseMultistatus(xml, config) {
  const basePath = decodeURIComponent(new URL(config.url).pathname).replace(/\/+$/, '');
  const responses = xml.split(/<(?:[\w.-]+:)?response\b[^>]*>/i).slice(1);
  const items = [];

  for (const block of responses) {
    const chunk = block.split(/<(?:[\w.-]+:)?response\b/i)[0];
    let href = pick(chunk, 'href');
    try { href = decodeURIComponent(href); } catch { /* keep as-is */ }
    if (/^https?:\/\//i.test(href)) {
      try { href = new URL(href).pathname; } catch { /* keep as-is */ }
    }
    if (href && !href.startsWith('/')) href = '/' + href;
    if (!href.startsWith(basePath)) continue;

    let rel = href.slice(basePath.length).replace(/^\/+/, '');
    const isDir = /<(?:[\w.-]+:)?collection\s*\/?>/i.test(chunk) ||
      /<(?:[\w.-]+:)?resourcetype\b[^>]*>[\s\S]*?collection/i.test(chunk);
    rel = rel.replace(/\/+$/, '');
    const segments = rel.split('/').filter(Boolean);
    const name = segments.length ? segments[segments.length - 1] : '/';
    const ext = (name.match(/\.([^.]+)$/) || [, ''])[1].toLowerCase();

    items.push({
      name,
      path: segments.join('/'),
      isDir,
      size: Number.parseInt(pick(chunk, 'getcontentlength'), 10) || 0,
      mtime: pick(chunk, 'getlastmodified'),
      supported: isDir || ['txt', 'md', 'markdown', 'log', 'html', 'htm', 'epub', 'pdf'].includes(ext)
    });
  }

  const seen = new Set();
  return items.filter((it) => {
    const key = it.path + '|' + it.isDir;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN', { numeric: true });
  });
}

function replacementCount(s) {
  let n = 0;
  for (const ch of s) if (ch === '\uFFFD') n++;
  return n;
}

function decodeTextBuffer(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
    return { text: new TextDecoder().decode(bytes.slice(3)), encoding: 'UTF-8 (BOM)' };
  }
  if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
    return { text: iconv.decode(Buffer.from(bytes.slice(2)), 'utf16le'), encoding: 'UTF-16LE' };
  }
  if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
    return { text: iconv.decode(Buffer.from(bytes.slice(2)), 'utf16be'), encoding: 'UTF-16BE' };
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'UTF-8' };
  } catch { /* try legacy encodings */ }

  const buf = Buffer.from(bytes);
  const gb = iconv.decode(buf, 'gb18030');
  const big5 = iconv.decode(buf, 'big5');
  if (replacementCount(big5) < replacementCount(gb)) {
    return { text: big5, encoding: 'BIG5' };
  }
  return { text: gb, encoding: 'GB18030' };
}

// ------------------------------------------------------------- web source proxy --
// 用于「网络资源」书源：服务端代发请求绕过浏览器 CORS，并统一解码为 UTF-8 文本。
// 只接受公网 http(s) 地址，禁止内网/回环，避免被当作内网探测代理。

const PROXY_MAX_BYTES = 8 * 1024 * 1024; // 单页最多 8MB

function isBlockedHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1' || h === '0.0.0.0') return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^169\.254\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)) return true; // CGNAT
  if (h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan')) return true;
  // IPv6 私有/回环
  if (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) return true;
  if (/^::ffff:/.test(h)) {
    const ipv4 = h.slice(7);
    return isBlockedHost(ipv4);
  }
  return false;
}

function safeProxyUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) throw new Error('未指定地址');
  // 显式协议但非 http(s) 的直接拒绝，避免 file://、javascript: 等被拼接误入
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && !/^https?:\/\//i.test(s)) {
    throw new Error('仅支持 http/https 地址');
  }
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  const u = new URL(s);
  if (!/^https?:$/i.test(u.protocol)) throw new Error('仅支持 http/https 地址');
  if (isBlockedHost(u.hostname)) throw new Error('目标地址不在允许范围内');
  u.hash = '';
  return u;
}

async function decodeProxyResponse(resp, forcedCharset) {
  const buf = await resp.arrayBuffer();
  const bytes = new Uint8Array(buf);
  if (bytes.length > PROXY_MAX_BYTES) throw new Error('页面内容过大');

  // 优先：调用方指定编码
  let charset = String(forcedCharset || '').trim();
  // 其次：响应头 charset
  if (!charset) {
    const ct = resp.headers.get('content-type') || '';
    const m = ct.match(/charset\s*=\s*["']?([^;"'\s]+)/i);
    if (m) charset = m[1];
  }
  // 再次：HTML meta charset
  if (!charset) {
    const head = new TextDecoder().decode(bytes.slice(0, 4096));
    const m = head.match(/<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i);
    if (m) charset = m[1];
  }

  const norm = charset.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (norm && norm !== 'utf8') {
    try {
      return iconv.decode(Buffer.from(bytes), charset);
    } catch { /* fall through */ }
  }
  // 默认按 UTF-8；若有大量替换字符，尝试 GB18030
  const utf8 = new TextDecoder('utf-8').decode(bytes);
  if (replacementCount(utf8) > 2) {
    try { return iconv.decode(Buffer.from(bytes), 'gb18030'); } catch { /* ignore */ }
  }
  return utf8;
}

async function handleProxy(request) {
  let input;
  try { input = await request.json(); }
  catch { return fail(400, '请求格式错误'); }

  let target;
  try { target = safeProxyUrl(input.url); }
  catch (e) { return fail(400, e.message); }

  const method = String(input.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/json,text/plain,*/*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
  };
  // 仅放行安全的自定义请求头
  const allowHeaders = new Set(['referer', 'cookie', 'x-requested-with', 'origin', 'authorization', 'content-type', 'accept', 'cf-access-client-id', 'cf-access-client-secret']);
  for (const [k, v] of Object.entries(input.headers || {})) {
    if (allowHeaders.has(String(k).toLowerCase()) && v != null) headers[String(k)] = String(v);
  }
  if (input.referer && !headers.Referer) {
    try { headers.Referer = new URL(input.referer, target).toString(); } catch { /* ignore */ }
  }

  const init = { method, headers, redirect: 'follow' };
  if (method === 'POST') {
    const body = input.body;
    if (typeof body === 'string') {
      init.body = body;
      // 表单字符串默认补全 Content-Type，否则多数站点无法解析 POST 参数
      if (!headers['Content-Type'] && !headers['content-type']) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
      }
    } else if (body && typeof body === 'object') {
      init.body = JSON.stringify(body);
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
    }
  }

  try {
    const resp = await fetch(target.toString(), init);
    const text = await decodeProxyResponse(resp, input.charset);
    return json({
      ok: resp.ok,
      status: resp.status,
      url: resp.url || target.toString(),
      finalUrl: resp.url || target.toString(),
      text,
      headers: { 'content-type': resp.headers.get('content-type') || '' }
    });
  } catch (e) {
    return fail(502, '抓取失败：' + e.message);
  }
}

async function handleApi(request, env, url) {
  const route = url.pathname;

  if (route === '/api/proxy' && request.method === 'POST') {
    return handleProxy(request);
  }

  // -------------------------------------- 站点配置（WebDAV site/*.json，访客共用） --
  // GET  /api/site?file=netlistshelf.json  读取配置（返回 data + etag）
  // PUT  /api/site  { file, data, baseEtag }  写入（带 ETag 乐观锁，冲突返回 409）
  // 仅允许 site/ 下的 .json，防止越界；site/ 目录自动创建。webbook/ 仍只存正文 TXT。
  if (route === '/api/site') {
    const config = getConfig(env);
    if (!config) return fail(400, 'WebDAV 未配置');

    if (request.method === 'GET') {
      const target = validateSitePath(url.searchParams.get('file') || 'netlistshelf.json');
      if (!target) return fail(400, '只允许读取 site/ 下的 .json 配置文件');
      const segs = target.split('/');
      try {
        const resp = await davRequest(config, 'GET', segs, { headers: { 'Accept': 'application/json, */*' } });
        if (resp.status === 404) return json({ ok: true, missing: true, data: null, etag: '' });
        if (resp.status === 401 || resp.status === 403) return fail(401, 'WebDAV 认证失败');
        if (!resp.ok) return fail(502, '读取配置失败：HTTP ' + resp.status);
        const text = await resp.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = null; }
        return json({ ok: true, missing: false, data, etag: await sha256Hex(text), path: target });
      } catch (e) { return fail(502, '读取配置失败：' + e.message); }
    }

    if (request.method === 'PUT') {
      let body;
      try { body = await request.json(); }
      catch { return fail(400, '请求体不是合法 JSON'); }
      const target = validateSitePath(body && body.file);
      if (!target) return fail(400, '只允许操作 site/ 下的 .json 文件');
      const data = body && body.data;
      if (!data || typeof data !== 'object' || Array.isArray(data)) return fail(400, 'data 必须是 JSON 对象');
      let text;
      try { text = JSON.stringify(data, null, 2); }
      catch { return fail(400, 'data 无法序列化'); }
      if (new TextEncoder().encode(text).length > SITE_JSON_MAX) return fail(400, '配置超过 5MB 上限');
      const baseEtag = String((body && body.baseEtag) || '');
      try {
        // 确保 site 目录存在（已存在时 WebDAV 返回 405，忽略）
        const mk = await davRequest(config, 'MKCOL', ['site'], { isDir: true });
        if (mk.status >= 400 && mk.status !== 405) return fail(502, '创建 site 目录失败：HTTP ' + mk.status);
        const segs = target.split('/');
        const cur = await davRequest(config, 'GET', segs);
        let curText = '';
        if (cur.ok) curText = await cur.text();
        else if (cur.status !== 404) return fail(502, '读取现有配置失败：HTTP ' + cur.status);
        const curEtag = curText ? await sha256Hex(curText) : '';
        // 乐观锁：客户端带上上次读到的 ETag，不一致说明别人改过，返回 409 让其合并重试
        if (baseEtag && baseEtag !== curEtag) {
          let curData = null;
          try { curData = curText ? JSON.parse(curText) : null; } catch { /* ignore */ }
          return json({ conflict: true, data: curData, etag: curEtag }, 409);
        }
        const resp = await davRequest(config, 'PUT', segs, {
          headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: text
        });
        if (resp.status < 200 || resp.status >= 300) return fail(502, '保存配置失败：HTTP ' + resp.status);
        return json({ ok: true, file: target, etag: await sha256Hex(text) });
      } catch (e) { return fail(502, '保存配置失败：' + e.message); }
    }
    return fail(405, '不支持的请求方法');
  }

  // ------------------------------------------------ 网络书 TXT 存档（WebDAV webbook/） --
  // GET  /api/saved?path=webbook/xxx.txt          读取已保存的正文
  // POST /api/saved  { path, text }               新建/整本覆盖保存（自动建目录）
  // PATCH /api/saved { path, text }               追加内容（增量更新新章节）
  // DELETE /api/saved?path=webbook/xxx.txt        删除存档
  // 仅允许 webbook/ 下的 .txt，防止越界写入 WebDAV 其他目录。
  if (route === '/api/saved') {
    const config = getConfig(env);
    if (!config) return fail(400, 'WebDAV 未配置');
    const rawPath = url.searchParams.get('path') || '';
    const savedPath = validateSavedPath(rawPath);

    if (request.method === 'GET') {
      if (!savedPath) return fail(400, '只允许操作 webbook/ 下的 .txt 文件');
      const segs = savedPath.split('/');
      try {
        const resp = await davRequest(config, 'GET', segs, { headers: { 'Accept': 'text/plain, */*' } });
        if (resp.status === 404) return json({ ok: false, missing: true, text: '' });
        if (resp.status === 401 || resp.status === 403) return fail(401, 'WebDAV 认证失败');
        if (!resp.ok) return fail(502, '读取存档失败：HTTP ' + resp.status);
        return json({ ok: true, text: await resp.text(), path: savedPath });
      } catch (e) { return fail(502, '读取存档失败：' + e.message); }
    }

    if (request.method === 'POST' || request.method === 'PATCH') {
      let body;
      try { body = await request.json(); }
      catch { return fail(400, '请求体不是合法 JSON'); }
      const target = validateSavedPath(body && body.path);
      if (!target) return fail(400, '只允许操作 webbook/ 下的 .txt 文件');
      const text = String((body && body.text) || '');
      if (text.length > SAVED_TXT_MAX) return fail(400, '内容超过 ' + Math.round(SAVED_TXT_MAX / 1024 / 1024) + 'MB 上限');
      try {
        // 确保 webbook 目录存在（已存在时 WebDAV 返回 405，忽略）
        const mk = await davRequest(config, 'MKCOL', ['webbook'], { isDir: true });
        if (mk.status >= 400 && mk.status !== 405) return fail(502, '创建 webbook 目录失败：HTTP ' + mk.status);
        const tSeg = target.split('/');
        let putText = text;
        if (request.method === 'PATCH') {
          const cur = await davRequest(config, 'GET', tSeg);
          if (cur.ok) putText = (await cur.text()) + text;
          else if (cur.status !== 404) return fail(502, '读取现有存档失败：HTTP ' + cur.status);
        }
        const resp = await davRequest(config, 'PUT', tSeg, {
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: putText
        });
        if (resp.status < 200 || resp.status >= 300) return fail(502, '保存失败：HTTP ' + resp.status);
        return json({ ok: true, path: target, bytes: new TextEncoder().encode(putText).length });
      } catch (e) { return fail(502, '保存失败：' + e.message); }
    }

    if (request.method === 'DELETE') {
      if (!savedPath) return fail(400, '只允许操作 webbook/ 下的 .txt 文件');
      const segs = savedPath.split('/');
      try {
        const resp = await davRequest(config, 'DELETE', segs);
        if (resp.status >= 400 && resp.status !== 404) return fail(502, '删除失败：HTTP ' + resp.status);
        return json({ ok: true, path: savedPath });
      } catch (e) { return fail(502, '删除失败：' + e.message); }
    }
    return fail(405, '不支持的请求方法');
  }

  if (route === '/api/config' && request.method === 'GET') {
    const config = getConfig(env);
    return json({
      configured: !!config,
      url: config ? config.url : '',
      username: config ? config.username : '',
      passwordSet: !!config && !!env.WEBDAV_PASSWORD
    });
  }

  if (route === '/api/list' && request.method === 'GET') {
    if (!(await isDavUnlocked(request, env))) return fail(401, '网盘已锁定，请输入密码');
    const config = getConfig(env);
    if (!config) return fail(400, '请先在 Worker 中配置 WEBDAV_URL / WEBDAV_USER / WEBDAV_PASSWORD');
    const segments = normalizeSegments(url.searchParams.get('path') || '');
    try {
      const resp = await davRequest(config, 'PROPFIND', segments, {
        isDir: true,
        headers: { 'Depth': '1', 'Content-Type': 'application/xml; charset=utf-8' },
        body: PROPFIND_BODY
      });
      if (resp.status === 401 || resp.status === 403) return fail(401, 'WebDAV 认证失败，请检查 Secrets');
      if (resp.status >= 400 && resp.status !== 207) return fail(502, '读取目录失败：HTTP ' + resp.status);
      const items = parseMultistatus(await resp.text(), config);
      const current = segments.join('/');
      return json({ path: current, items: items.filter((it) => it.path !== current) });
    } catch (e) {
      return fail(502, '读取目录失败：' + e.message);
    }
  }

  if (route === '/api/file' && request.method === 'GET') {
    if (!(await isDavUnlocked(request, env))) return fail(401, '网盘已锁定，请输入密码');
    const config = getConfig(env);
    if (!config) return fail(400, '请先在 Worker 中配置 WebDAV Secrets');
    const segments = normalizeSegments(url.searchParams.get('path') || '');
    if (!segments.length) return fail(400, '未指定文件');
    const name = segments[segments.length - 1];
    const ext = (name.match(/\.([^.]+)$/) || [, ''])[1].toLowerCase();

    try {
      const resp = await davRequest(config, 'GET', segments, { isDir: false });
      if (resp.status === 401 || resp.status === 403) return fail(401, 'WebDAV 认证失败，请检查 Secrets');
      if (resp.status >= 400) return fail(502, '读取文件失败：HTTP ' + resp.status);

      if (TEXT_EXTS.has(ext)) {
        const decoded = decodeTextBuffer(await resp.arrayBuffer());
        return json({
          type: 'text',
          name,
          encoding: decoded.encoding,
          text: decoded.text,
          size: decoded.text.length
        });
      }

      const types = { epub: 'application/epub+zip', pdf: 'application/pdf' };
      const headers = new Headers();
      headers.set('Content-Type', types[ext] || 'application/octet-stream');
      const length = resp.headers.get('content-length');
      if (length) headers.set('Content-Length', length);
      return new Response(resp.body, { status: 200, headers });
    } catch (e) {
      return fail(502, '读取文件失败：' + e.message);
    }
  }

  return fail(404, '接口不存在');
}

// ---------------------------------------------------------------- access gate --
// 站点访问口令总开关：设为 false 即暂时关闭口令保护（Secret 与代码均保留，改回 true 重新部署即可恢复）
const SITE_PASSWORD_ENABLED = false;
const AUTH_COOKIE = 'novel_auth';
const AUTH_MAX_AGE = 60 * 60 * 24 * 30; // 30 days
// 「我的网盘」专用密码锁：会话级（不设 Max-Age，关闭浏览器即失效），复用 APP_PASSWORD
const DAV_AUTH_COOKIE = 'novel_dav';

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function expectedToken(env) {
  return sha256Hex('novel-auth:' + String(env.APP_PASSWORD || ''));
}

function cookieValue(request, name) {
  const raw = request.headers.get('Cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

async function isAuthed(request, env) {
  const password = String(env.APP_PASSWORD || '');
  if (!password) return true; // 未设置口令时不启用保护
  return cookieValue(request, AUTH_COOKIE) === await expectedToken(env);
}

// 网盘锁的校验值：与全站口令用不同盐，避免两个 cookie 互相通用
async function expectedDavToken(env) {
  return sha256Hex('novel-dav:' + String(env.APP_PASSWORD || ''));
}

// 网盘会话是否已解锁。未设置 APP_PASSWORD 时视为无需密码（不锁）
async function isDavUnlocked(request, env) {
  const password = String(env.APP_PASSWORD || '');
  if (!password) return true;
  return cookieValue(request, DAV_AUTH_COOKIE) === await expectedDavToken(env);
}

// 会话级 cookie：不写 Max-Age，浏览器关闭即失效；HttpOnly 防止脚本读取
function davCookieHeader(token, url, clear = false) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  const maxAge = clear ? '; Max-Age=0' : '';
  return DAV_AUTH_COOKIE + '=' + token + '; Path=/; HttpOnly; SameSite=Lax' + maxAge + secure;
}

function loginPage() {
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>访问验证 · 简阅</title>
<style>
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,"Microsoft YaHei",sans-serif;background:#f5f7fa;color:#1f2937}
@media(prefers-color-scheme:dark){body{background:#0f172a;color:#e5e7eb}}
.card{width:min(92vw,360px);padding:28px;background:#fff;border:1px solid #e5e7eb;border-radius:14px;box-shadow:0 6px 24px rgba(0,0,0,.06)}
@media(prefers-color-scheme:dark){.card{background:#1e293b;border-color:#334155}}
h1{font-size:18px;margin:0 0 6px;font-weight:600}
p{margin:0 0 20px;font-size:13px;color:#6b7280}
input{width:100%;padding:10px 12px;font-size:14px;border:1px solid #d1d5db;border-radius:8px;background:transparent;color:inherit;outline:none}
input:focus{border-color:#2563eb}
button{width:100%;margin-top:14px;padding:10px;font-size:14px;color:#fff;background:#2563eb;border:0;border-radius:8px;cursor:pointer}
.msg{margin-top:12px;font-size:13px;color:#dc2626;min-height:18px}
</style>
</head>
<body>
<div class="card">
<h1>简阅 · 访问验证</h1>
<p>请输入访问口令以继续阅读</p>
<input id="pw" type="password" placeholder="访问口令" autocomplete="current-password" autofocus>
<button id="go">进入</button>
<div class="msg" id="msg"></div>
</div>
<script>
async function login(){
  var pw=document.getElementById('pw').value;
  var msg=document.getElementById('msg');
  msg.textContent='';
  try{
    var r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:pw})});
    if(r.ok){location.reload();return;}
    var d=await r.json().catch(function(){return {};});
    msg.textContent=d.error||'口令错误，请重试';
  }catch(e){msg.textContent='网络错误，请重试';}
}
document.getElementById('go').onclick=login;
document.getElementById('pw').addEventListener('keydown',function(e){if(e.key==='Enter')login();});
</script>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    }
  });
}

function cookieHeader(token, url, maxAge) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return AUTH_COOKIE + '=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + maxAge + secure;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const protectedSite = SITE_PASSWORD_ENABLED && !!String(env.APP_PASSWORD || '');

    // 登录 / 登出 / 状态（始终可用，不受保护）
    if (url.pathname === '/api/login' && request.method === 'POST') {
      let password = '';
      try { password = String((await request.json()).password || ''); } catch { /* ignore */ }
      const input = await sha256Hex('novel-auth:' + password);
      const expect = await expectedToken(env);
      if (input !== expect) return fail(401, '口令错误');
      const res = json({ ok: true });
      res.headers.set('Set-Cookie', cookieHeader(expect, url, AUTH_MAX_AGE));
      return res;
    }

    if (url.pathname === '/api/logout') {
      const res = json({ ok: true });
      res.headers.set('Set-Cookie', cookieHeader('', url, 0));
      return res;
    }

    if (url.pathname === '/api/auth') {
      return json({
        protected: protectedSite,
        authenticated: protectedSite ? await isAuthed(request, env) : true
      });
    }

    // 网盘独立密码锁：状态查询与登录（始终可用，不受全站口令开关影响）
    // enabled 取决于是否设置了 APP_PASSWORD；解锁为会话级 cookie（关浏览器即失效）
    if (url.pathname === '/api/dav-auth' && request.method === 'GET') {
      const enabled = !!String(env.APP_PASSWORD || '');
      return json({ enabled, unlocked: await isDavUnlocked(request, env) });
    }

    if (url.pathname === '/api/dav-login' && request.method === 'POST') {
      const password = String(env.APP_PASSWORD || '');
      let input = '';
      try { input = String((await request.json()).password || ''); } catch { /* ignore */ }
      if (!password || input !== password) return fail(401, '网盘密码错误');
      const res = json({ ok: true });
      res.headers.set('Set-Cookie', davCookieHeader(await expectedDavToken(env), url));
      return res;
    }

    // 其余请求：需要口令
    if (protectedSite && !(await isAuthed(request, env))) {
      if (url.pathname.startsWith('/api/')) return fail(401, '需要访问口令');
      return loginPage();
    }

    if (url.pathname.startsWith('/api/')) return handleApi(request, env, url);
    return env.ASSETS.fetch(request);
  }
};
