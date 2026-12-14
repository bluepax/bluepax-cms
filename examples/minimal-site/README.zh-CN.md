# BluePax 最小示例前台

[English](README.md)

[BluePax CMS](../../README.zh-CN.md) 的最小 SvelteKit 前台。它只依赖公开 SDK
[`@bluepax/cms-client`](../../packages/cms-client/README.zh-CN.md)，从 Delivery API 渲染首页、区块页、文章、分类、
标签、作者、搜索结果、404 页与预览。样式刻意保持最少：请把它当作起点，而不是主题。它也输出 sitemap、
robots.txt、llms.txt 与 RSS，并把 404 上报给 CMS。

- **只在服务端运行。** 页面在服务端渲染（`csr = false`）；Delivery Token 在 `src/lib/server/` 中从
  `$app/env/private` 读取，绝不会进入浏览器。服务端调用不需要 CORS。
- **一个通配路由。** 所有路径都交给 `GET /routes/resolve`：301 就重定向；410 或 404 渲染错误页并返回对应状态码；
  200 按类型渲染页面、文章、分类、标签或作者。地址一律来自 CMS 的路由模板。CMS 的重定向表也在这里生效：301 可以指向
  外站（`redirectTarget` 保留访客的查询参数，目标自带查询参数时除外），已删除的内容返回 410。
- **SEO 文件**（`src/routes/`）：`/sitemap.xml`（索引，robots.txt 里写的就是它）与
  `/sitemaps/{type}-{page}.xml`，由 `getSitemapIndex` / `getSitemapSegment` 取数、SDK 的 `sitemapIndexXml` /
  `sitemapXml` 生成；`/robots.txt` 与 `/llms.txt` 直接输出 CMS 拼好的文本（`getRobots().text`、`getLlms().text`）；
  每种语言一个 RSS：`/{locale}/feed.xml`（`getFeed` + `rssXml`），该语言的每个页面都带链接。可缓存 5 分钟。
- **404 上报**：hooks.server.ts 把每个 404 页面经 Event API（`reportEvents`）报给 CMS 的 404 日志，每 10 秒最多
  一批 100 个，远低于每个 Token 每分钟 120 次的上限。上报尽力而为：CMS 收不了时丢弃并记一条警告；Token 没有
  `events:write` 时警告一次后不再上报。
- **`<head>` 来自 `seo` 对象**：title、description、canonical、robots、Open Graph、hreflang 与 JSON-LD
  （`jsonLdScript` 转义了 `<`、`>`、`&`，数据无法闭合 `<script>` 元素）。布局另外输出 `/site` 里的搜索引擎站点验证
  标签（`verification`）。
- **区块**：标准区块见 `src/lib/components/blocks/`；富文本使用接口返回的安全 HTML。`{@html}` 只用于接口的 `html`
  字段与 JSON-LD。不认识的区块类型被跳过并记录日志。区块 10（服务网络）显示 CMS 解析进区块的
  法律主体与分部。区块 7、8（品类入口、目录项列表）显示 CMS 解析进区块的品类与目录项卡片；Hero 的选型条
  （`selector`）是一个普通的 GET 表单，提交到目录类型的页面，字段为 `category` 与 `spec.<标识>`：带了品类就跳到该品类的
  列表并保留筛选条件，只带规格就列出整个类型里符合条件的目录项。富文本里的目录项卡片在接口的 HTML 里
  （`aside.catalog-item-card`，样式在 `app.css`）；文章用卡片显示它的 `relatedItems`。
- **站内搜索**：`/search?q=…&locale=…`（`search` + `snippetParts`）。每个页面的页头有一个纯 HTML 的 GET 表单，
  搜当前语言，不需要脚本。结果显示类型、标题与片段，命中词用 `<mark>` 标出，每页 10 条。表单的 `maxlength` 拦住大部分
  CMS 会拒绝的查询，CMS 的 `400 query_too_long` 显示为提示。该页 `noindex`、`Cache-Control: private, no-store`，切换
  语言时保留搜索词。
