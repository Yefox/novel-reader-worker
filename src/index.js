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

async function handleApi(request, env, url) {
  const route = url.pathname;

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
const AUTH_COOKIE = 'novel_auth';
const AUTH_MAX_AGE = 60 * 60 * 24 * 30; // 30 days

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

function loginPage() {
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>访问验证 · 阅架</title>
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
<h1>阅架 · 访问验证</h1>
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
    const protectedSite = !!String(env.APP_PASSWORD || '');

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

    // 其余请求：需要口令
    if (protectedSite && !(await isAuthed(request, env))) {
      if (url.pathname.startsWith('/api/')) return fail(401, '需要访问口令');
      return loginPage();
    }

    if (url.pathname.startsWith('/api/')) return handleApi(request, env, url);
    return env.ASSETS.fetch(request);
  }
};
