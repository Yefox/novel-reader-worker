# 阅架 · WebDAV 小说阅读器（Cloudflare Workers 版）

把网页和 WebDAV 代理一起部署到 **Cloudflare Workers 免费计划**：没有服务器、没有数据库、不需要宝塔。WebDAV 地址、账号、密码全部保存为 Worker Secrets，前端网页没有任何设置入口。

功能与其他版本一致：TXT / EPUB / PDF / HTML 在线阅读、中文编码识别（含 GBK/GB18030/Big5）、章节目录、书签、阅读进度续读、夜间主题。

---

## 工作原理

- `public/`：静态网页（Workers Static Assets），请求免费且不限量
- `src/index.js`：Worker 脚本，只处理 `/api/*`，用 `fetch()` 代理 WebDAV 的 `PROPFIND` / `GET`
- Secrets：`WEBDAV_URL`、`WEBDAV_USER`、`WEBDAV_PASSWORD`

EPUB / PDF 会以流式转发，不整本读入内存；TXT 会在 Worker 内解码后返回 JSON。

---

## 准备

- Node.js 18+
- Cloudflare 账号
- 一个可被公网访问、带**有效 HTTPS 证书**的 WebDAV 服务（坚果云、Nextcloud、群晖等）
  - 注意：Workers 不能访问 `localhost` 或内网地址，生产环境必须是公网地址
  - 自签名证书的 NAS 可能无法通过 Cloudflare 的 TLS 校验

---

## 本地开发

1. 安装依赖：
   ```bash
   npm install
   ```

2. 复制一份 `.dev.vars.example` 为 `.dev.vars`，填入你的 WebDAV 信息：
   ```
   WEBDAV_URL=https://dav.jianguoyun.com/dav/
   WEBDAV_USER=you@example.com
   WEBDAV_PASSWORD=你的应用密码
   ```
   `.dev.vars` 只在本地生效，不会被上传。

3. 启动：
   ```bash
   npm run dev
   ```
   打开 <http://127.0.0.1:8787>。

---

## 部署到 Cloudflare

1. 登录：
   ```bash
   npx wrangler login
   ```

2. 写入三个 Secret（逐条执行，按提示输入内容）：
   ```bash
   npx wrangler secret put WEBDAV_URL
   npx wrangler secret put WEBDAV_USER
   npx wrangler secret put WEBDAV_PASSWORD
   ```

3. 部署：
   ```bash
   npm run deploy
   ```
   首次部署会得到一个 `https://novel-reader-worker.<你的子域>.workers.dev` 地址。

4. 绑定自己的域名（可选）
   在 Cloudflare 控制台进入该 Worker → **Settings → Domains & Routes → Custom Domain**，添加域名即可。也可以在 `wrangler.toml` 里配置 `routes`。

5. 修改配置
   重新执行对应的 `wrangler secret put ...`，然后运行 `npm run deploy` 使其生效。前端无需改动，也没有设置入口。

## 网盘密码锁（当前启用的保护方式）

站点本身无需口令，直接打开即可进入「网络资源」。但「我的网盘」受一道独立密码锁保护：默认不显示网盘文件，需在网盘页输入密码解锁后才能查看目录与正文。

- 密码值复用 Secret `APP_PASSWORD`（即原来的全站访问口令）：
  ```bash
  npx wrangler secret put APP_PASSWORD
  ```
  控制台方式：Worker → Settings → Variables and Secrets → Add → 类型选 Secret，名称 `APP_PASSWORD`。
- 每次打开网站（浏览器会话）都需重新输入一次；解锁状态为**会话级 Cookie**（不设过期时间，关闭浏览器即失效），刷新页面仍保持解锁。
- 口令校验在 Worker 服务端完成，通过后写入 HttpOnly Cookie；未解锁时直接请求 `/api/list`、`/api/file` 也会返回 401，前端无法绕过。
- 未设置 `APP_PASSWORD` 时网盘锁不启用（行为与早期版本一致）。

锁定的范围**仅限网盘浏览**：
- 受保护：`/api/list`（目录）、`/api/file`（网盘正文）
- 不受影响：`/api/site`（共享书架）、`/api/saved`（TXT 存档）、`/api/proxy`（网络书源抓取）、`/api/config`。因此网络资源的搜索、书架同步、TXT 存档在未解锁时照常工作。

> 全站访问口令开关（`SITE_PASSWORD_ENABLED`）当前为 `false`，代码与 Secret 均保留；如需恢复全站口令，把该开关改回 `true` 并重新部署即可。两者使用同一个 `APP_PASSWORD`，但 Cookie 相互独立。

---

## 网络资源（书源聚合）

侧栏「网络资源」标签可从网络小说站点搜索、阅读书籍，与 WebDAV 书架互不干扰。

