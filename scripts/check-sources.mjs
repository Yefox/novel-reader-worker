#!/usr/bin/env node
/* 书源自动体检：拉取最新书源 -> 对比上次状态 -> 对新增/变更的源跑
 * 搜索 -> 详情 -> 目录 -> 正文 全链路冒烟测试 -> 输出 JSON / Markdown 报告。
 *
 * 设计要点：
 *  - 直接复用前端 public/js/source.js（SourceEngine），与线上行为完全一致；
 *  - 本地起一个微型 HTTP 服务提供 /api/proxy（复用 Worker 的代理与安全策略），
 *    用无头 Chrome 加载测试页，在页面上下文里执行 SourceEngine；
 *  - 状态文件记录每个源的规则指纹，实现「新书源发布后只跑新源」的增量语义。
 *
 * 隐私边界：书源只在本机读取与处理，不会上传到任何服务端；本地 /api/proxy
 *           仅代发目标页面请求，与本站阅读时的抓取行为一致。
 *
 * 用法见：node scripts/check-sources.mjs --help
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import iconv from 'iconv-lite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const REPORT_DIR = path.join(ROOT, 'reports');
const CONFIG_PATH = path.join(__dirname, 'sources.config.json');
const STATE_PATH = path.join(REPORT_DIR, '.last-state.json');

const DEFAULT_CONFIG = {
  subscriptions: [],
  files: [path.join(PUBLIC_DIR, 'shuyuan.json')],
  keyword: '斗破苍穹',
  timeoutMs: 15000,
  concurrency: 2,
  minContentLength: 40,
  chrome: ''
};

// ---------------------------------------------------------------- CLI --
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const key = a.slice(2);
    if (key === 'help' || key === 'h') { out.help = true; continue; }
    if (key === 'all' || key === 'only-new' || key === 'no-browser') { out[key] = true; continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) { out[key] = true; continue; }
    out[key] = next;
    i++;
  }
  return out;
}

function pushUnique(arr, val) {
  if (val && !arr.includes(val)) arr.push(val);
}

function printHelp() {
  console.log(`
书源自动体检脚本

用法：
  node scripts/check-sources.mjs [选项]

选项：
  --file <路径>        本地书源 JSON 文件（可多次指定，默认 public/shuyuan.json）
  --url <地址>         书源订阅地址，支持 JSON / base64（可多次指定）
  --keyword <词>       搜索关键词（默认：斗破苍穹）
  --limit <n>          最多测试 n 个源（0=全部）
  --timeout <ms>       单步超时毫秒（默认：15000）
  --concurrency <n>    并发源数（默认：2）
  --only-new           只测相对上次新增/规则变更的源（默认行为）
  --all                强制全量测试
  --out <目录>         报告输出目录（默认：reports）
  --chrome <路径>      指定 Chrome/Edge 可执行文件（默认自动探测）
  --no-browser         不跑真实站点，仅验证书源 JSON 规则结构
  --help               显示本帮助

默认行为：
  读取站点随代码部署的 public/shuyuan.json（可在 sources.config.json 覆盖），
  与 reports/.last-state.json 对比，只跑新增或规则变更的源。
`);
}

// ------------------------------------------------------------ 配置加载 --
async function loadConfig() {
  let cfg = { ...DEFAULT_CONFIG };
  try {
    const raw = await fs.readFile(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    cfg = { ...cfg, ...parsed };
  } catch { /* 无配置文件则用默认值 */ }
  return cfg;
}

