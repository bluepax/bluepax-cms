# 0025 Management API：Management Token、`system/status` 与后台的系统状态

- 状态：已采纳（2026-12-09）
- 涉及：规范（主本 **rev 206**，本项改动：第 3 章“管理界面”的“关于”页加系统状态；第 6 章接口表 Management 一行写明
  Management Token，新增“Management API”一段，“健康检查”写明逐项说明、总体取最差、未提供的检查项不列出；第 13 章
  M2 一行加 Management API（Token 与系统状态）、M4 一行加 Management API 的读内容、限速加 Management API），
  第 9 章（Token 只存哈希、可设过期与权限范围；审计 Token），第 12 章（编辑账号无法访问 Token 与 robots / 站点验证标签，
  UI 与 API 均拒绝；OpenAPI 与实际响应一致），`packages/db`（api 迁移集第 0002 个迁移）、`packages/jobs`、
  `apps/cms/src/lib/server/modules/api/tokens.ts`、`apps/cms/src/lib/server/manage/`、`apps/cms/src/lib/server/system/`、
  `apps/cms/src/routes/api/manage/v1/[...path]`、“接入与 API”与“关于”页面、`packages/cms-client`（子路径 `./manage`）

## 背景

第 6 章的接口表有 Management `/api/manage/v1/…`：内部系统调用 CMS，Bearer Token 按范围授权，内容为“读内容、读写
询盘、系统状态、源站检查”，不供公开前台；“健康检查”一段规定 `GET /api/manage/v1/system/status`（范围 `system:read`）
逐项返回 `ok` / `warn` / `fail`。第 3 章 `api` 模块管理 Management Token，第 9 章要求 Token 只存哈希、可设过期与权限
范围。第 12 章要求编辑账号在 UI 与 API 上都无法访问 Token、robots 与站点验证标签，并要求 OpenAPI 与实际响应一致。

[ADR 0012](0012-delivery-preview-api.md) 把 Management API 与 Management Token 从 M1 移到 M2，随系统状态一起做；
[ADR 0018](0018-m2-order.md) 把它排为 M2 第 7 项；之前各项留给本项的有：`system/status` 的 worker 心跳、队列积压与
失败任务、备份（[ADR 0019](0019-jobs-and-daily-backups.md)）和 Webhook 成败数（[ADR 0022](0022-webhooks.md)），
Management API 的定时接口（[ADR 0021](0021-scheduled-publishing.md)），robots 与站点验证标签的“API 拒绝”
（[ADR 0023](0023-seo.md)，第 12 章第 5 条），以及按需要做的 Management 搜索（[ADR 0024](0024-site-search.md)）。

规范没有写：M2 做哪些 Management 端点、Token 是否绑定账号、各检查项怎样判定、后台能否看到状态、SDK 是否覆盖
Management API。开工时请用户选定（2026-12-09，均取推荐方案）：

1. M2 只做 Management API 的基础（Token、鉴权、限速、错误体、OpenAPI）与 `GET /system/status`；读内容与搜索随 M4
   和询盘接口一起设计；不做定时发布接口（第 6 章 Management 对内容只有“读”，写内容要先改规范）。
2. Management Token 是独立的 Token：只由管理员签发与吊销，不绑定账号，按范围授权。
3. 管理员在后台“关于”页也能看到同一份系统状态。
4. `@bluepax/cms-client` 增加子路径 `./manage`：Management 契约与客户端，CMS 与 OpenAPI 用同一份 schema。

另外按推荐执行（同日告知用户）：各检查项的判定阈值（见下文）；每个 Management Token 每分钟 120 次；不开放跨域。

## 决策

### Management Token

- 与 Delivery Token 同一张表 `api_tokens`，`kind = 'management'`（api 迁移集第 0002 个迁移只改 `kind` 的 check
  约束）。Token 为 `bpxm_` + 32 字节随机数（base64url），只存 SHA-256，只在签发的那次响应里显示，列表显示前 11 个
  字符；过期选项同 Delivery（30 / 90 / 365 天或永不过期）；同一种 Token 最多 10 个有效（两种分别计数）。
- 范围：M2 只有 `system:read`（`MANAGEMENT_SCOPES`，`packages/db`）。读内容（`content:read`）、询盘、源站检查的范围
  随各自功能加入；新范围不自动加到已签发的 Token 上。（源站检查的 `storage:check` 已在 M3 第 5 项加入，见
  [0031](0031-origin-check.md)。）
- 不绑定账号：签发人只记在 `created_by` 与审计里，Token 的能力只看范围，签发人被停用或删除不影响它（与 Delivery
  Token 相同）。签发与吊销写审计 `api.token_issue` / `api.token_revoke`，`details.kind` 区分两种 Token。
- 两种 Token 互不通用：Management API 按 `kind = 'management'` 查哈希，Delivery Token 拿来调用得到 401
  `invalid_token`，反之亦然。
