# 0022 Webhook

- 状态：已采纳（2026-12-03；2026-12-09 修改去重存储接口，见“`@bluepax/cms-client`”一节）
- 涉及：规范（主本 **rev 191**，本项改动：第 6 章事件表加 `webhook.test` 一行、新增“投递地址”一段）第 4 章（api 模块表
  `webhook_deliveries`）、第 6 章（Webhook 一行、一个实例只对接一个前台、路由模板生成受影响路径、Webhook 事件表与请求头、
  接收端校验、投递地址、前台接入清单第 1、5 步）、第 9 章（pg-boss 后台任务、审计日志、`ENCRYPTION_KEY`）、第 12 章
  （“发布、下线、改 slug、删除、替换媒体均触发对应 Webhook……”）、第 13 章（M2“Webhook”、默认值“Webhook”），
  `packages/db`（api 迁移集第 0001 个迁移）、`packages/jobs`（队列 `webhook`、`cleanup`）、
  `apps/cms/src/lib/server/webhooks/`、`modules/api/webhooks.ts`、pages / posts / media / site / api 模块的挂点、
  “接入与 API”页、`packages/cms-client`（`verifyWebhook()` 与载荷契约）、`examples/minimal-site`

## 背景

规范第 6 章定下了 Webhook 的方向（CMS → 前台）、事件表（`对象.事件`）、载荷内容（事件名、时间、内容类型与 ID、
locale、受影响的路径）、四个请求头与签名对象（`{timestamp}.{原始请求体}` 的 HMAC-SHA256，每次重试用新时间戳重新签名）、
重试（指数退避最多 8 次，记入 `webhook_deliveries`）和接收端的三步校验；第 13 章给出默认值（超时 10 秒、投递记录保留
30 天、接收端时间戳容差 5 分钟、投递 ID 去重 24 小时）。[ADR 0018](0018-m2-order.md) 把它排在 M2 第 4 项，用第 1 项的
pg-boss（[ADR 0019](0019-jobs-and-daily-backups.md)），`content.*` 挂在第 2、3 项定下的唯一发布路径上
（[ADR 0020](0020-working-copies-revisions-rollback.md)、[ADR 0021](0021-scheduled-publishing.md)）。
[ADR 0013](0013-cms-client-and-cms-blocks-packages.md) 把 `verifyWebhook()` 延后到这里，要求签名编码与去重在两侧一起定、
一起测。

规范没有规定：地址与密钥怎样存、事件在事务的哪一刻写出（“发布成功才通知、通知不丢”）、受影响路径具体包括哪些、
哪些失败不重试、手动重发是否换投递 ID、测试事件、投递目标的安全限制（防 SSRF）、签名的编码、投递记录怎样清理，以及
后台与接收端的细节。其中测试事件与投递目标限制改变了规范可见的行为，已先写进主本（rev 191），用户 2026-12-03 选定：
测试事件写进设计稿；“允许内网地址”做成“接入与 API”页上由管理员打开的开关（不是环境变量）。

## 决策

### 配置（“接入与 API”页）

- 表 `frontends`（一行）新增 `webhook_url`、`webhook_secret`（用 `ENCRYPTION_KEY` 加密，与预览密钥相同）、
  `webhook_secret_changed_at`、`webhook_allow_private`（默认 false）。地址与密钥是接入数据，**不进实例配置的导出**
  （与 Token、预览密钥相同，ADR 0012）。
- 地址：`http` / `https`，不带用户名密码，最长 2000 字符；**地址与密钥都有才算已配置**。清空地址即停用 Webhook。
- 密钥以 `bpxw_` 开头（32 字节随机数，base64url），生成或更换时只在那一次响应里显示；更换后旧密钥立即失效，此后的
  投递（包括正在重试的）都用新密钥签名，前台换好密钥后可手动重发失败的投递。
- 只有管理员（`api.manage`）能看到和操作；编辑访问页面、表单动作和投递详情页一律 403（`access.test.ts`）。
- 审计：`api.webhook_update`（地址与“允许内网地址”的前后值）、`api.webhook_secret_rotate`、`api.webhook_resend`、
  `api.webhook_test`。日志与审计从不记录密钥和签名。

### 事件与载荷

本项发送的事件：

