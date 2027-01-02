# BluePax CMS 架构说明

[English](architecture.md) | 简体中文

这篇文档讲 BluePax CMS 由哪些部分组成、各部分怎么配合，给想读代码、部署或对接它的人一个整体印象。
规则的细节以[设计规范](spec/README.md)为准，每个决定的来龙去脉在[架构决策记录](adr/README.md)（ADR）里；
前台怎么对接见[前台接入指南](frontend-integration.zh-CN.md)，怎么部署见[部署说明](../deploy/README.zh-CN.md)。

## 一句话

BluePax CMS 是 Headless CMS：只有管理界面和接口，不渲染任何公开页面。一个站点一个实例（独立的数据库、域名、存储与
账号，不做多租户），前台由站点自己实现，经带版本号的接口与 CMS 对接。

```mermaid
flowchart LR
  visitor([访客]) --> frontend[前台站点<br/>自行实现，服务端渲染]
  editor([编辑 / 管理员]) --> admin
  subgraph cms[cms 容器（一个镜像）]
    admin[管理界面] --- api[接口<br/>Delivery · Preview · Event<br/>Inquiry · Management]
    api --- worker[后台任务 worker<br/>pg-boss 队列]
  end
  frontend -- "Delivery Token / 表单 Key" --> api
  worker -- "Webhook（HMAC 签名）" --> frontend
  cms --- pg[(PostgreSQL)]
  cms --- uploads[(uploads 卷<br/>媒体文件)]
  worker -. 可选 .-> r2[(Cloudflare R2<br/>媒体镜像 · 异地备份)]
  ops([运维 / 内部系统]) -- Management Token --> api
```

## 仓库结构

pnpm workspace，一个仓库放下全部代码：

| 路径                    | 内容                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------- |
| `apps/cms`              | CMS 本体：SvelteKit 应用（adapter-node），含管理界面、全部接口与 worker 的入口                    |
| `packages/core`         | 模块表、模块清单（manifest）与注册表、slug 规则                                                   |
| `packages/db`           | Drizzle 的表结构（按模块分文件）、按模块分开的迁移、备份（`pg_dump`）与全文检索的查询             |
| `packages/jobs`         | pg-boss 队列的定义与任务处理的外壳，备份任务                                                      |
| `packages/storage`      | 存储抽象 `StorageDriver`，内置 `local` 与 `r2` 两个驱动                                           |
| `packages/presets`      | 企业 / 博客两种预设、实例配置文件的格式、默认路由模板与各模块的默认值                             |
| `packages/cms-blocks`   | **发布到 npmjs**：13 种标准区块与富文本的 Zod schema、类型与 JSON Schema                          |
| `packages/cms-client`   | **发布到 npmjs**：类型化 SDK（Delivery / Management 客户端、Webhook 验签、询盘、访客地址等）      |
| `examples/minimal-site` | 只依赖 `@bluepax/cms-client` 的最小 SvelteKit 前台，接入的参考实现                                |
| `examples/config`       | 实例配置文件示例（`corporate.yaml`、`blog.yaml`）                                                 |
| `deploy`                | `Dockerfile`、`docker-compose.yml`、`.env.example`、Caddy 网关容器与部署说明                      |
| `docs`                  | 设计规范（`spec`）、架构决策记录（`adr`）、各里程碑的验收记录（`acceptance`）、本文与前台接入指南 |
| `e2e`                   | Playwright 端到端测试，按里程碑分文件                                                             |
| `scripts`               | 许可证检查、第三方声明、发布脚本                                                                  |

`apps/cms/src` 里，`routes/(app)` 是管理界面的页面，`routes/api` 是三组接口（`delivery/v1`、`inquiry/v1`、`manage/v1`）与
健康检查，`lib/server` 是服务端逻辑：`modules/<模块>` 放各模块自己的读写，`delivery`、`manage`、`inquiry` 放接口的实现，
`webhooks`、`mail`、`search`、`security`、`system` 等是跨模块的能力。

只有 `cms-blocks` 与 `cms-client` 两个包对外发布，版本号与 CMS 一致；其余包是内部的，随镜像一起构建。

## 运行时

### 一个镜像，两种角色