// -------------------------------------------------------- 书源文本解析 --
function parseSourceText(text) {
  let raw = String(text || '').trim();
  if (!raw) return [];
  // 去掉可能的 BOM
  raw = raw.replace(/^\uFEFF/, '');
  // base64（阅读 App 订阅常见）：整段无空白且能解出 JSON
  if (!/^[\[{]/.test(raw) && /^[A-Za-z0-9+/=_-]+$/.test(raw) && raw.length > 40) {
    try {
      const b64 = raw.replace(/-/g, '+').replace(/_/g, '/');
      raw = Buffer.from(b64, 'base64').toString('utf8').replace(/^\uFEFF/, '');
    } catch { /* ignore */ }
  }
  let data;
  try { data = JSON.parse(raw); }
  catch { return []; }
  let list = Array.isArray(data) ? data : [data];
  if (!Array.isArray(list) || (list.length === 1 && !list[0].bookSourceUrl)) {
    const obj = list[0];
    if (obj && typeof obj === 'object') list = obj.sources || obj.data || obj.list || [];
  }
  return list.filter((s) => s && typeof s === 'object' && (s.bookSourceUrl || s.bookSourceName));
}

async function fetchSourceList(url, timeoutMs) {
  const resp = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SourceChecker/1.0)' }
  });
  if (!resp.ok) throw new Error('订阅 HTTP ' + resp.status);
  const text = await resp.text();
  const list = parseSourceText(text);
  if (!list.length) throw new Error('订阅未解析出书源（可能需登录或格式不支持）');
  return list;
}

// -------------------------------------------------------- 指纹 / 增量 --
function fingerprint(source) {
  const core = {
    url: source.bookSourceUrl || '',
    searchUrl: source.searchUrl || '',
    ruleSearch: source.ruleSearch || {},
    ruleBookInfo: source.ruleBookInfo || {},
    ruleToc: source.ruleToc || {},
    ruleContent: source.ruleContent || {}
  };
  return crypto.createHash('sha1').update(JSON.stringify(core)).digest('hex').slice(0, 12);
}

async function loadState() {
  try {
    const raw = await fs.readFile(STATE_PATH, 'utf8');
    const data = JSON.parse(raw);
    return data && typeof data === 'object' ? data : { items: {} };
  } catch { return { items: {} }; }
}

async function saveState(items) {
  await fs.mkdir(REPORT_DIR, { recursive: true });
  await fs.writeFile(STATE_PATH, JSON.stringify({
    updatedAt: new Date().toISOString(),
    items
  }, null, 2), 'utf8');
}

// ------------------------------------------------------ 本地代理服务 --
const PROXY_MAX_BYTES = 8 * 1024 * 1024;

function isBlockedHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1' || h === '0.0.0.0') return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^169\.254\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)) return true;
  if (h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan')) return true;
  if (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) return true;
  if (/^::ffff:/.test(h)) return isBlockedHost(h.slice(7));
  return false;
}

function safeProxyUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) throw new Error('未指定地址');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && !/^https?:\/\//i.test(s)) throw new Error('仅支持 http/https 地址');
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  const u = new URL(s);
  if (!/^https?:$/i.test(u.protocol)) throw new Error('仅支持 http/https 地址');
  if (isBlockedHost(u.hostname)) throw new Error('目标地址不在允许范围内');
  u.hash = '';
  return u;
}

function replacementCount(s) {
  let n = 0;
  for (const ch of s) if (ch === '\uFFFD') n++;
  return n;
}

