# 0031 前台源站检查

- 状态：已采纳（2026-12-12）
- 涉及：规范第 4 章（`storage_checks`）、第 5 章（前台源站检查）、第 6 章（投递地址、Management API、健康检查）、
  第 12 章（媒体与存储第 17 条）；M3 第 5 项（[0026](0026-m3-order.md)），以第 4 项（[0030](0030-media-origin.md)）
  的分发源与逐文件回退规则为判断依据，Management API 的 Token 与系统状态见 [0025](0025-management-api-and-system-status.md)

## 背景

接口按分发源给出媒体地址（0030），但前台是否真的用了这些地址、用的是哪一端，CMS 看不到：前台可能缓存了切换前的
地址、把图片地址写死在模板里、经自己的域名或 CDN 代理媒体，或者引用了已经删除的文件。第 5 章的“前台源站检查”由
CMS 拉取前台页面、提取其中的媒体地址并逐个 `HEAD`，报告来源占比，标出与设置不一致或无法访问的地址。

所有者 2026-12-12 的选择（四项都是推荐项，规范主本 rev 214 已写入）：

1. **检查哪些页面**：默认每种内容语言的首页与最近发布或更新的 5 条内容，最多 10 页；也可自填最多 20 个地址，
   必须与前台基础 URL 同源。否决“自填地址不限域名”和“只查默认页面”。
2. **怎样算不一致**：逐个文件判断——与接口此刻会给出的地址比（SVG 与未同步文件用本地地址是正常回退）；其他域名的
   地址不算不一致，响应带 `X-BluePax-Origin: local` 的计为经代理的本地；指向已删除文件的标“已失效”；`HEAD` 不是
   2xx（不跟随跳转）、超时或被拒的标“无法访问”。否决“按分发源整体判断”和“其他域名也算不一致”。
3. **触发与系统状态**：只在后台手动或经 Management API 触发，由 worker 执行，同一时间只跑一次，不定时运行；系统
   状态新增“源站检查”，有问题为 `warn`，不设 `fail`；切换分发源后旧结果不再计入；保留最近 20 次。否决“每日自动”
   与“切换后自动查一次”。
4. **内网地址**：沿用前台的“允许内网地址”开关（Webhook 卡片上那个），不新增设置，在检查卡片上注明。否决“单独的
   开关”与“一律不允许”。

## 决策

### 检查的页面

- 默认页面按顺序取：每种内容语言（实例配置的顺序）已发布的首页；再取最近的 5 条已发布内容——页面按 `published_at`
  （每次发布都会更新），文章按 `published_at` 与 `modified_at` 中较晚的一个，不分语言（只取当前的内容语言），不含
  首页；去重后最多 10 页。
  一页也没有时（没有任何已发布内容）检查前台基础 URL 本身。地址按路由模板生成，与 sitemap 相同。
- 自填地址：最多 20 行，每行一个绝对的 http(s) 地址，或以 `/` 开头的路径（按前台基础 URL 补全；`//` 开头的不算）；
  去掉片段，去重；协议、主机与端口必须与前台基础 URL 相同。有不合格的行时整次请求拒绝：400 `check_urls`，
  `details` 列出 `invalid`（不是地址）与 `foreign`（不同源）的行；超过 20 行时 `details.tooMany` 为上限 20。
- 取页面：`GET`，`Accept` 以 `text/html` 为主，每页 10 秒，只读前 2 MB（截断的页面照常解析读到的部分并标出）。301、302、
  303、307、308 跟随最多 3 次，且只跟随到同源地址；跳到别处记为 `redirect_foreign`，超过 3 次为
  `too_many_redirects`；最终不是 200 记为 `http_<状态码>`，不是 HTML（`text/html`、`application/xhtml+xml`）记为
  `not_html`；网络错误用出站请求的错误码（`timeout`、`dns_failed`、`address_not_allowed` 等）。同时取 2 页。

### 提取媒体地址

- 用 jsdom 解析（已是依赖；不执行脚本，不加载任何资源），地址按页面的最终 URL（有 `<base href>` 时按它）补全为
  绝对地址；只留 http(s)，去掉片段，整次检查内去重。