部署出来只有两个容器：`cms`（镜像 `ghcr.io/bluepax/bluepax-cms`）与 `postgres`。不用 Redis，也没有别的中间件。
前面是负责 HTTPS 的网关，也是容器：与 `cms` 接在同一个 Docker 网络上，按容器名转发，所以 CMS 不在服务器上开放端口。只支持
容器部署（ADR [0068](adr/0068-docker-only-deployment.md)）。

`cms` 进程里有两种角色，由环境变量 `BLUEPAX_ROLES` 决定启动哪些（默认 `web,worker`）：

- **web**：管理界面与全部接口，响应请求。
- **worker**：后台任务，只从队列取活，从不接触请求。

两者代码上隔离、部署上合一：默认同一个容器同时跑两种角色；负载变大时用同一个镜像另起一个 `BLUEPAX_ROLES=worker` 的容器
（要挂同样的 `uploads` 与 `backups` 卷），不用改代码（ADR [0019](adr/0019-jobs-and-daily-backups.md)、
[0028](adr/0028-image-jobs.md)）。

两种角色之间没有直接的调用，只经 PostgreSQL 里的记录与队列交接，文件放在共用的卷里。worker 可以有多个；web 技术上也能
同时运行多个，但不建议，只建议开一个：限速记在每个进程的内存里，多个 web 会各算各的（见
[部署说明](../deploy/README.zh-CN.md)的“角色与单独的 worker”）。

### 启动顺序

进程启动时先做完这些事，才开始对外服务（`apps/cms/src/lib/server/runtime.ts`，ADR
[0002](adr/0002-migration-sets-and-startup-lock.md)、[0015](adr/0015-image-compose-and-startup.md)）：

1. 取 PostgreSQL 的 advisory lock，保证同时只有一个进程在升级。
2. 检查有没有待执行的迁移；有就先做一次数据库全量备份，再执行迁移。迁移只向前：要回退就恢复升级前的那份备份。
3. 安装或升级任务队列自己的表。
4. 释放锁，启动配置的角色。

任何一步失败，进程直接退出，不会带着半升级的数据库对外服务。实例还没初始化时，所有请求都转到初始化向导；也可以用
实例配置文件无人值守地初始化（ADR [0006](adr/0006-instance-config-and-setup.md)）。

### 数据放在哪里

| 位置                   | 内容                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------ |
| PostgreSQL（`pgdata`） | 全部内容、设置、账号、会话、日志、任务队列                                                 |
| `uploads` 卷           | 媒体原文件与衍生图。本地始终是主副本                                                       |
| `backups` 卷           | 升级前、每日与手动的数据库备份                                                             |
| 环境变量               | 密钥：`DATABASE_URL`、`APP_SECRET`（会话与签名）、`ENCRYPTION_KEY`（加密存库的第三方凭据） |
| Cloudflare R2（可选）  | 媒体的镜像与分发；另一个私有桶放加密的异地备份                                             |

### 后台任务

所有后台任务都是 pg-boss 的任务，队列就在 PostgreSQL 里（`packages/jobs/src/queues.ts`）：

| 队列              | 做什么                                                             |
| ----------------- | ------------------------------------------------------------------ |
| `publish`         | 定时发布                                                           |
| `webhook`         | 向前台投递 Webhook                                                 |
| `inquiry-webhook` | 把新询盘推送到飞书 / 钉钉 / 企业微信 / Slack 或通用 JSON 地址      |
| `mail`            | 发邮件（重置密码、询盘通知等）                                     |
| `image`           | 生成衍生图（AVIF / WebP 各尺寸、OG 图、站点图标）                  |
| `mirror`          | 把媒体对象同步到 R2（上传、改响应头、删除）                        |
| `verify`          | 本地与 R2 的全量校验                                               |
| `origin-check`    | 前台源站检查：读前台页面，核对里面的媒体地址                       |
| `content-scan`    | 扫描线上内容，供看板的内容体检与内容就绪度使用                     |
| `gsc-sync`        | 每天同步 Google Search Console 的数据，供看板的搜索面板使用        |
| `ga4-sync`        | 每天同步 Google Analytics 4 的数据，供看板的流量与 AI 引荐面板使用 |
| `geo-monitor`     | 引用监测：到期时拿问题库逐个询问各监测引擎                         |
| `ai-draft`        | AI 写作：按简报生成一篇文章草稿                                    |
| `ai-translate`    | AI 翻译：把一条内容译成一种目标语言，写成草稿                      |
| `backup`          | 每日与手动的数据库备份                                             |
| `offsite`         | 把每日备份加密后同步到异地的 R2 桶                                 |
| `cleanup`         | 每天清理过了保留期的日志                                           |

