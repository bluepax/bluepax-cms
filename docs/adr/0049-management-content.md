# 0049 Management API：读内容、管理端搜索与读询盘

- 状态：已采纳（2026-12-17）
- 涉及：规范 rev 298（审查后的修复为 rev 301）第 6 章（接口表 Management 一行、“Management API”一段、409 的约定）、第 8 章（访客 IP 与浏览器信息）、第 13 章（M4 一行、
  限速表）。沿用 [0025](0025-management-api-and-system-status.md) 的 Token、鉴权、限速、错误体与 OpenAPI，
  [0035](0035-module-switches-and-tracking.md) 的模块开关，[0044](0044-inquiries.md) 的询盘数据

> **2027-01-01 补记**：询盘日期筛选的“按实例时区”已被 [0084](0084-time-zones.md) 改为按 UTC。

M2 只做了 Management API 的基础与系统状态，读内容与搜索按 0025 的“延后”留到 M4、和询盘一起设计。本项把它们补上：内部系统
（数据看板、备份核对、CRM 同步）用 Management Token 读到后台能看到的内容与询盘。

所有者选定（2026-12-17）：

- **询盘只读**：不提供改状态、写备注、指派、删除的端点。询盘主要靠邮件转给处理的人，后台从简，接口也从简。
- **能读询盘就给访客的 IP 与浏览器信息**：不另设一项范围把它们分开。
- **一项范围**：`content:read` 同时给页面、文章、目录项、管理端搜索与询盘。
- **不加区域与分部的读接口**（[0036](0036-regions-and-service-network.md) 留给本项决定）：Delivery API 的 `GET /regions`
  已经给出全部公开的数据，规范没有要求。

同时告知、所有者没有反对：新范围在签发表单里默认不勾选；已签发的 Token 不会自动得到它；接口沿用后台的查询，API 看到的就是
后台看到的；只给 GET（以及 HEAD）。

## 端点

都在 `/api/manage/v1`，范围 `content:read`，只有 GET：

| 端点                                        | 内容                                                                              | 所属模块    |
| ------------------------------------------- | --------------------------------------------------------------------------------- | ----------- |
| `GET /pages`                                | 页面列表：每行一个页面在某一语言下的样子，附各语言的状态                          | `pages`     |
| `GET /pages/{id}`                           | 页面全部语言：语言版本本身、工作副本、定时计划                                    | `pages`     |
| `GET /posts`、`/posts/{id}`                 | 同上，文章；共享字段（分类、作者、封面等）与它的工作副本单列                      | `posts`     |
| `GET /catalog/items`、`/catalog/items/{id}` | 同上，目录项；列表多一个 `type`（目录类型 key）筛选                               | `catalog`   |
| `GET /search`                               | 管理端搜索：页面、文章、目录项的标题与 slug（目录项还有型号），含未上线的语言版本 | —           |
| `GET /inquiries`、`/inquiries/{id}`         | 询盘列表与详情（含备注、指派、访客 IP 与浏览器信息、归因）                        | `inquiries` |

- 列表的参数：`locale`（内容语言，大小写不限，缺省为主语言）、`status`（`draft` / `in_review` / `published` /
  `unpublished`，或 `scheduled`、`missing`）、`q`（标题与 slug）、`page`、`pageSize`。询盘列表的参数与后台列表相同：
  `status`（四种状态或 `all`，缺省是“除垃圾外”）、`businessType`、`assignee`（账号 ID 或 `none`）、`from`、`to`
  （`YYYY-MM-DD`，按实例时区）、`q`。搜索必须有 `q`，可选 `locale` 与 `type`（逗号分隔）。
- **参数从严**：不认识的参数、不允许的值、同一参数出现两次、含 U+0000，一律 400 `invalid_query`，`details.parameter` 指出
  是哪一个；不认识的语言是 400 `invalid_locale`，`details.languages` 列出实例的内容语言。拼错的参数不会悄悄变成“不筛选”、把
  列表放宽。文字参数最多 200 个字（按码点，中日韩与 emoji 都算一个）；`pageSize` 1–100，缺省 20；`page` 1–10000。