| 事件                   | 何时（事务内，与改动和审计记录同一事务）                                                                                                                                                                                                 |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `content.published`    | 页面、文章某语言发布（手动与定时同一路径 `publishLocked`）；分类、标签、作者某语言新建或保存了改动（它们没有状态，保存即上线）；作者打开“公开作者页”；换首页（新旧首页的地址都变了）                                                     |
| `content.unpublished`  | 页面、文章某语言下线；作者关闭“公开作者页”                                                                                                                                                                                               |
| `content.deleted`      | 删除页面、文章、分类、标签、作者，或删除它们的某个语言版本（页面、文章只在被删的部分有已发布语言时：没上线过的草稿不影响前台）                                                                                                           |
| `content.slug_changed` | 某语言的线上地址因 slug 改变而移动：页面、文章在**发布**时（ADR 0020），分类、标签、公开作者在保存时；与同一操作的 `content.published` 一起发                                                                                            |
| `site.updated`         | 站点设置（实例配置的 `site`、`languages`、`frontend` 分组，含路由模板与保留 slug）、站点资料（联系方式、社媒、页脚、品牌外观、发布者）、导航、主体与地点、前台基础 URL 变更；主作者（Person 发布者）的资料变更；被导航链接的内容地址变化 |
| `media.replaced`       | 替换媒体文件                                                                                                                                                                                                                             |
| `webhook.test`         | 管理员在“接入与 API”点“发送测试事件”                                                                                                                                                                                                     |

只登记、不发送：`media.origin_changed`（M3 分发源切换，已开始发送，见 [ADR 0030](0030-media-origin.md)）、`redirects.updated`（第 5 项 seo，已开始发送，见 [ADR 0023](0023-seo.md)）；`inquiry.created`（M4）
发往询盘通知地址、不发前台，不在本项的契约里。模块开关在 M2 还没有后台入口（只在初始化时写入），开关变更的
`site.updated` 随入口一起做。

载荷（`@bluepax/cms-client/contract` 的 `webhookPayloadSchema`，OpenAPI 的 `webhooks` 部分由它生成）：

```json
{
  "event": "content.slug_changed",
  "occurredAt": "2026-12-03T10:00:00.000Z",
  "contentType": "post",
  "contentId": "…uuid…",
  "locale": "zh-CN",
  "paths": ["/zh-cn/blog/new-slug", "/zh-cn/blog/old-slug", "/en/blog/hello", "/zh-cn"],
  "allPaths": false,
  "pathChange": { "from": "/zh-cn/blog/old-slug", "to": "/zh-cn/blog/new-slug" }
}
```

- `contentType`：`page`、`post`、`postCategory`、`tag`、`author`（与 `/routes/resolve` 的 `type` 相同）或 `media`；
  站点级事件与测试事件为 `null`，`contentId` 同。`locale`：只涉及一个语言时是它，整条内容（删除整条、作者的共享字段等）
  为 `null`。`pathChange` 只在 `content.slug_changed` 中有值，其余为 `null`。所有事件字段相同，便于类型化处理。
- `allPaths: true` 表示“全部页面都受影响，请全部刷新”（`site.updated`、引用位置包含站点设置的 `media.replaced`、
  路径超过 500 条时），此时 `paths` 为空。
- 同一操作可能产生多个事件（例如发布时改了 slug：`content.published` + `content.slug_changed`；改了导航链接的内容的地址：
  `content.*` + `site.updated`），各自独立投递，**不保证到达顺序**。同一事务里的多次 `site.updated` 只记一次。

### 受影响路径（路由模板生成）

路径都是路由模板生成的前台路径（`/zh-cn/blog/hello`），取**改动前与改动后的并集**（同一事务内改动前后各算一次），
排序、去重：

1. 内容自身在**所有语言**的线上地址（发布或下线一种语言会改变其他语言页面的 hreflang）；
2. 文章：它的分类、标签、公开作者在各语言的地址，以及含“精选文章”或“最新文章”区块的已发布页面；
3. 分类、标签、作者：引用它的已发布文章的地址，以及含上述文章列表区块的已发布页面；
4. 页面：只有自身（菜单另由 `site.updated` 覆盖）；
5. `media.replaced`：按 `media_usages` 找到每个引用者，按上面 1–4 计算（含工作副本里的引用）；引用者是站点设置
   （标志、图标、发布者图片）时 `allPaths: true`。