- **追踪**（`/site` 的 `tracking`，由管理员在 CMS 的“追踪”里设置；模块关闭时为 `null`）：
  `src/lib/server/tracking.ts` 把它变成 HTML，hooks.server.ts 写进 app.html——GTM 容器代码与自定义 head 代码放在
  `</head>` 之前，GTM 的 `<noscript>` 框架与自定义 body 代码紧跟 `<body>`。自定义代码原样输出，CMS 不清洗，前台也
  不清洗。每个响应生成一个新的 nonce：`script-src 'self' 'nonce-…'` 加上 CMS 里填的域名，`img-src`、`connect-src`、
  `frame-src` 也加上这些域名。nonce 会加到容器代码和自定义代码的每个 `<script>` 标签上，所以不带 nonce 的内联脚本、
  没填的域名仍然被拦——GTM 容器注入的标签，其域名要先在 CMS 里填上（内联的“自定义 HTML”代码会被拦）。CMS 里开着的
  转化事件（`events`）由 `static/tracking.js` 推入 `dataLayer`：`im_click`、`phone_click`、`email_click`、`search`。
  没有容器也没有自定义代码时，以及在预览页上，什么都不输出，策略保持 `script-src 'self'`。带追踪代码的页面不要让 CDN
  缓存 HTML：缓存的页面会重复使用同一个 nonce。
- **预览**：`/preview?token=…`（编辑器的“预览”按钮），响应带 `Cache-Control: no-store` 与
  `X-Robots-Tag: noindex, nofollow`。
- **CMS 不可用时**：响应按 ETag 缓存；CMS 连不上时，已缓存的页面照常显示，其余请求返回 503 并带 `Retry-After`。
- **Webhook**：`POST /api/bluepax-webhook`（只在设置了 `BLUEPAX_WEBHOOK_SECRET` 时存在）。每个请求先用
  `verifyWebhook()` 校验（签名、时间戳与本机相差不超过 5 分钟、24 小时内没见过这个投递 ID），再清掉它列出的页面用过的
  缓存响应（`allPaths` 时全部清空），这样 CMS 不可用时也不会从缓存里显示已下线或已删除的内容。重复投递直接返回 200、
  不再处理；`webhook.test` 只记日志。

## 在本仓库中运行

1. 启动 CMS（见 [CONTRIBUTING.md](../../CONTRIBUTING.md)），例如 `http://localhost:5173`。
2. 在 CMS 中打开 **接入与 API**（仅管理员）：
   - 把 **前台基础 URL** 设为 `http://localhost:5180`，canonical、hreflang 与预览链接都会指向这里；
   - **签发 Token**：签发带 `delivery:read` 与 `events:write` 权限的 Delivery Token（后者用于上报 404），它只显示
     一次；
   - 可选：**更换预览密钥** 并复制，`/preview` 就会先自行校验链接；
   - 可选：在 **Webhook** 中把地址设为 `http://localhost:5180/api/bluepax-webhook`，勾选 **允许内网地址**（否则 CMS
     拒绝投递到 localhost），保存，再 **生成密钥** 并复制。**发送测试事件** 可检查配置，投递记录列在下方。
3. `cp examples/minimal-site/.env.example examples/minimal-site/.env`，填入 `BLUEPAX_CMS_URL`、
   `BLUEPAX_DELIVERY_TOKEN`，以及可选的 `BLUEPAX_PREVIEW_SECRET` 与 `BLUEPAX_WEBHOOK_SECRET`。
4. 运行 `pnpm --filter @bluepax/minimal-site dev --port 5180`，打开 `http://localhost:5180`。

## 在本仓库之外使用

复制整个目录，把 `package.json` 中的 `"@bluepax/cms-client": "workspace:*"` 换成你运行的 CMS 版本号（两者同步发版），
再运行 `pnpm install`。SDK 从 npmjs 安装，是公开包，不需要令牌或 `.npmrc` 设置。

## 生产部署

```bash
pnpm build
ORIGIN=https://www.example.com BLUEPAX_CMS_URL=https://cms.example.com BLUEPAX_DELIVERY_TOKEN=… node build
```

`ORIGIN` 是本前台的公开地址（adapter-node 需要）。轮换 Token：在 CMS 中先签发新 Token，前台换用后再吊销旧的。
生产环境的 Webhook 地址是公网地址（`https://www.example.com/api/bluepax-webhook`），**允许内网地址** 保持关闭。缓存与
投递 ID 都存在进程内：前台运行多个实例时，请换成共享的 `ResponseCache` 与 `WebhookDeliveryStore`（例如 Redis）。待上报的 404 也在进程内最多等 10 秒，进程停止时还没发出的会丢失。

## 暂未包含

询盘表单、目录、区域与追踪（M4）；经 Event API 上报 AI 爬虫访问（1.1）。