- **翻过最后一页给空列表**，`total` 照实；不像后台那样夹回最后一页——程序翻页时这样才不会死循环。
- 路径里的 ID 不是 UUID、不存在，或含 U+0000：404。
- 可选模块（`catalog`、`inquiries`）关闭时，它的端点在鉴权与限速之后答 404 `not_found`，和 Delivery 接口一样
  （0035 留给本项的事）；搜索在目录关闭时不找目录项。
- 读内容与询盘**什么都不改**：不写审计，也不改询盘、内容上的任何记录（只有 Token 的“最后使用时间”照旧更新）。

## 返回什么

- 内容按存储的样子给：区块与富文本是存的 JSON（区块带 ID，媒体与内容按 ID 引用），不展开成 Delivery 的样子——用它的是内部
  系统，要的是原始数据，展开会把 Delivery 的规则（发布状态、地址、媒体变体）带进来。
- 定时计划给时间、状态、是否过期与失败原因；**不给安排人**。内容与询盘里都**不给后台账号的邮箱**：指派与备注作者只有显示
  名称（指派另有账号 ID，便于按人筛选）。询盘不给去重用的提交键与归属主体 ID，归属主体只给当时的名称。
- 访客的 IP 与浏览器信息随询盘详情给出（所有者选定）。规范第 8 章的“只有管理员能看到”因此补上“经 Management API 读询盘时
  也会返回”；范围的提示写明这是个人数据。合约里 `visitor` 声明为**可以为 `null`**（现在总是给出）：以后若把访客信息拆成
  单独的范围，没有它的 Token 就得到 `null`，不必改动已发布的 SDK。
- 搜索只看语言版本本身（标题、slug，目录项另有型号），与后台列表的搜索一样用 `bluepax_search_fold` 折叠大小写与全半角，不看
  工作副本里还没发布的标题；按更新时间倒序。每条结果带它那种语言（文章、目录项还看共享字段）的工作副本状态，与列表接口给
  的一致，没有工作副本时是 `null`。它和公开的站内搜索（`GET /search` of Delivery，全文、只有已发布）是两回事。
- 推送地址、投递记录、归属规则与归属主体不开放（0048 的约定）。

## 缓存

响应照旧 `Cache-Control: no-store`（0025），另带 `ETag`，带 `If-None-Match` 再取时相同就 304、不再传正文，方便定时同步。
OpenAPI 里这些操作写了 `ETag` 头与 304。

## 搜索的开销与限速

搜索没有可用的索引：三张翻译表各扫一遍，每行算 `bluepax_search_fold`。内容多时它是最贵的请求，而且同时来几个就能占满
数据库连接池（10 个），连后台与 Delivery API 一起拖慢。本项不加迁移，只做三件事：

- **一次扫描**：总数用窗口函数 `count(*) over ()` 和当页一起取出，不再先 `count` 再取当页；只有翻过最后一页（当页没有行）时
  才另数一次。
- **工作副本只为当页查**：先排序、取当页，再对这至多 100 行查工作副本，不再对每条命中都查；目录项的型号改为连接表，不再每行
  一个子查询。
- **单独的限制**：管理端搜索每个 Token 每分钟 30 次（同时也计入 Management API 的 120 次），每个 CMS 进程同时最多 2 个搜索；
  超出时 429 `rate_limited`，带 `Retry-After`（同时进行的上限答 1 秒）。被同时上限拒绝的不计入每分钟的次数。数值写在
  `@bluepax/cms-client/manage` 的 `MANAGEMENT_SEARCH_RATE_LIMIT`、`MANAGEMENT_SEARCH_CONCURRENCY`，规范第 13 章的限速表与
  OpenAPI 的 429 说明同步（规范主本 rev 301，这一行与第 6 章搜索、409 的两处补充）。

实测（审查的做法：6 万页面语言版本 + 10 万文章语言版本 + 4 万目录项语言版本，`vacuum analyze` 后，连接池 10 个；本机数字，
审查机器上的绝对值更大，比例相近）：