- `tokens.ts` 改为按种类的一组函数（`listTokens` / `issueToken` / `revokeToken` / `authenticateToken`），原来的
  Delivery 函数保留为它们的简写。

### 请求处理（`/api/manage/v1`）

- 与 Delivery 相同的骨架，各自一张操作表（`manage/operations.ts`，驱动路由与 OpenAPI）：`Authorization: Bearer`，
  缺失 401 `unauthorized`，未知、吊销、过期或种类不对 401 `invalid_token`，缺范围 403 `insufficient_scope`；未知端点
  404 `not_found`，方法不对 405 `method_not_allowed`（带 `Allow`）；错误体 `{ error: { code, message, details } }`。
  共用的响应函数移到 `api-http.ts`。
- **不开放跨域**：只供服务端调用。带 `Origin` 且不是 CMS 自身来源的请求一律 403 `origin_not_allowed`，响应不带任何
  CORS 头（浏览器也就拿不到结果）；同源请求（后台调试台）照常处理。
- **限速**：每个 Management Token 每分钟 120 次（第 13 章），超出 429 `rate_limited` 带 `Retry-After`；每个客户端地址
  每分钟最多 60 次无效 Token（与 Delivery 各自计数）。进程内滑动窗口，理由同 ADR 0012。
- **数据库不可用**时（鉴权本身就要查库）返回 503 `unavailable`，与 `/api/health` 的 503 对应。
- `GET /api/manage/v1/openapi.json`：不需要 Token，OpenAPI 3.1，标题“BluePax CMS”（第 1 章），说明写明这是
  Management API v1；组件 schema 来自 `@bluepax/cms-client/manage`。与 Delivery 的文档分开，前台开发者看不到运维接口。
- 系统状态的响应 `Cache-Control: no-store`，不带 `ETag`：每次都是新的检查结果（`checkedAt` 也不同），条件请求没有
  意义。第 6 章“响应带 `ETag`”对内容类响应成立；OpenAPI 文档照常带 `ETag`。

### `GET /system/status`

- 每次请求现查，不缓存；查询都走索引或很小的表（`pgboss.instance`、按队列名分区的 `pgboss.job`、`backup_runs`、
  当天的 `webhook_deliveries`），开销与一次内容接口相当。
- 响应：`{ status, checkedAt, version, build, commit, checks }`。`status` 是各项中最差的一项；`version` / `build` /
  `commit` 与 `/api/health` 相同。`checks` 是按名称的对象，每项为 `{ status, reasons, …数值 }`：`reasons` 是说明码
  （英文小写，下文列出），没有问题时为空数组；后台按说明码显示中英文说明。规范里依赖尚未提供功能的检查项不出现，
  以后作为新字段加入（v1 只增字段）：异地同步、存储同步与最近一次源站检查（M3）、邮件（M4）、数据源同步（1.1）、
  AI 用量（1.2）。HTTP 状态码总是 200（状态在响应体里），只有数据库不可用时为 503。
- 各检查项与判定：

| 检查项     | 数据                                                                                       | `warn`                                                                                                                       | `fail`                                   |
| ---------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `database` | `select 1` 的耗时 `latencyMs`                                                              | —                                                                                                                            | 连不上时整个接口 503                     |
| `worker`   | pg-boss 实例登记中未停止的 worker 进程（名称、主机、pid、领取的队列、启动与最近心跳时间）  | 最近心跳在 2–10 分钟前（`heartbeat_late`）                                                                                   | 没有 worker（`no_worker`）或超过 10 分钟 |
| `queues`   | 每个队列已到时间但还在等待的任务数与最早到期时间、最近 24 小时失败的任务数；失败的定时发布 | 有任务到期后等了 5 分钟以上（`jobs_waiting`）；最近 24 小时有失败任务（`failed_jobs`）或失败的定时发布（`failed_schedules`） | 有任务到期后等了 30 分钟以上             |
| `backups`  | 最近一次成功与失败的每日备份（时间、文件、大小）                                           | 最近成功在 26–50 小时前（`backup_late`）；最近一次每日备份失败（`last_failed`）；没有配置备份目录（`not_configured`）        | 超过 50 小时                             |
| `disk`     | 上传目录与备份目录所在磁盘的剩余与总量（同一磁盘只列一次）                                 | 剩余低于 10% 或 2 GB（`low_space`）；读不到磁盘信息（`unavailable`）                                                         | 剩余低于 5% 或 1 GB                      |
| `webhooks` | 是否配置（地址与密钥都有）；最近 24 小时已送达、失败、等待中的投递数                       | 最近 24 小时有失败的投递（`failed_deliveries`）                                                                              | —                                        |
| `modules`  | 已启用的模块                                                                               | —                                                                                                                            | —                                        |