失败的任务按指数退避重试，次数与间隔按队列设定（`verify`、`origin-check`、`content-scan`、`geo-monitor`、`ai-draft` 与 `ai-translate` 不自动重试，后两个见“AI”）。worker 另外每天从 Cloudflare 官方接口读一次它的地址段（见“访客地址”）；
`insights` 开启时，还每天读一次各爬虫运营方公布的地址段（见“看板”）。

**发件箱（outbox）**：Webhook、邮件与询盘推送都不在请求里直接发出。业务改动在同一个数据库事务里写下“要发什么”的一行，
提交后由 worker 交给队列去发。这样改动成功就一定会发、改动回滚就一定不发，CMS 重启也不丢（ADR
[0022](adr/0022-webhooks.md)、[0043](adr/0043-mail.md)、[0048](adr/0048-inquiry-webhooks.md)）。

## 模块与开关

功能按模块划分，每个模块用清单（manifest）登记自己的数据表与迁移、权限点、菜单、接口、区块、任务与 Webhook 事件，
核心只依赖清单（`packages/core`）。

| 类型 | 模块                                                                                                                                                         |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 核心 | `dashboard`、`site`、`pages`、`posts`、`media`、`seo`、`api`、`users`                                                                                        |
| 可选 | `catalog`（目录）、`inquiries`（询盘）、`regions`（区域与分部）、`tracking`（追踪代码）、`insights`（SEO / GEO 看板，1.1 起）、`ai`（AI 写作与翻译，1.3 起） |

管理员在“设置 → 模块”开关可选模块。关闭只改一张开关表，不删表、不清设置：菜单隐藏、权限点不生效、接口返回 404、任务与
区块停用，数据都留着，重新打开就恢复（ADR [0035](adr/0035-module-switches-and-tracking.md)）。每个模块有自己的一组
迁移，关闭的模块也照常迁移。随新版本才提供的模块（1.1 的 `insights`、1.3 的 `ai`）在升级上来的实例上默认是关的，由管理员开启；
新初始化的实例按预设开启（ADR [0055](adr/0055-insights-base.md)、[0074](adr/0074-ai-providers.md)）。

企业与博客两种**预设**是同一套代码的两份默认值（启用哪些模块、默认路由模板、仪表盘布局），不是两个分支。

权限是“角色 = 一组权限点（`模块.动作`）”。内置管理员（全部权限）与编辑（内容操作）两个角色；账号只由管理员创建。
管理界面与接口用同一套检查，界面上看不到的操作，直接调接口也一样被拒绝。

## 内容模型

- **多语言**：每种内容一张主表加一张 `_translations` 表，一行是一种语言的版本，有自己的 slug、状态、SEO 字段与发布
  时间。语言用 BCP 47 代码，支持从右到左的文字。
- **页面**由 13 种标准区块拼成；区块的数据结构在 `@bluepax/cms-blocks` 里定义，CMS 与前台用同一份 schema。**文章**有
  分类、标签与作者。**目录**（可选）有目录类型、品类、目录项、规格字典与品牌，用来放产品、服务、案例这类条目。
- **富文本**存 Tiptap 的 JSON，只允许语义元素；接口同时给出 JSON 和已净化的 HTML。
- **地址**不写死：每种内容的地址由路由模板生成（如 `/{locale}/blog/{slug}`），前台把访客请求的路径交给 CMS 解析
  （ADR [0011](adr/0011-route-templates.md)）。“全部文章”与“全部分类”两种列表页没有对应的内容，也由模板给出地址
  （ADR [0069](adr/0069-list-pages.md)）。改 slug 时自动留下 301，删除已发布内容留下 410
  （ADR [0023](adr/0023-seo.md)）。

### 发布与版本

状态有草稿、待审核、已发布、已下线，按语言分别管理。线上数据只由“发布”这一个动作写入
（ADR [0020](adr/0020-working-copies-revisions-rollback.md)）：

- 编辑已发布的内容时，改动先存进**工作副本**，线上不变；发布时才把工作副本写到线上。
- 每次发布留一个**版本快照**，每条内容每种语言保留最近 50 个。回滚是把某个快照载入工作副本，再走正常的审核发布，
  不直接改线上。