async function decodeProxyResponse(resp, forcedCharset, timeoutMs) {
  const buf = await resp.arrayBuffer();
  const bytes = new Uint8Array(buf);
  if (bytes.length > PROXY_MAX_BYTES) throw new Error('页面内容过大');
  let charset = String(forcedCharset || '').trim();
  if (!charset) {
    const m = (resp.headers.get('content-type') || '').match(/charset\s*=\s*["']?([^;"'\s]+)/i);
    if (m) charset = m[1];
  }
  if (!charset) {
    const head = new TextDecoder().decode(bytes.slice(0, 4096));
    const m = head.match(/<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i);
    if (m) charset = m[1];
  }
  const norm = charset.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (norm && norm !== 'utf8') {
    try { return iconv.decode(Buffer.from(bytes), charset); } catch { /* fall through */ }
  }
  const utf8 = new TextDecoder('utf-8').decode(bytes);
  if (replacementCount(utf8) > 2) {
    try { return iconv.decode(Buffer.from(bytes), 'gb18030'); } catch { /* ignore */ }
  }
  void timeoutMs;
  return utf8;
}

async function proxyFetch(input, timeoutMs) {
  let target;
  try { target = safeProxyUrl(input.url); }
  catch (e) { return { status: 400, body: { ok: false, error: e.message } }; }

  const method = String(input.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/json,text/plain,*/*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
  };
  const allow = new Set(['referer', 'cookie', 'x-requested-with', 'origin', 'authorization', 'content-type', 'accept', 'cf-access-client-id', 'cf-access-client-secret']);
  for (const [k, v] of Object.entries(input.headers || {})) {
    if (allow.has(String(k).toLowerCase()) && v != null) headers[String(k)] = String(v);
  }
  if (input.referer && !headers.Referer) {
    try { headers.Referer = new URL(input.referer, target).toString(); } catch { /* ignore */ }
  }
  const init = { method, headers, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) };
  if (method === 'POST') {
    if (typeof input.body === 'string') {
      init.body = input.body;
      if (!headers['Content-Type'] && !headers['content-type']) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
      }
    } else if (input.body && typeof input.body === 'object') {
      init.body = JSON.stringify(input.body);
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
    }
  }
  try {
    const resp = await fetch(target.toString(), init);
    const text = await decodeProxyResponse(resp, input.charset, timeoutMs);
    return {
      status: 200,
      body: {
        ok: resp.ok, status: resp.status,
        url: resp.url || target.toString(), finalUrl: resp.url || target.toString(),
        text, headers: { 'content-type': resp.headers.get('content-type') || '' }
      }
    };
  } catch (e) {
    return { status: 502, body: { ok: false, error: '抓取失败：' + e.message } };
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function startServer(timeoutMs) {
  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/api/proxy' && req.method === 'POST') {
        let input;
        try { input = JSON.parse(await readBody(req)); }
        catch { input = {}; }
        const result = await proxyFetch(input, timeoutMs);
        res.writeHead(result.status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result.body));
        return;
      }
      if (u.pathname === '/__test__') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><meta charset="utf-8"><title>source test</title><script src="/js/source.js"></script>');
        return;
      }
      if (u.pathname.startsWith('/js/')) {
        const file = path.resolve(PUBLIC_DIR, '.' + u.pathname);
        if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end(); return; }
        try {
          const body = await fs.readFile(file);
          res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
          res.end(body);
        } catch { res.writeHead(404); res.end('not found'); }
        return;
      }
      res.writeHead(404); res.end('not found');
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

// -------------------------------------------------------- 浏览器探测 --
function detectChrome(explicit) {
  const candidates = [explicit, process.env.CHROME_PATH, process.env.CHROME_BIN,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean);
  for (const p of candidates) {
    try { if (p && existsSync(p)) return p; }
    catch { /* ignore */ }
  }
  return '';
}

// ---------------------------------------------------------- 规则自检 --
function staticCheck(source) {
  const missing = [];
  if (!source.searchUrl) missing.push('searchUrl');
  if (!source.ruleSearch || !source.ruleSearch.bookList) missing.push('ruleSearch.bookList');
  if (!source.ruleToc || !source.ruleToc.chapterList) missing.push('ruleToc.chapterList');
  if (!source.ruleContent || !source.ruleContent.content) missing.push('ruleContent.content');
  return missing;
}