- 补充规则：
  - worker 心跳：pg-boss 默认每 30 秒一次；“未停止”指登记中没有停止时间。被 SIGTERM 正常停止的进程不算。
  - 队列：只看本系统的四个队列（`backup`、`publish`、`webhook`、`cleanup`）。“等待”是状态为 `created` / `retry` 且
    `start_after` 已过；“失败”是状态为 `failed` 且完成时间在 24 小时内。查询放在 `@bluepax/jobs`（`Jobs.queueHealth`），
    应用代码不直接写 pg-boss 的表名。每个队列带 `served`：是否有运行中的 worker 处理它。有 worker 在运行时，没有 worker
    处理的队列的积压不计入 `jobs_waiting`——例如没有备份目录的进程不处理 `backup`，原因已由“备份”一项的
    `not_configured` 报告，不该再让队列一项一直是 `fail`；一个 worker 都没有时所有队列照常计算。
  - 备份：只看每日备份（手动与升级前备份不代表计划在运行）。从没有成功过时，以实例创建时间（最早账号的创建时间）
    为起点计算，所以新实例在第一天里不报警（说明码 `never_succeeded`，状态按时长判定）。
  - Webhook 没有配置时为 `ok`，`configured: false`。投递积压由 `queues` 的 `webhook` 队列与 worker 检查反映。
  - 拆分部署（web 与 worker 分开运行）时，状态由收到请求的 web 进程计算：磁盘一项看的是它挂载的上传与备份目录。

### 后台

- “接入与 API”新增 Management Token 卡片（列表、签发、吊销，与 Delivery Token 卡片同一组件），说明它给运维与内部
  系统使用、每分钟 120 次；仍只有 `api.manage`（管理员）能打开与提交。“接口文档”卡片加 Management API 的 OpenAPI
  链接，调试台可切换 Delivery / Management。
- “关于”页：有 `api.manage` 的账号多一张“系统状态”卡片（总体状态、各项状态、说明与数值，带刷新时间），数据与
  `system/status` 同一个函数；编辑看不到这张卡片，也不会触发这些查询。不另设权限点：系统状态属于 `api` 模块
  （第 3 章），看它的人就是管 Token 的人。

### 第 12 章第 5 条在 API 上的含义

编辑账号“无法访问 Token、robots 与站点验证标签（API 拒绝）”这样落实：编辑拿不到任何 Token（“接入与 API”的页面与
全部表单动作 403）；Delivery API 只读，robots 与站点验证标签只能读出线上值；Management API 没有修改站点设置、robots
或站点验证标签的端点（访问得到 404 / 405），Management Token 也只有 `system:read`。验收记录第 5d 行按这三点实测。

### `@bluepax/cms-client/manage`

- 子路径 `@bluepax/cms-client/manage`：Management 契约（Zod schema 与类型，`systemStatusSchema` 等，登记在它自己的
  `managementRegistry` 里供 OpenAPI 使用，不进 Zod 的全局登记表，所以 Delivery 的文档不会带上它们）、`MANAGEMENT_API_PREFIX`、`MANAGEMENT_ENDPOINTS`（CMS 的测试拿它与操作表对照，
  与 `DELIVERY_ENDPOINTS` 相同）与 `createManagementClient({ baseUrl, token, fetch?, timeout? })`：
  `getSystemStatus()`、`getOpenApi()`。错误同样是 `CmsError`；不缓存（状态每次都要新的）；与 Delivery 客户端一样拒绝在
  浏览器里运行。
- 根入口不导出它：前台只用 Delivery，不必加载 Management 的 schema。

## 延后

- Management API 的读内容（页面、文章的各状态、工作副本与定时计划）与 Management 搜索：M4，与询盘接口一起设计
  （规范第 13 章 M4 一行已写）。
- Management API 的定时发布与其他写内容的接口：规范第 6 章没有，不在计划内；有需要时先改规范，届时要决定发布人与
  权限检查（定时发布的执行要一个账号，见 ADR 0021）。
- `POST /storage/check` 与源站检查、存储同步、异地同步的检查项：M3（存储同步已完成，见 [0029](0029-r2-mirror.md)；
  源站检查与 `POST /storage/check` 已完成，见 [0031](0031-origin-check.md)；异地同步 `offsite` 与“备份”一项的
  `disabled` 已完成，见 [0032](0032-offsite-backup.md)）。
  邮件：M4。数据源同步：1.1。AI 用量：1.2。
- 告警推送：第 13 章“v1 不做”。
- 第 4 项留下的“模块开关的 `site.updated`”：模块开关有后台入口时（可选模块随 M4 起；已做，见
  [ADR 0035](0035-module-switches-and-tracking.md)），与本项无关；“按事件订阅、
  多个地址”：规范只有一个前台、一个地址，不做（ADR 0022）。
- 限速值进入实例配置：与 Delivery 一起（ADR 0012）。

## 影响

- api 迁移集第 0002 个迁移（`api_tokens_kind_check` 加 `management`）。
- 新路由 `/api/manage/v1/*`（会话钩子早已跳过 `/api/manage/`，响应不带 Set-Cookie）。
- `@bluepax/cms-client` 多一个公开子路径，随下一次发版发布。
- 之前各 ADR 中延后到本项的事项由本条完成或改为上文的去处。