- 媒体位置：`img` 的 `src` / `srcset`，`source` 的 `src` / `srcset`，`video` 的 `src` / `poster`，`audio` 的 `src`，
  `input[type=image]`、`embed` 的 `src`，`object` 的 `data`，`link` 中 `rel` 含 `icon`、`apple-touch-icon`、
  `preload`（`as=image`）的 `href` / `imagesrcset`，`meta` 的 `og:image`、`og:image:url`、`og:image:secure_url`、
  `og:video`、`og:audio`、`twitter:image`。这些位置上任何域名的地址都算媒体地址。
- 另外，任何属性值（如 `a href`、延迟加载的 `data-src`）与 JSON-LD 中的字符串，只要以本地或 R2 的地址前缀开头，
  也算媒体地址（写死的 PDF 链接、结构化数据里的图片）。
- 每次最多检查 500 个不同的地址，其余计为“跳过”。

### 归类与判断

- 本地：以 `<CMS>/uploads/` 开头（`<CMS>` 是发起检查的请求所用的来源，生产环境即 `ORIGIN`，与 `GET /site` 的
  `mediaOrigin.localBaseUrl` 相同）；R2：以 R2 设置里的公开域名加 `/` 开头（只要保存了 R2 设置就识别，分发源是
  本地时也一样）；其余为其他。前缀之后、查询串之前的部分是对象 key。
- 其他域名的地址，`HEAD` 响应带 `X-BluePax-Origin: local` 的计入“本地（经代理）”（前台或 CDN 代理了本地源）；
  它们不判断是否一致，也不对应 key。
- 本地与 R2 的地址按 key 找媒体库里的本地对象：
  - 找不到：**已失效**（文件已删除或替换，或者根本不是媒体库的文件）。
  - 找到：接口此刻会给的那一端与 `library.ts` 的 `fileUrl` 相同——分发源为 R2、这个文件在 R2 上已同步且不是 SVG
    时为 R2，否则为本地。地址所在的一端与它不同即**不一致**。
- **无法访问**：`HEAD` 失败（超时、被拒、地址不允许等）或状态不是 2xx。不跟随跳转，3xx 也算，并记下 `Location`。
  服务器对 `HEAD` 答 405 或 501 时改发一次 `GET`（`Range: bytes=0-0`，最多读 1 KB）。
- 一个地址可以同时有几个问题（例如不一致且无法访问）。
- 记录的响应头：`content-type`、`content-length`、`cache-control`、`x-robots-tag`、`x-bluepax-origin`、`location`、
  `cf-cache-status`、`age`、`server`，每个最多 200 个字符。
- `HEAD` 同时 4 个，每个 10 秒。地址是否允许解析到本机与内网，取前台的“允许内网地址”
  （`frontends.webhook_allow_private`）；链路本地、未指定与组播地址始终拒绝（`security/outbound.ts`）。
- 计数：地址总数与本地、R2、其他各多少按找到的全部地址算（含跳过的）；经代理的本地、不一致、无法访问、已失效只在
  列出的（最多 500 个）地址里算，经代理与无法访问还要求这个地址检查过。
- 判断用的依据在开始运行时取一次并存入结果：分发源、本地与 R2 的地址前缀、是否允许内网地址。

### 运行与保存

- 表 `storage_checks`（media 迁移 0004）：状态 `queued` / `running` / `done` / `failed`、来源 `admin` / `api`、
  发起人（账号，删号时置空）或 Management Token 的 ID、自填地址、本地地址前缀、阶段（取页面 / 检查地址）、进度
  （地址总数与已检查数）、结果、错误、时间。只保留最近 20 次。
- 请求（`media.storage` 权限的管理员，或 `storage:check` 范围的 Token）：在事务里取咨询锁 `media.storage_check`；
  已有一次在排队或运行且 10 分钟内有进展时 409 `check_running`（`details.id` 为那一次）；没有进展的记为失败
  `interrupted`；写入新的一行，删掉第 20 次以前的，写审计 `media.origin_check`（来源、Token ID、自填地址数）；
  提交后把任务交给新队列 `origin-check`（任务只带这一行的 ID，不重试，15 分钟过期，完成的任务保留 7 天）。与全量
  校验一样不用 pg-boss 的单例，排他由这张表负责。
- 整次运行最多 10 分钟，到时还没检查的地址计为跳过；15 分钟时 pg-boss 中止任务，记为失败 `timeout`。运行中每 5 秒
  左右更新进度。