**书源来源**
- 书源全部来自项目内的 `public/shuyuan.json`（阅读 App / Legado 格式的 JSON 数组），随代码一起部署。
- 页面不提供书源管理界面；要增删书源，直接编辑该文件并重新部署即可。
- 前端启动时会读取该文件并缓存在浏览器本地，仅用于本站抓取；点击「刷新」可重新加载。

**使用**
- 在搜索框输入书名后**点右侧「搜」按钮**（或按回车）才开始搜索，不会边输入边搜；会并行查询所有启用的书源并汇总结果。
- **点结果 = 试读**：抓取详情与目录进入阅读，但**不会加入书架**，翻章进度也不保存。
- **点结果上的「加书架」按钮**才会真正加入「我的书架」。想长期追的书再点它，避免误加。
- 阅读工具栏提供「目录 / 上一章 / 下一章」；字号、行距、主题、书签等设置与 WebDAV 阅读一致。

**书架（站点共享，WebDAV site/）**
- 网络书架统一保存在 WebDAV 网盘的 `site/netlistshelf.json`，**所有访客共用一份**，换设备/换浏览器看到的是同一份书架和进度。
- 书架里**只保存书源地址、书名、章节目录和阅读进度**，**不保存正文**；服务端接口 `GET /api/site?file=netlistshelf.json`（读）、`PUT /api/site`（写，带 ETag 乐观锁，多访客并发自动合并不丢数据）。
- `site/` 目录专门存放网站配置类文件，今后新增配置也放这里；`webbook/` 只存正文 TXT，两者互不混用。
- 浏览器本地保留一份书架缓存用于离线查看；在线时以服务端为准，变更后自动同步（防抖 0.8 秒）。

**书架存档到网盘（推荐）**
- 在「我的书架」里点某本书的「存TXT」：本站会抓取该书所有章节正文，拼成 TXT 存到 WebDAV 网盘的 `webbook/` 目录（文件名 `书名-哈希.txt`），本机只记一个存档路径与章节数，正文不进浏览器。第一本可能较慢（逐章抓取，4 章并发）。
- 之后再读这本书会**优先从网盘 TXT 读取**，书源站点挂了也能看；打开时若发现书源目录有新增章节，只抓取新章节并追加到同一个 TXT（增量更新），按钮也会变成「更新TXT」。
- 服务端接口：`GET /api/saved?path=webbook/xxx.txt`（读）、`POST /api/saved`（整本存）、`PATCH /api/saved`（追加章节）、`DELETE /api/saved?path=...`（删），只允许操作 `webbook/` 下的 `.txt`，单本上限 20MB。
- 移出书架只删本地记录，**不会删网盘 TXT**；如需删除请到网盘 `webbook/` 目录手动删。

**书源规则支持范围（常用子集）**
- CSS 选择器（默认），`selector@text / @html / @href / @src` 等属性，`.N`/`!N`/`@0` 索引，`||` 兜底，`##正则##替换`。
- JSONPath（`$.data.list[*].name`）、`@css:`/`@json:` 前缀、`{{key}}`/`{{page}}`/`{{baseUrl}}` 模板变量。
- URL 后追加 `,{"method":"POST","body":"...","headers":{...},"charset":"gbk"}` 请求选项。
- 暂不支持：JS 规则段（`<js>…</js>`）、XPath、`@put/@get` 变量。部分依赖这些高级语法的书源可能失效。

**原理与安全**
- 前端不直连小说站（避免 CORS），统一经 Worker 的 `/api/proxy` 服务端抓取并解码（UTF-8/GBK/Big5 等）。
- 代理仅允许公网 http(s) 地址，拒绝内网/回环地址，避免被用作内网探测；仅放行常见安全请求头。
- 书源抓取接口 `/api/proxy` 不受网盘密码锁影响，未解锁网盘时网络搜索照常可用。
- 书源是随代码部署的静态文件，不在服务端保存、也没有管理入口；仅用于本站抓取。

---

## 书源自动体检（新书源发布后自动跑一遍）

`scripts/check-sources.mjs` 会对书源执行完整链路冒烟测试：**搜索 → 详情 → 目录 → 正文**，并输出可用率报告。它直接复用前端 `public/js/source.js` 的 `SourceEngine`，结果与线上行为一致。

**配置**：脚本默认读取站点随代码部署的 `public/shuyuan.json`。如需测试其它来源，可编辑 `scripts/sources.config.json`：`files` 填本地书源 JSON 路径，`subscriptions` 填订阅地址（支持 JSON 与 base64）；`keyword` 是测试用的搜索词。

```bash
npm run check:sources          # 默认：只测「新增或规则变更」的书源
npm run check:sources:all      # 强制全量测试
npm run check:sources:static   # 不联网，只检查书源规则结构是否完整
```

也可直接调用脚本：

```bash
node scripts/check-sources.mjs                              # 默认测 public/shuyuan.json
node scripts/check-sources.mjs --url https://example.com/subscribe --keyword 斗破苍穹
node scripts/check-sources.mjs --file ./my-sources.json --all --limit 5
node scripts/check-sources.mjs --only-new --out ./reports
node scripts/check-sources.mjs --help
```