- **定时发布**由 worker 到点执行，发布的也是工作副本；worker 停过一阵，回来后会补上（ADR
  [0021](adr/0021-scheduled-publishing.md)）。到点时所属模块是关闭的，就不发布，记为失败，由人决定（ADR
  [0090](adr/0090-issues-20-27.md)）。
- **预览**用短时签名的链接，在前台上看工作副本，不缓存、不收录。

## 接口

全部接口用 OpenAPI 3.1 描述，当前是 v1：只加字段，不删不改；破坏性的改动进 v2。接口的 schema 用 Zod 写一次，
OpenAPI 文档、SDK 的类型和契约测试都从它来，三者不会各说各话（ADR [0012](adr/0012-delivery-preview-api.md)、
[0013](adr/0013-cms-client-and-cms-blocks-packages.md)）。

破例过一次：1.4 在 v1 里删掉了 `GET /site` 的 `timezone`，连同它背后的设置（ADR
[0084](adr/0084-time-zones.md)）。

**时间**一律存成 `timestamptz`，接口一律给 UTC（ISO 8601），只在显示时换算：后台按账号自己选的时区，选“自动”就按
浏览器报告的时区；前台按访客浏览器的时区。没人盯着的任务（每日备份、内容体检）按 UTC 运行。

| 接口       | 路径                                   | 谁调用 · 凭证                                            | 内容                                           |
| ---------- | -------------------------------------- | -------------------------------------------------------- | ---------------------------------------------- |
| Delivery   | `GET /api/delivery/v1/…`               | 前台服务端 · Delivery Token（`delivery:read`）           | 已发布内容、站点设置、路径解析、SEO 数据、搜索 |
| Event      | `POST /api/delivery/v1/events`         | 前台服务端 · Delivery Token（`events:write`）            | 前台上报的事件（404、爬虫访问、301 命中）      |
| Preview    | `GET /api/delivery/v1/preview/{token}` | 前台服务端 · Delivery Token 与链接里短时签名的预览 Token | 工作副本                                       |
| Inquiry    | `POST /api/inquiry/v1/inquiries`       | 前台服务端 · 表单 Key                                    | 提交询盘（限速、蜜罐、可选 Turnstile）         |
| Webhook    | CMS → 前台                             | HMAC-SHA256 签名，带时间戳与投递 ID                      | 内容与设置的变更，前台据此刷新缓存             |
| Management | `/api/manage/v1/…`                     | 运维与内部系统 · Management Token（按范围授权）          | 系统状态、前台源站检查、只读的内容与询盘       |
| Health     | `GET /api/health`                      | 无需凭证                                                 | 总体状态、版本与 build 号                      |

几条共同的约定：

- 只允许服务端调用。Token 与表单 Key 不能进浏览器；Token 在库里只存哈希，签发时显示一次，可设过期与范围。
- 一个实例只对接一个前台：登记它的基础 URL，为它签发 Delivery Token、表单 Key、Webhook 密钥与预览密钥。
- 响应带 `ETag`，前台可以按条件请求复用缓存；错误统一是 `{ error: { code, message, details } }`。
- 每个 Token、每个访客 IP 各有限速，默认值在规范第 25 章。

### Webhook

内容发布、下线、删除、改地址，站点设置、导航、301 表、目录与区域的变更，媒体的替换与处理完成，都会产生事件。载荷里
带着**受影响的前台路径**，前台只需要刷新这些路径的缓存，不用自己推算哪里用到了什么
（ADR [0022](adr/0022-webhooks.md)）。投递失败按指数退避最多重试 8 次；投递地址默认不允许指向本机与内网（防 SSRF）。

### 站内搜索

搜索直接用 PostgreSQL 的全文检索，不另起搜索服务：各翻译表有一个生成列 `search_vector` 加 GIN 索引，按语言选检索
配置；中日韩文字按两个字一段切分，阿拉伯文另做归一化（ADR [0024](adr/0024-site-search.md)）。

## 媒体与存储

所有文件读写都经过 `packages/storage` 的 `StorageDriver`，业务代码不直接碰路径或对象存储的 SDK。