所以改 slug 时新旧路径都在，删除与下线时用改动前的地址。已经不能再细分的“牵连”页面（例如作者改名后所有文章卡片）
按上面的规则尽量列全；前台若有更复杂的聚合页面，可在收到 `content.*` 时自行扩大刷新范围。

### 可靠性：事务内写 outbox，worker 转交队列

- 事件在**改动所在的事务里**写成 `webhook_deliveries` 的一行（`status = pending`），与改动、审计记录一起提交或一起
  回滚：发布失败不会有通知，发布成功的通知不会因为进程在提交后退出而丢失。模块代码只写这一行，不接触队列。
- worker 每 2 秒（与 pg-boss 自己的轮询同频）把待投递、尚未入队的行转成队列 `webhook` 的任务：**任务 ID 就是投递 ID**，
  pg-boss 对重复 ID 不再插入，所以多个 worker 或转交到一半重启都不会重复投递；转交后在行上记 `queued_at`。
- 还没配置地址（或密钥）时不写任何行。

### 投递

- 请求：`POST`，`Content-Type: application/json`，`User-Agent: BluePax-CMS-Webhook/<版本>`；头
  `X-BluePax-Event`、`X-BluePax-Delivery-Id`、`X-BluePax-Timestamp`（Unix 秒）、`X-BluePax-Signature`。
- **签名编码**：`X-BluePax-Signature: sha256=<64 位小写 hex>`，即以密钥的 UTF-8 字节为 key，对
  `{timestamp}.{原始请求体}` 计算 HMAC-SHA256。前缀留给以后换算法。每次尝试用当时的时间戳重新签名。
- 每次请求总超时 10 秒（连接 + 发送 + 等待响应）；**不跟随重定向**；响应体最多读取并保存前 1024 字节（之后断开）。
- 每次尝试都记在该行的 `attempts`（序号、时间、耗时、状态码、错误码、响应体开头），并更新尝试次数、最近状态码与错误。
  错误码：`not_configured`、`invalid_url`、`address_not_allowed`、`dns_failed`、`connection_failed`、`tls_failed`、
  `timeout`、`redirect`、`gone`（410）、`http_status`（其他非 2xx），以及清理任务写的 `abandoned`。
  2xx 算送达（`delivered`）。
- **重试**：队列 `webhook` 的 `retryLimit` 8、`retryDelay` 60 秒、指数退避、单次延迟上限 1 小时（pg-boss 带抖动，
  第 n 次重试大约等 `60 × 2^n / 2…60 × 2^n` 秒），首次加 8 次重试大约跨 2–4 小时，足够前台重启或短暂故障后收到。
  网络错误、超时和非 2xx 都重试，**只有以下情况立即判为失败、不再重试**：
  - **410 Gone**：接收端明确表示这个地址不再接收；
  - 投递时地址不合法或不被允许（`invalid_url`、`address_not_allowed`，见下）；
  - 投递时 Webhook 已停用（`not_configured`）。

  其他 4xx（例如密钥不一致导致的 401）也重试：管理员在重试窗口内修好前台的密钥，后续重试就会成功。第 8 次重试仍失败
  时判为失败（`failed`）。

- 每次尝试都用**当时**的地址与密钥（一个实例只有一个前台，地址改了就投到新地址）。
- 单个任务最长 60 秒（`expireInSeconds`）；转交后 24 小时仍未完成的投递（例如任务丢失）由清理任务判为失败
  （`abandoned`），从不一直挂着。

### 手动重发与测试事件

- 失败或已送达的投递都可以“重发”：**生成一条新投递（新的投递 ID）**，载荷相同（`occurredAt` 仍是事件发生的时间），
  `resend_of` 指向原投递。规范要求投递 ID“每次投递唯一，重试时不变”，接收端 24 小时内按 ID 去重：沿用旧 ID 的重发会被
  已经处理过它的接收端直接丢弃，所以手动重发是一次新的投递。进行中的投递不能重发。
- “发送测试事件”写一条 `webhook.test` 投递（`paths` 为空），按正常流程签名、投递、重试，用来检查地址、密钥与接收端。
- 两者都需要已配置；审计 `api.webhook_resend`（`{ deliveryId, resendOf }`）、`api.webhook_test`。