// ---------------------------------------------------------- 报告输出 --
function fmtDate(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function writeReports(results, meta, outDir) {
  await fs.mkdir(outDir, { recursive: true });
  const stamp = fmtDate(new Date());
  const jsonPath = path.join(outDir, `source-check-${stamp}.json`);
  const mdPath = path.join(outDir, `source-check-${stamp}.md`);
  const ok = results.filter((r) => r.ok).length;
  const fail = results.length - ok;

  await fs.writeFile(jsonPath, JSON.stringify({
    generatedAt: new Date().toISOString(),
    meta: { ...meta, total: results.length, ok, fail },
    results
  }, null, 2), 'utf8');

  const lines = [
    '# 书源体检报告',
    '',
    `- 生成时间：${new Date().toLocaleString('zh-CN')}`,
    `- 关键词：${meta.keyword} ｜ 模式：${meta.incremental ? '仅新增/变更' : '全量'}`,
    `- 测试源数：${results.length} ｜ 可用：**${ok}** ｜ 失败：${fail}`,
    '',
    '| 书源 | 搜索 | 目录章数 | 正文字数 | 耗时 | 结果 |',
    '| --- | ---: | ---: | ---: | ---: | --- |'
  ];
  for (const r of results) {
    const name = String(r.name || r.url || '').replace(/\|/g, '\\|');
    lines.push(`| ${name} | ${r.search || 0} | ${r.chapters || 0} | ${r.contentLen || 0} | ${r.ms || 0}ms | ${r.ok ? '✅ 可用' : '❌ ' + String(r.error || '').replace(/\|/g, '\\|')} |`);
  }
  lines.push('', '> 失败多为目标站点 403 / 规则过期 / 需要 Cookie，不一定代表脚本问题。', '');
  await fs.writeFile(mdPath, lines.join('\n'), 'utf8');
  return { jsonPath, mdPath };
}

// -------------------------------------------------------------- 主流程 --
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { printHelp(); return; }

  const cfg = await loadConfig();
  const numbers = {
    timeout: args.timeout ? Number(args.timeout) : cfg.timeoutMs,
    concurrency: args.concurrency ? Number(args.concurrency) : cfg.concurrency,
    limit: args.limit ? Number(args.limit) : 0,
    minLen: cfg.minContentLength
  };
  const keyword = args.keyword || cfg.keyword || DEFAULT_CONFIG.keyword;
  const incremental = args.all ? false : true;
  const outDir = args.out ? path.resolve(args.out) : REPORT_DIR;

  // 1) 收集书源
  const subscriptions = [...(cfg.subscriptions || [])];
  if (args.url) (Array.isArray(args.url) ? args.url : [args.url]).forEach((u) => pushUnique(subscriptions, u));
  const files = [...(cfg.files || [])];
  if (args.file) (Array.isArray(args.file) ? args.file : [args.file]).forEach((f) => pushUnique(files, f));

  let all = [];
  const sourceNotes = [];
  for (const url of subscriptions) {
    try {
      const list = await fetchSourceList(url, numbers.timeout);
      all.push(...list);
      sourceNotes.push(`订阅 ${url}: ${list.length} 个`);
    } catch (e) {
      sourceNotes.push(`订阅 ${url}: 失败 - ${e.message}`);
    }
  }
  for (const file of files) {
    const filePath = path.resolve(__dirname, file);
    try {
      const list = parseSourceText(await fs.readFile(filePath, 'utf8'));
      all.push(...list);
      sourceNotes.push(`文件 ${filePath}: ${list.length} 个`);
    } catch (e) {
      sourceNotes.push(`文件 ${file}: 失败 - ${e.message}`);
    }
  }
  // 去重（按 bookSourceUrl）
  const seen = new Set();
  all = all.filter((s) => {
    const k = s.bookSourceUrl || s.bookSourceName;
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (numbers.limit > 0) all = all.slice(0, numbers.limit);
  if (!all.length) {
    console.error('没有可测试的书源。请检查 sources.config.json 或传入 --file / --url。');
    sourceNotes.forEach((n) => console.error('  ' + n));
    process.exitCode = 1;
    return;
  }

  // 2) 增量筛选
  const state = await loadState();
  let targets = all;
  if (incremental) {
    targets = all.filter((s) => !state.items[fingerprint(s)]);
    if (!targets.length) {
      console.log(`共 ${all.length} 个书源，与上次一致，无新增/变更，跳过测试。`);
      console.log('如需强制全量，请加 --all。');
      return;
    }
  }

  console.log(`待测试 ${targets.length} 个书源（关键词：${keyword}，并发：${numbers.concurrency}）`);
  sourceNotes.forEach((n) => console.log('  ' + n));

  // 3) 模式一：仅规则静态自检
  if (args['no-browser']) {
    const results = targets.map((s) => {
      const missing = staticCheck(s);
      return {
        name: s.bookSourceName || s.bookSourceUrl, url: s.bookSourceUrl,
        ok: missing.length === 0, error: missing.length ? '缺少规则: ' + missing.join(', ') : '',
        search: 0, chapters: 0, contentLen: 0, ms: 0, staticOnly: true
      };
    });
    const { jsonPath, mdPath } = await writeReports(results, { keyword, incremental, sourceNotes, mode: 'static' }, outDir);
    printSummary(results, jsonPath, mdPath);
    return;
  }

  // 4) 模式二：真实链路测试
  let chromium;
  try { ({ chromium } = await import('playwright-core')); }
  catch { console.error('缺少 playwright-core，请先 npm install。'); process.exitCode = 1; return; }

  const chromePath = detectChrome(args.chrome || cfg.chrome);
  if (!chromePath) {
    console.error('未找到 Chrome/Edge，请用 --chrome <路径> 指定，或设置 CHROME_PATH 环境变量。');
    process.exitCode = 1;
    return;
  }

  const { server, port } = await startServer(numbers.timeout);
  let browser;
  try {
    browser = await chromium.launch({ executablePath: chromePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}/__test__`, { waitUntil: 'load' });
    const hasEngine = await page.evaluate(() => typeof window.SourceEngine === 'object');
    if (!hasEngine) throw new Error('SourceEngine 未加载，检查 public/js/source.js');

    const results = [];
    for (let i = 0; i < targets.length; i += numbers.concurrency) {
      const batch = targets.slice(i, i + numbers.concurrency);
      const batchRes = await page.evaluate(async ({ sources, keyword, timeout, minLen }) => {
        async function testOne(src) {
          const rec = {
            name: src.bookSourceName || src.bookSourceUrl,
            url: src.bookSourceUrl, stage: '', error: '', ms: 0,
            search: 0, chapters: 0, contentLen: 0, sample: '', ok: false
          };
          const t0 = Date.now();
          const step = (label, fn) => Promise.race([
            Promise.resolve().then(fn),
            new Promise((_, rej) => setTimeout(() => rej(new Error(label + ' 超时')), timeout))
          ]);
          try {
            rec.stage = 'search';
            const books = await step('搜索', () => window.SourceEngine.search(src, keyword, 1));
            rec.search = books.length;
            if (!books.length) throw new Error('搜索无结果');
            const book = books[0];
            rec.stage = 'bookInfo';
            const info = await step('详情', () => window.SourceEngine.bookInfo(src, book.bookUrl));
            rec.stage = 'toc';
            const chapters = await step('目录', () => window.SourceEngine.toc(src, book.bookUrl, info));
            rec.chapters = chapters.length;
            if (!chapters.length) throw new Error('目录为空');
            const ch = chapters[Math.min(2, chapters.length - 1)];
            rec.stage = 'content';
            const content = await step('正文', () => window.SourceEngine.content(src, ch.url));
            rec.contentLen = (content.text || '').length;
            rec.sample = (content.text || '').slice(0, 100);
            if (rec.contentLen < minLen) throw new Error('正文过短(' + rec.contentLen + ')');
            rec.ok = true;
          } catch (e) {
            rec.error = (e && e.message) || String(e);
          }
          rec.ms = Date.now() - t0;
          return rec;
        }
        return Promise.all(sources.map(testOne));
      }, { sources: batch, keyword, timeout: numbers.timeout, minLen: numbers.minLen });
      results.push(...batchRes);
      batchRes.forEach((r) => console.log(`  ${r.ok ? 'OK  ' : 'FAIL'} ${r.name} - ${r.ok ? `${r.chapters}章 / ${r.contentLen}字 / ${r.ms}ms` : r.error}`));
    }

    // 5) 更新状态（保留历史项）
    for (const src of targets) {
      const fp = fingerprint(src);
      state.items[fp] = { name: src.bookSourceName || '', url: src.bookSourceUrl || '', checkedAt: new Date().toISOString() };
    }
    await saveState(state.items);

    const { jsonPath, mdPath } = await writeReports(results, { keyword, incremental, sourceNotes, mode: 'live' }, outDir);
    printSummary(results, jsonPath, mdPath);
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

function printSummary(results, jsonPath, mdPath) {
  const ok = results.filter((r) => r.ok).length;
  console.log(`\n完成：${results.length} 个源，可用 ${ok}，失败 ${results.length - ok}`);
  console.log('报告：' + jsonPath);
  console.log('     ' + mdPath);
}

main().catch((e) => {
  console.error('脚本异常：' + (e && e.stack || e));
  process.exitCode = 1;
});