- 默认只用本地（`uploads` 卷）。接入 Cloudflare R2 后，文件在本地之外再镜像一份到 R2，并可以选择前台资源从哪一端分发。
  本地始终是主副本：关掉 R2 不丢数据（ADR [0027](adr/0027-r2-driver-and-connection.md)、
  [0029](adr/0029-r2-mirror.md)、[0030](adr/0030-media-origin.md)）。
- 上传只写原文件并入库，立即可用；衍生图由 worker 在后台生成（sharp），生成好后发 `media.processed` 事件。
- 接口返回的媒体地址是绝对 URL，随当前分发源变化；还没同步到 R2 的单个文件自动回退到本地地址。

## 备份与可观测

- **备份**：每天一次 `pg_dump` 全量备份，保留最近 7 天的每日备份和最近 4 周每周日（UTC）的那份；升级前自动备份一次。可选把
  每日备份加密（AES-256-GCM，密钥由 `ENCRYPTION_KEY` 派生）后同步到独立的私有 R2 桶，镜像里带恢复用的命令
  （ADR [0019](adr/0019-jobs-and-daily-backups.md)、[0032](adr/0032-offsite-backup.md)）。媒体文件不进备份，
  需要冗余就接 R2 镜像。
- **系统状态**：`GET /api/manage/v1/system/status` 与后台“关于”页给出同一份检查结果：数据库、worker 心跳、队列、
  备份与异地同步、磁盘、Webhook 与邮件的成败、存储同步、最近一次源站检查、模块、访客地址，`insights` 开启时另有
  数据源同步，`ai` 开启时另有 AI 供应商
  （ADR [0025](adr/0025-management-api-and-system-status.md)）。系统不主动推送告警，由外部监控来读。
- **日志**：结构化 JSON（时间、级别、消息与相关字段）；审计日志记录登录、权限、设置、发布、删除、Token 与存储切换。

## 看板

可选模块 `insights`（1.1 起）把站点在搜索与 AI 引擎里的表现放进后台：SEO 页签六个面板（搜索表现、机会词、收录状态、
流量与转化、内容体检、技术健康），GEO 页签四个面板（AI 爬虫访问、AI 引荐流量、引用监测、内容就绪度），后台首页另有
搜索摘要、转化摘要、热门文章三张卡片。一条规则贯穿全部：**页面只读本地库**。外部数据由 worker 定时取回存表，
对方的接口不可用时，面板照常显示已经取回的历史，系统状态的“数据源同步”给出警告（ADR
[0055](adr/0055-insights-base.md)）。

| 数据                    | 怎么来                                                                 | 存在哪里（`insights` 的表）                                   |
| ----------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------- |
| 内容体检、内容就绪度    | worker 每天扫描一次线上内容（UTC 3:00），也可手动扫描                  | `content_scans`、`content_issues`                             |
| 404 排行、近期发布      | 已有的 404 日志与版本记录                                              | 核心的表，不另存                                              |
| AI 爬虫访问、301 命中   | 前台经 Event API 上报（`crawler_visit`、`redirect_hit`），CMS 核验来源 | `crawler_hits_daily`、`crawler_visits`、`redirect_hits_daily` |
| 搜索表现、机会词、收录  | 每天从 Google Search Console 取回（Google 账号授权，只读）             | `gsc_*`                                                       |
| 流量与转化、AI 引荐流量 | 每天从 Google Analytics 4 取回（同一次授权，只读）                     | `ga4_*`                                                       |
| 引用监测                | 按设定的频率拿问题库去问各监测引擎（联网搜索），有月度费用上限         | `geo_prompts`、`geo_runs`、`geo_results`、`geo_spend`         |

- **爬虫的识别与核验**：爬虫列表属于核心的 `seo`（与 robots 的名单是同一份）。前台用 SDK 按列表识别 UA 并上报，CMS
  再用运营方公布的地址段或反向 DNS 核验来源 IP，伪造 UA 的请求计入“未核验”（ADR
  [0057](adr/0057-crawlers-and-redirect-hits.md)）。
