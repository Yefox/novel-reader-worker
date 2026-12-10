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
   首次部署会得到一个 `https://novel-webdav-reader.<你的子域>.workers.dev` 地址。

4. 绑定自己的域名（可选）
   在 Cloudflare 控制台进入该 Worker → **Settings → Domains & Routes → Custom Domain**，添加域名即可。也可以在 `wrangler.toml` 里配置 `routes`。

5. 修改配置
   重新执行对应的 `wrangler secret put ...`，然后运行 `npm run deploy` 使其生效。前端无需改动，也没有设置入口。

## 访问口令保护（可选）

给整个站点加一道口令：访问者需输入口令才能进入，验证通过后浏览器保存 30 天。

1. 新增一个 Secret（控制台或命令行二选一）：
   ```bash
   npx wrangler secret put APP_PASSWORD
   ```
   控制台方式：Worker → Settings → Variables and Secrets → Add → 类型选 Secret，名称 `APP_PASSWORD`。
2. 重新 `npm run deploy`（或在控制台点 Deploy）。
3. 再次访问站点，会先看到「访问验证」页面；输入口令即可进入。

说明：
- 未设置 `APP_PASSWORD` 时不启用保护，站点行为与之前一致。
- 口令校验在 Worker 服务端完成，验证通过后写入 HttpOnly Cookie，前端无法绕过。
- 退出登录：访问 `https://你的域名/api/logout`。
- Cookie 仅在 HTTPS 下带 `Secure` 标志；本地 `wrangler dev` 明文 HTTP 下也能正常测试。
- 所有请求（含静态资源）都会先经过 Worker，因此静态页面同样受保护。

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
└── public/                    # 网页静态资源
    ├── index.html
    ├── css/style.css
    ├── js/app.js  reader.js  store.js
    └── vendor/                # epub.js / jszip / pdf.js
```

---

## 安全说明

- 凭据只保存在 Cloudflare Worker Secrets 中，不会下发到浏览器。
- 服务端只向已配置的 WebDAV 主机发请求，不会成为任意 URL 代理。
- 阅读进度和书签只存在读者自己的浏览器里，不上传服务器。
- 建议使用应用专用密码，并在网盘侧开启二次验证。