### 投递目标的限制（防 SSRF，规范第 6 章“投递地址”）

- 只允许 `http` / `https`；不跟随重定向（3xx 记为失败并重试，不会被引到别处）。
- 每次投递前解析域名，**检查解析出的每个地址，连接时只用检查过的地址**（自定义 `lookup`，防 DNS 重绑定）：
  - **始终拒绝**：未指定（`0.0.0.0/8`、`::`）、链路本地（`169.254.0.0/16`，含云主机元数据地址 `169.254.169.254`；
    `fe80::/10`）、组播与保留地址（`224.0.0.0/3`、`ff00::/8`）、广播；
  - **默认拒绝，“允许内网地址”打开后放行**：本机（`127.0.0.0/8`、`::1`）、内网（`10.0.0.0/8`、`172.16.0.0/12`、
    `192.168.0.0/16`、运营商级 NAT `100.64.0.0/10`、`fc00::/7`）；IPv4 映射的 IPv6 地址按其 IPv4 判断。
- 保存地址时只检查格式（域名可能只在服务器上能解析）；被拒绝的目标在投递时记为 `address_not_allowed`，不重试，
  管理员打开开关或改地址后手动重发。开发环境（`vite dev` 与示例前台在 localhost）需要打开这个开关。
- 开关只对管理员可见，变更写审计日志；规范已写明它的用途（前台与 CMS 在同一内网时）。

### 投递记录与清理

`webhook_deliveries`（api 迁移集）：`id`（= 投递 ID = 任务 ID）、`event`、`payload`、`status`（`pending` / `delivered` /
`failed`）、`attempts`（JSONB 数组，最多 9 项）、`attempt_count`、`response_status`、`error`、`queued_at`、
`last_attempt_at`、`delivered_at`、`failed_at`、`resend_of`、`created_by`（重发与测试的管理员）、`created_at`。
不另建“尝试”表：一次投递最多 9 次尝试，存在行内即可，规范第 4 章也只列了这一张表。

新队列 `cleanup` 每天 04:30（UTC）运行一次（pg-boss cron，worker 角色），删除 30 天前创建、已结束的投递记录，并把
上面说的超时投递判为失败。第 5 项的 404 日志与审计日志保留期清理也放进这个任务（已实现，见 [ADR 0023](0023-seo.md)）。

### 后台界面（“接入与 API”）

“Webhook”卡片：状态（已配置 / 未配置）、地址与“允许内网地址”（保存）、生成 / 更换密钥（只显示一次，可复制）、
发送测试事件；下方“投递记录”列出最近 50 条（可只看失败），列：事件、状态（等待 / 重试中 / 已送达 / 失败）、尝试次数、
最近响应码、时间；每行可打开详情页 `/integration/webhooks/{id}`（载荷、各次尝试、错误与响应体开头）并重发。
中英文文案齐全。原“Webhook 与表单 Key”占位卡片只剩表单 Key。

**补记（2027-01-01）**：“投递记录”改为默认只看失败（用户决定：送达的不用处理，也不加分页），“全部”的地址是
`/integration?deliveries=all`，`?deliveries=failed` 仍然有效。在页面上发送测试事件或重发之后自动切到“全部”，否则新投递的
结果不在列表里；没有失败时显示“没有失败的投递。”；从没有失败的投递的详情页返回时也回到“全部”。

### `@bluepax/cms-client`

- `verifyWebhook(request, { secret, store?, toleranceSeconds = 300, now? })`：`request` 是 Fetch `Request`，或
  `{ headers, body }`（原始请求体字符串）。依次检查：四个头齐全；签名（Web Crypto `crypto.subtle.verify`，常量时间）；
  时间戳与本机相差不超过 5 分钟；载荷是 JSON 且 `event` 与头一致；最后在 `store` 里**认领**投递 ID（24 小时）。
  返回 `{ ok: true, duplicate: false, payload, deliveryId, release() }`、`{ ok: true, duplicate: true, deliveryId }` 或
  `{ ok: false, reason, status }`（`missing_headers` / `invalid_signature` / `expired` / `invalid_payload`，建议的状态码
  400 / 401 / 400 / 400）。重复投递按规范直接返回 2xx；处理失败时调用 `release()` 再返回 5xx，CMS 重试时就会重新处理。