- **凭证**：Google 的 OAuth 客户端密钥、账号授权得到的刷新令牌与各引擎的 API 密钥用 `ENCRYPTION_KEY` 加密存库，界面
  只显示末四位（刷新令牌完全不显示），不进配置导出。Google 的授权走 OAuth 2.0：管理员在设置页用自己的 Google 账号
  同意，回调地址在 CMS 自己的地址之下，带一次性标记与 PKCE；授权失效后同步停下并提示重新授权
  （ADR [0064](adr/0064-google-account-authorization.md)、[0058](adr/0058-google-credentials-and-search-console.md)、[0060](adr/0060-citation-monitoring.md)、[0063](adr/0063-deepseek-engine.md)）。
- **出站请求只发往固定地址**：Google（`oauth2.googleapis.com`（换取与撤销令牌）、`www.googleapis.com`、`searchconsole.googleapis.com`、
  `analyticsdata.googleapis.com`）、所接入的监测引擎（`api.openai.com`、`api.anthropic.com`、`api.perplexity.ai`、
  `generativelanguage.googleapis.com`、`api.deepseek.com`），以及爬虫运营方公布地址段的文件。服务器连不到它们时，对应的面板没有新数据，
  其余照常。
- **图表**由后台自己画（SVG），没有引入图表库；每个数值都能经悬停、键盘或图下的数据表读到。
- **关闭模块**时菜单、权限、定时任务、首页卡片与爬虫事件的记录全部停用，数据保留。
- 看板的数据不经 Delivery 或 Management API 输出（系统状态里的“数据源同步”除外）。

各数据源怎么接，见[部署说明](../deploy/README.zh-CN.md)。

## AI

可选模块 `ai`（1.3 起）让后台调用管理员接入的模型供应商来起草文章、翻译内容。一条规则贯穿全部：**AI 写入的内容不会
自己上线**。AI 写入的文章、页面与目录项的语言版本是“AI 草稿”，要由有发布权限的人点“已审核”才能发布；这道检查在各自
唯一的发布路径上（手动发布、保存并发布、定时发布到点都经过它），属于内容本身，模块关闭后仍然有效
（ADR [0076](adr/0076-ai-writing.md)、[0078](adr/0078-ai-translation.md)）。

| 部分           | 怎么做                                                                                         | 存在哪里（`ai` 的表与设置）                      |
| -------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| 供应商与费用   | 两种接口（OpenAI 兼容、Anthropic）；全部调用走同一个入口，逐次记录并按月累计估算费用，可设上限 | `ai_providers`、`ai_calls`、`ai_spend`           |
| 事实库与提示词 | 手写的事实加自动带出的站点资料；三个模板（大纲、草稿、翻译）                                   | 两行设置（`ai.facts`、`ai.prompts`），随配置导出 |
| 写作           | 选题、简报、大纲，再由 worker 生成一篇文章草稿（队列 `ai-draft`）                              | `ai_briefs`                                      |
| 翻译           | 文章、页面、目录项逐字段译成草稿（队列 `ai-translate`）；名称类只填进表单、不保存              | `ai_translations`                                |
| 核实提示       | 把草稿与译文里依据中没有的数值与标准编号标出来；按固定规则比对，不调用模型                     | 依据记在写作与翻译记录上                         |

- **模型的回答一律当作不可信的内容**：写作只转换出标题、段落、列表、表格、引用与链接，HTML、图片与代码不保留；翻译只按
  编号取回文字填回原位，结构、链接地址与媒体都来自源语言版本。结果再过一遍与人工保存相同的校验。
- **凭证**：供应商的 API 密钥用 `ENCRYPTION_KEY` 加密存库，界面只显示末四位，不进配置导出、审计与日志。看板开启时，
  已通过测试的引用监测引擎（Perplexity 除外）可以带入成为供应商（还要有 `insights.manage`），带入的是密钥的副本，
  之后两边互不影响；改过地址或接口类型的供应商不能再带入密钥（ADR [0074](adr/0074-ai-providers.md)）。
- **出站请求**只发往管理员登记的供应商地址：只接受公网 HTTPS，不跟随跳转，连接只用检查过的地址。发出去的是提示词、
  事实库、简报与待翻译的文字；调用记录不保存提示词与回答的正文。
- **两个队列都不自动重试**：失败写明原因，由人重试；进行中的写作 20 分钟没有结果、翻译 20 分钟没有进展的
  记为中断，只是排队等候的要等 4 小时。
- **写入不覆盖别人的修改**：翻译写入时目标语言版本与发起时不同的，记为失败、不写入；“已审核”确认的是审核人看到的
  那一版，之后被保存或重写过的要刷新后再确认。写入 AI 文字的事务与人工保存、发布按同一个顺序加锁
  （ADR [0081](adr/0081-v1-3-review-fixes.md)）。