| 情形                                | 改前    | 改后                               |
| ----------------------------------- | ------- | ---------------------------------- |
| `q=volume`（5 万条命中）            | 0.68 秒 | 0.24 秒                            |
| `q=e`（15 万条命中）                | 1.16 秒 | 0.60 秒                            |
| 没有命中                            | 0.34 秒 | 0.22 秒                            |
| 30 个搜索同时来，最慢的一个         | 6.4 秒  | 0.31 秒（2 个答完，28 个立即 429） |
| 同时来的一条 `/pages` 等了          | 5.9 秒  | 0.03 秒                            |
| 只改查询、不设同时上限，30 个同时来 | 6.4 秒  | 3.4 秒（`/pages` 等了 2.6 秒）     |

上限是按进程计的：多副本部署时每个副本各有 2 个。

## 范围与签发

- `MANAGEMENT_SCOPES` 加 `content:read`（`packages/db`）。存的是文字数组，没有约束，不需要迁移。
- “接入与 API”页签发 Management Token 的表单里，`content:read` 默认**不勾选**，下面一行提示它包含草稿、工作副本与询盘的访客
  IP 和浏览器信息。其他范围照旧默认勾选。已签发的 Token 不会得到它：要用就签一个新的。
- 没有这项范围的 Token 读这些端点是 403 `insufficient_scope`；Delivery Token 是 401。

## 409

规范第 12 章 11b 的“接口的 409”：本项按所有者的决定不做写操作，内容与询盘的接口没有会冲突的请求。接口一侧的 409 由 M3 的
`POST /storage/check` 承担：已有检查在进行时答 409 `check_running`，见 `manage.test.ts`。规范第 6 章的约定原来只写 409 表示
唯一性冲突或编辑冲突，现补上“或同类操作正在进行”（rev 301），这一条才说得通。后台一侧的 409（编辑冲突、slug 重复）
M1、M2 已验收。

## SDK

`@bluepax/cms-client/manage` 只增不改：`MANAGEMENT_ENDPOINTS` 加 9 个操作，加上各响应的 schema 与类型、`ManagedListQuery`、
`ManagedInquiryQuery`，`ManagementClient` 加 `listPages`、`getPage`、`listPosts`、`getPost`、`listCatalogItems`、
`getCatalogItem`、`searchContent`、`listInquiries`、`getInquiry`。合约测试核对端点表与服务端操作表、查询参数与 OpenAPI 一致。

## 之前 ADR 留到本项的事

- [0025](0025-management-api-and-system-status.md)：读内容、搜索与询盘的接口——本项完成。
- [0035](0035-module-switches-and-tracking.md)：Management API 里属于可选模块的操作在模块关闭时 404——本项完成。
- [0036](0036-regions-and-service-network.md)：区域与分部的读接口——决定不加。
- [0039](0039-catalog-delivery.md)、[0040](0040-catalog-embeds.md)：Management API 读目录——本项完成。
- [0048](0048-inquiry-webhooks.md)：API 改询盘状态要走 `updateInquiry`——接口只读，不适用；推送地址与投递记录不开放——照办。

## 留给后面的

- **第 9 项（仪表盘）**：可以复用本项的列表查询，但仪表盘在后台，不经 Management API。
- **第 10 项（总验收）**：用真实实例签一个 `content:read` Token 走一遍读内容与询盘；核对经反向代理时读到的访客 IP 是真实地址
  （`ADDRESS_HEADER`，见 [0015](0015-image-compose-and-startup.md)）。
- **给搜索加索引**：折叠后的标题、slug（与型号）上的 trigram 索引能让大量内容下的搜索不再全表扫描，但要新的迁移，本项不做；
  内容到几十万条、搜索又常用时再加。
- **以后拆范围**（例如内容与询盘分开、访客信息单独）：范围写在每个操作上，改表即可；要留意 `/search` 混着三种内容（处理
  函数现在拿不到 Token 的范围），鉴权是字面相等（已签发的 `content:read` 要映射到新范围），`MANAGEMENT_ENDPOINTS` 公开了
  每个端点的范围名。
- 审查列出、本项不改的小问题（第 10 项再看）：详情每种语言各查 3 次；存的 SEO 不合格式时原样给出；
  `searchContent({ type: [] })` 等于全部类型；不带 `Content-Type` 的写请求被框架先以 403 纯文本挡下。
- 写内容、改询盘的端点若以后要加，要另立 ADR：范围、409（编辑冲突）、审计里记下 Token、询盘救回要走 `updateInquiry`。