- 一页也没取到时整次为失败 `no_pages`（报告里仍有每页的错误）；其余情况为完成，即使有问题地址。意外错误记为失败
  `error`。被新的一次取代（记为中断）的旧任务在下一步时自己停下。
- 检查不改任何数据，所以完成时不再写审计。

### 系统状态

`checks.originCheck`（v1 只增字段；`@bluepax/cms-client/manage` 的 `OriginCheckCheck`）：

- 没有完成过的检查：`ok`，原因 `never_checked`。
- 最近一次结束的检查用的分发源与现在不同：`ok`，原因 `outdated`（切换分发源后前台需要时间刷新，旧结果不计入）。
- 否则看最近一次结束的检查：失败为 `warn` `check_failed`；完成且有不一致、无法访问、已失效的地址分别为 `warn`
  `mismatch`、`unreachable`、`stale`。没有 `fail`。
- 数值：`latest`（最近一次结束的检查：ID、结束时间、状态、分发源、页数与失败页数、地址数，本地、经代理的本地、
  R2、其他各多少，不一致、无法访问、已失效、跳过各多少，错误），没有时为空；`running`（有一次在排队或运行）。
- 部分页面取不到不单独报警告（报告里列出），所有者选的只有“一页都没取到”。

### Management API

- 新范围 `storage:check`：触发与读取结果共用。签发 Management Token 时与 `system:read` 并列可选。
- `POST /api/manage/v1/storage/check`：请求体可为空，或 JSON `{ "urls": ["…"] }`（规则同自填地址）。成功 202，
  响应体为这次检查（与读取的格式相同），`Location` 指向 `/api/manage/v1/storage/checks/<id>`。错误：409
  `check_running`、400 `check_urls`、400 `invalid_body`（不是 JSON 或格式不对）。
- `GET /api/manage/v1/storage/checks/{id}`：`id` 为 UUID，或 `latest`（最近一次，不论状态）；没有时 404。
  排队与运行中的检查带进度，结束的带完整结果。
- 两个端点都 `Cache-Control: no-store`，与系统状态一样受每 Token 每分钟 120 次的限速。Token 不绑定账号，审计里
  发起人为空，`details.tokenId` 记 Token。
- `@bluepax/cms-client/manage`：`startStorageCheck(urls?)` 与 `getStorageCheck(id)`。

### 后台

- “存储设置”新增“前台源站检查”卡片（只有 `media.storage`）：说明默认检查哪些页面；可选的自填地址（多行）；“开始
  检查”（`checkStart`）；排队与运行中显示进度并每 3 秒刷新；最近一次的结果：时间、依据的分发源、页数、来源占比
  （本地、经代理的本地、R2、其他）、问题地址（不一致、无法访问、已失效，最多列 50 个）与“查看完整报告”；更早的
  检查列成表。卡片注明：前台、CMS 或 R2 在内网时要在“接入与 API”的 Webhook 卡片打开“允许内网地址”。
- 完整报告 `/media/storage/checks/[id]`：每页的结果与全部地址（来源、应在的一端、状态码、记录的响应头、出现在
  哪些页面）。
- “关于”页的系统状态显示新的检查项。

## 延后

- 定时自动检查、切换后自动检查：有需求时再做（可用外部定时任务调 Management API）。
- 部分页面取不到时的警告、自定义 `HEAD` 并发与超时：有需求时再做。
- 第 7 项：在真实的 R2 公开域名与 Cloudflare 上复核来源判断与记录的响应头（`cf-cache-status`；已复核，见 [ADR 0033](0033-m3-acceptance-on-real-r2.md)）。

## 影响

- media 迁移 0004（表 `storage_checks`；共用开发库也会执行）。
- 新队列 `origin-check`；worker 多注册一个队列，没有新的环境变量。
- Management 范围 `storage:check`；端点 `POST /storage/check`、`GET /storage/checks/{id}`；系统状态新增
  `originCheck`；`@bluepax/cms-client/manage` 新增对应的 schema 与两个方法。
- 新审计动作 `media.origin_check`；新错误码 `check_running`、`check_urls`。
- 中英文部署文档新增“前台源站检查”一节。
- 没有新依赖（jsdom 已用于 SVG 净化），没有新的 CI 任务。