- **关闭模块**时菜单、权限、页面与任务停用，数据保留；“AI 草稿”标记与“可能已过时”标记照常显示。
- AI 不改变 Delivery API。Management API 只读，多了系统状态的 `aiProviders` 一项与文章、页面、目录项语言版本的
  `source` 和 `aiReviewedAt`；没有任何接口能触发生成、翻译或发布。

怎么用，见 [AI 写作与翻译使用说明](ai.zh-CN.md)。

## 访客地址

限速、审计和询盘都要知道访客的真实 IP。规则只有一条，没有开关
（ADR [0052](adr/0052-client-address-and-cloudflare.md)）：

- 请求的来源地址（网关给出的地址；没有网关时是连接的对端地址）属于 **Cloudflare 官方地址段**时，访客是
  `CF-Connecting-IP` 里的那个地址；
- 否则访客就是来源地址本身，请求自带的 `CF-Connecting-IP` 不被采信。

所以 CMS 在不在 Cloudflare 后面都不用配置，别人也无法靠伪造请求头冒充别的访客。地址段由 worker 每天从 Cloudflare
官方接口读一次并存库，读不到就沿用上次的，从未读到过就用随版本内置的一份。前台经 `GET /network` 拿到同一份地址段，
SDK 里的 `resolveClientAddress()` 就是 CMS 自己用的那条规则。

## 安全

- **账号**：密码用 Argon2id，至少 12 位；可选 TOTP 两步验证；登录限速与锁定；会话存库，可强制下线。
- **会话与请求**：Cookie 是 `HttpOnly`、`Secure`、`SameSite=Lax`；管理端的写操作做 CSRF 校验；响应带 CSP、HSTS 等
  安全头。
- **密钥**：只放环境变量。第三方凭据（SMTP 密码、R2 密钥、Google 的 OAuth 客户端密钥与刷新令牌、监测引擎的 API 密钥等）用
  `ENCRYPTION_KEY` 加密后存库。
- **上传**：按文件内容判断类型，SVG 先净化（去掉脚本、事件与外部引用）。
- **对外请求**：Webhook、询盘推送、源站检查这些发往管理员所填地址的请求，只允许 http / https、不跟随重定向，默认拒绝
  本机与内网地址，连接只用检查过的地址。看板的数据源只连各家固定的地址（见“看板”）；AI 供应商的地址只接受公网 HTTPS（见“AI”）。
- **CMS 域名不收录**（`noindex`），只有 `/uploads/` 下的媒体文件在网站允许收录时例外；公开页面只在前台。

漏洞请按[安全政策](../SECURITY.zh-CN.md)报告。

## 技术栈

| 层       | 选型                                                   |
| -------- | ------------------------------------------------------ |
| 应用     | SvelteKit（adapter-node）+ Svelte 5 + TypeScript       |
| 管理界面 | shadcn-svelte + Tailwind CSS，Paraglide（中文 / 英文） |
| 数据     | PostgreSQL + Drizzle ORM，Zod 校验并导出 JSON Schema   |
| 队列     | pg-boss（跑在 PostgreSQL 上）                          |
| 富文本   | Tiptap                                                 |
| 图片     | sharp                                                  |
| 测试     | Vitest、OpenAPI 契约测试、Playwright                   |

## 接着读

- [设计规范](spec/README.md)：第一部分总览，第二部分后台与内容，第三部分接口与前台接入，第四部分运行与工程。
- [架构决策记录](adr/README.md)：按编号列出每个决定。ADR 写于设计规范重排之前的，里面的章节号是旧的，新旧对照见规范
  末尾的附录。
- [前台接入指南](frontend-integration.zh-CN.md)与 [`examples/minimal-site`](../examples/minimal-site/README.zh-CN.md)。
- [部署说明](../deploy/README.zh-CN.md)：网关、升级、备份与恢复、R2、邮件、询盘、看板的数据源。
- [AI 写作与翻译使用说明](ai.zh-CN.md)：接入供应商、事实库与提示词、写作、翻译与各项限制。
- [贡献指南](../CONTRIBUTING.zh-CN.md)：开发环境、分支与提交规范。