**增量原理**：每本书源按 `bookSourceUrl` 与搜索/详情/目录/正文规则生成指纹，存于 `reports/.last-state.json`。新书源发布后订阅里出现新指纹，下次运行就只测它；规则没变则直接跳过。

**报告**：每次运行生成 `reports/source-check-<时间戳>.json` 与 `.md`，包含每个源的搜索结果数、目录章数、正文字数、耗时与失败原因。测试用无头 Chrome/Edge（自动探测，可用 `--chrome` 指定）加载本地页面，经本地 `/api/proxy` 抓取；依赖已装好的 `playwright-core` 与 `iconv-lite`，无需改 Worker 部署。

> 判定「可用」的标准：搜索有结果、目录有章节、正文不少于 `minContentLength` 字。失败常见于目标站 403、规则过期或需要 Cookie，不一定是脚本问题。

---

## 免费额度与限制

| 项目 | 免费计划 |
| --- | --- |
| 静态资源请求 | 免费且不限量，单文件最大 25 MiB |
| Worker 脚本请求 | 每天 100,000 次 |
| CPU 时间 | 每次请求 10 ms |
| 内存 | 128 MB |
| 子请求 | 每个请求最多 50 次 |

个人阅读通常够用。需要注意：

- 超大的 TXT 一次性解码可能接近 10 ms CPU 上限；若遇到超时，建议把书转成 UTF-8 并拆分成较小的文件。
- EPUB / PDF 是流式转发，不占太多内存，但网盘本身必须允许 Cloudflare 出口 IP 下载。
- Cloudflare Workers 的 `TextDecoder` 官方只保证 UTF-8；本项目已打包 `iconv-lite` 来支持 GBK / GB18030 / Big5，因此依赖体积比纯静态站大一些。
- 网盘若限制登录频率或拒绝 Cloudflare IP，会出现 401/502，请先在浏览器里用相同账号测试 WebDAV 连通性。

---

## 故障排查

- **网页提示“请先在 Worker 中配置…”**：三个 Secret 没设齐，或设完没重新部署。
- **401 认证失败**：账号/密码错误；坚果云必须用应用密码。
- **502 读取目录/文件失败**：WebDAV 地址不可公网访问、证书不被信任、或对方拒绝 Cloudflare IP。
- **中文乱码**：极少数特殊编码可先把文件另存为 UTF-8 再上传网盘。
- **`npm run dev` 无法访问 localhost:3301**：本地代理环境变量可能干扰；检查系统代理设置，或先测公网 WebDAV。
- **部署时报代理/网络错误**：设置 `NO_PROXY`/`no_proxy` 包含 `workers.dev` 与 `cloudflare.com`，或换网络重试。

---

## 目录结构

```
novel-webdav-reader-worker/
├── wrangler.toml              # Worker 配置：静态资源目录与 /api/* 路由
├── package.json               # 依赖：wrangler、iconv-lite
├── src/index.js               # Worker 脚本：WebDAV 代理与编码识别
├── .dev.vars.example          # 本地开发配置模板
├── scripts/                   # 书源自动体检
│   ├── check-sources.mjs      # 搜索→详情→目录→正文 全链路测试（增量）
│   └── sources.config.json    # 订阅地址 / 本地书源 / 测试关键词
├── reports/                   # 体检报告与增量状态（本地生成，不入 git）
└── public/                    # 网页静态资源
    ├── index.html
    ├── css/style.css
    ├── js/app.js  reader.js  store.js
    ├── js/source.js           # 书源规则解析引擎
    ├── js/net.js              # 网络资源交互（书源/搜索/书架）
    └── vendor/                # epub.js / jszip / pdf.js
```

---

## 安全说明

- WebDAV 凭据只保存在 Cloudflare Worker Secrets 中，不会下发到浏览器。
- WebDAV 请求只发往已配置的主机；`/api/proxy`（网络书源用）仅允许公网 http(s)，拒绝内网/回环地址，避免被用作内网探测代理。
- 书源来自随代码部署的静态文件 `public/shuyuan.json`，**不在服务端保存、也没有管理界面**；浏览器仅缓存一份用于离线阅读。书源**仅用于本站抓取**你正在阅读的章节。书源指向的第三方站点内容不受本站控制，请只使用可信书源。
- 阅读进度、书签、书源都只存在读者自己的浏览器里，不上传服务器；网络书正文默认实时抓取、不留存，只有读者主动点「存TXT」时才写入 WebDAV 网盘 `webbook/`。
- 网络书**书架**（书源地址、书名、目录、进度，不含正文）是例外：统一存到 WebDAV `site/netlistshelf.json`，所有访客共用一份；正文仍不进该文件，也不进浏览器。
- 建议使用应用专用密码，并在网盘侧开启二次验证。