- 去重存储接口 `WebhookDeliveryStore { claim(id, ttlSeconds): boolean | Promise<boolean>; release(id) }`（`claim`
  须是原子的，例如 Redis `SET key 1 NX EX <ttlSeconds>`）；`verifyWebhook` 传 24 小时（`WEBHOOK_DEDUPE_SECONDS`），
  到期由存储按**自己的时钟**计算，`now` 只用于时间戳检查。默认用进程内的 `memoryDeliveryStore()`（最多 10 000 个 ID，
  过期即清，时钟可用 `now` 注入），多实例前台应换成共享存储。只有签名与时间戳都通过才认领，伪造请求不能占用 ID。
  - 原接口是 `claim(id, expiresAt)`，到期时间由 `verifyWebhook` 用 `now` 算出，而 `memoryDeliveryStore()` 用真实时钟
    判断是否过期：传了 `now` 的调用方（例如测试）只要 `now` 与真实时间相差超过 24 小时，重复投递就认不出来
    （2026-12-05 起 CI 的两个测试因此失败）。2026-12-09 用户选定改为按时长认领（`fix/webhook-test-clock`）；包当时
    还没发布过 `verifyWebhook`，无兼容负担。规范只写“24 小时内去重”，不受影响。
- 载荷与事件的类型在 `contract.ts` 定义（Zod），入口只导出类型，运行时仍不依赖 Zod；`verifyWebhook` 自己做轻量校验。
- 交叉测试：用 CMS 的签名函数签出的真实请求交给 `verifyWebhook` 校验（与 `verifyPreviewToken` 相同的做法），覆盖篡改、
  过期、重复、换密钥。
- `memoryCache()` 增加 `delete(key)` 与 `keys()`，`ResponseCache` 增加可选的 `delete`，供前台按路径清理。

### 示例前台

- `POST /api/bluepax-webhook`：`BLUEPAX_WEBHOOK_SECRET` 未设时返回 404；用 `verifyWebhook()` 校验，失败按建议状态码
  返回，重复投递返回 200 `{ duplicate: true }`；通过后按 `paths` 清理 `memoryCache` 中渲染这些路径时用过的响应
  （每个路径渲染时记下它请求过的 Delivery URL），`allPaths` 时清空；`webhook.test` 只记日志。cms-client 的缓存本来就用
  ETag 重新验证，清理的意义在于 CMS 不可达时（`staleIfError`）不会再拿已下线、已删除内容的旧响应渲染。
- `.env.example` 增加 `BLUEPAX_WEBHOOK_SECRET`；中英文 README 写明接收端地址、密钥与“允许内网地址”（本地开发时）。
- CSRF：SvelteKit 只拦跨站表单提交，这个端点收 `application/json`，不受影响。

## 延后

- `media.origin_changed`：M3（R2 分发源切换，已实现，见 [ADR 0030](0030-media-origin.md)）；`redirects.updated`：第 5 项 seo（已实现，见 [ADR 0023](0023-seo.md)）；`inquiry.created` 与询盘通知模板：M4。
- `system/status` 中的 Webhook 成败数：第 7 项（读 `webhook_deliveries`；已实现，见
  [ADR 0025](0025-management-api-and-system-status.md)）。
- 模块开关的 `site.updated`：开关有后台入口时（已做，M4 第 1 项，见 [ADR 0035](0035-module-switches-and-tracking.md)）。
- 更换密钥的过渡期（新旧密钥同时签名）、按事件订阅、多个地址：规范只有一个前台、一个地址，不做。

## 影响

- 新列（`frontends`）与新表（`webhook_deliveries`）在 api 迁移集第 0001 个迁移；新队列 `webhook`、`cleanup`。
- worker 角色多领两个队列，并每 2 秒转交一次待投递的行。
- ADR 0007、0008、0009、0010、0012、0013、0014、0020、0021 中延后到本项的 Webhook 事项由本条完成。
- 以后新的可路由内容（M4 目录项等）在发布、下线、删除路径上用同一个 `trackContent()` 挂钩，并在受影响路径规则里补上
  自己的列表页。
