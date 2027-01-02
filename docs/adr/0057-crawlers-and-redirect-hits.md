# 0057 爬虫列表、AI 爬虫访问与 301 命中

- 状态：已采纳（2026-12-24）
- 涉及：规范 rev 410 第 4 章（`seo` 的职责加“爬虫列表”）、第 14 章（技术健康的 301 命中；“AI 爬虫统计”重写为
  四段）、第 17 章（Event API 的两种新事件、robots 的名单取自爬虫列表）、第 20 章（前台接入清单第 6 步）、
  第 24 章（`seo` 的表 `crawlers`；`insights` 的表 `crawler_hits_daily`、`crawler_visits`、
  `redirect_hits_daily`）、第 25 章（日志保留）。沿用 [0054](0054-v1-1-order.md) 的范围，
  [0055](0055-insights-base.md) 的页面、图表与模块开关，[0023](0023-seo.md) 的 Event API、重定向表与 robots，
  [0052](0052-client-address-and-cloudflare.md) 的访客地址与“内置一份、每天更新、取不到沿用旧的”，
  [0035](0035-module-switches-and-tracking.md) 的“任务停用”
- 2027-01-01 补记：内置名单由 [0085](0085-more-built-in-crawlers.md) 增加到 42 个；Bytespider 改按官方网页列出的地址段
  核验；管理员自建的同名爬虫怎么处理也写在那里。下文的“20 个”是 1.1 时的名单

1.1 的第三项。看板的两块数据都来自前台：GEO 页签的“AI 爬虫访问”与技术健康面板里的“301 命中”。CMS 看不到访客
的请求，所以由前台经 Event API 上报；它们用同一条通道、同一套保留规则，所以放在一起做。

所有者选定（2026-12-24，八项都按推荐）：

- **数字来自按天的计数，另存一份近期明细**：计数不含 IP；明细带 IP，只给管理员看。
- **核验三选一，收到事件时进行**：官方公布的 IP 段、反向 DNS、无法核验。IP 段随版本带一份，worker 每天更新；
  反向 DNS 带缓存与 2 秒超时。
- **前台识别爬虫**：CMS 经新端点 `GET /seo/crawlers` 下发名单，SDK 保留 1 小时；CMS 收到后自己再比对一次。
- **内置名单跟版本**，管理员只决定是否统计、是否在 robots 中禁止；另可自己添加，最多 50 个。
- **内置 20 个**：原先 robots 能禁止的 14 个，加 Googlebot、Bingbot、Applebot（只统计）与 DuckAssistBot、
  MistralAI-User、Meta-ExternalFetcher。
- **面板内容**按推荐的清单（见下文“页面”）。
- **模块关闭时**：事件照常答成功、记录数为 0、不存；名单端点告诉前台不必上报。
- **保留**：计数 400 天；明细 30 天、每天最多 50,000 条。

## 爬虫列表

- 一张表 `crawlers`（迁移集合 `seo`）同时管两件事：robots.txt 禁止谁（`blocked`）、统计谁的访问（`tracked`）。
  原先 robots 的名单是 `seo.robots` 设置里的 `blockedAiCrawlers`，代码里另有一份固定的 14 个名字；现在只有这张表。
- 每行：名称（robots 的 User-agent，不分大小写唯一）、运营方、用途（`training` / `search` / `user` / `engine` /
  `other`）、UA 关键字、核验方式与它的参数（地址段文件的地址，或主机名后缀）、读到的地址段与读取情况、两个勾。
- **内置行跟版本**（`crawler-list.ts`）：每次启动 `syncBuiltInCrawlers` 把内置行的规则与顺序改成这一版的，
  `blocked` 与 `tracked` 保持管理员留下的样子；新出现的补上（不禁止、统计），这一版不再有的变成管理员自己的行
  （不删，免得 robots 悄悄少一条）。重复执行没有变化；两个进程同时启动由事务级咨询锁排队。
- **只在 robots 里起作用的名称**（Google-Extended、Applebot-Extended）没有 UA 关键字，统计不到，列表页不给
  “统计”的勾。**搜索引擎自己的爬虫**（用途 `engine`）不给“禁止”的勾：收录由“允许搜索引擎索引”总开关决定，
  逐个禁止 Googlebot 等于把站点从搜索结果里拿掉，不该是列表上的一个勾。
- **管理员自己的爬虫**：名称、运营方、UA 关键字（留空则用名称，至少 3 个字符——一两个字母会命中大半个互联网
  的 UA）、核验方式；最多 50 个；改地址段文件的地址时清掉此前读到的地址段。内置行不能改、不能删（404）。
- 审计：列表页的两列勾一次保存记一条 `seo.update`（目标 `seo.crawlers`，写明哪些爬虫改成统计 / 不统计 / 禁止 /
  允许）；自己的爬虫记 `seo.crawler_create` / `seo.crawler_update` / `seo.crawler_delete`。`blocked` 有变化就发
  `site.updated`，因为 robots.txt 变了。
- robots 页还在，名单取自这张表（去掉搜索引擎的爬虫），保存时在同一个事务里改表与设置。Delivery API 的
  `/seo/robots` 输出形状不变（`blockedAiCrawlers` 仍在），前台不用改。

### 升级

迁移 `seo/0001` 建表后，把 `seo.robots` 里 `blockedAiCrawlers` 的名字（限原先那 14 个）按原顺序插成内置行
（`blocked = true`），再从设置里删掉这个键；随后的启动补齐规则与其余的行。内置名单的前 14 个保持原先的顺序，
robots.txt 按列表顺序输出被禁止的，所以升级前后逐字相同。在带旧数据的开发库副本上走过：原先禁止的 3 个保持
禁止，robots.txt 的文本与升级前一样；测试 `crawlers.test.ts` 的第一条重放这两条语句。

## 内置的 20 个与核验办法

2026-12-24 逐个打开运营方的文档与地址段文件核对：

| 名称                                       | 运营方       | 用途                     | 核验                                                                          |
| ------------------------------------------ | ------------ | ------------------------ | ----------------------------------------------------------------------------- |
| GPTBot                                     | OpenAI       | training                 | `https://openai.com/gptbot.json`                                              |
| OAI-SearchBot                              | OpenAI       | search                   | `https://openai.com/searchbot.json`                                           |
| ChatGPT-User                               | OpenAI       | user                     | `https://openai.com/chatgpt-user.json`                                        |
| ClaudeBot / Claude-SearchBot / Claude-User | Anthropic    | training / search / user | 共用 `https://claude.com/crawling/bots.json`                                  |
| PerplexityBot                              | Perplexity   | search                   | `https://www.perplexity.ai/perplexitybot.json`                                |
| Perplexity-User                            | Perplexity   | user                     | `https://www.perplexity.ai/perplexity-user.json`                              |
| Google-Extended                            | Google       | training                 | 只是 robots 的名称，不出现在请求里                                            |
| Applebot-Extended                          | Apple        | training                 | 只是 robots 的名称，不出现在请求里                                            |
| Meta-ExternalAgent                         | Meta         | training                 | 无法核验（没有公布办法）                                                      |
| Amazonbot                                  | Amazon       | training                 | `https://amzndevresources.com/amazonbot/amazonbot-ip-addresses.json`          |
| Bytespider                                 | ByteDance    | training                 | 无法核验（没有找到官方页面）                                                  |
| CCBot                                      | Common Crawl | training                 | `https://index.commoncrawl.org/ccbot.json`                                    |
| DuckAssistBot                              | DuckDuckGo   | user                     | `https://duckduckgo.com/duckassistbot.json`                                   |
| MistralAI-User                             | Mistral      | user                     | `https://mistral.ai/mistralai-user-ips.json`                                  |
| Meta-ExternalFetcher                       | Meta         | user                     | 无法核验（没有公布办法）                                                      |
| Googlebot                                  | Google       | engine                   | `https://developers.google.com/static/crawling/ipranges/common-crawlers.json` |
| Bingbot                                    | Microsoft    | engine                   | 反向 DNS，后缀 `.search.msn.com`                                              |
| Applebot                                   | Apple        | engine                   | `https://search.developer.apple.com/applebot.json`                            |

- 运营方两种办法都公布的，用地址段：收事件时不用查 DNS。Bing 的地址段文件日期停在 2024-01，所以 Bingbot 用
  反向 DNS。
- 文档页：`developers.openai.com/api/docs/bots`、`support.claude.com/en/articles/8896518`、
  `docs.perplexity.ai/guides/bots`、`developers.google.com/crawling/docs/crawlers-fetchers/google-common-crawlers`、
  `support.apple.com/en-us/119829`、`developers.facebook.com/docs/sharing/webmasters/web-crawlers/`、
  `developer.amazon.com/amazonbot`、`commoncrawl.org/ccbot`、
  `duckduckgo.com/duckduckgo-help-pages/results/duckassistbot`、`docs.mistral.ai/robots`、
  `blogs.bing.com/webmaster/2012/08/31/how-to-verify-that-bingbot-is-bingbot`。
- 随版本带的地址段在 `crawler-ranges.ts`，由 `apps/cms/scripts/crawler-ranges.ts` 生成（读每个官方文件；有一个
  读不到或不像地址段就整份不写）。名单过了几个月，发版前重新生成一次。

## 地址段的读取

- 运营方的文件都是 JSON，形状不一（多数是 `prefixes: [{ ipv4Prefix } | { ipv6Prefix }]`，Amazon 列的是不带掩码
  的单个地址）。读取时不认形状：取文档里所有“像地址或地址段”的字符串。
- 读到的东西要“像一个爬虫的地址段”才用：至少 1 条、至多 5000 条，IPv4 不宽于 /8、IPv6 不宽于 /16。出现一条
  更宽的（如 `0.0.0.0/0`）就整份拒绝，而不是跳过那一行——损坏或被人换掉的文件不能把整个互联网判成已核验。
  文件最大 2 MB，10 秒超时，经 `fetchChecked`（不访问内网地址）。
- 存进表里的地址段读出时再按同一规则判断一次；不合格就当没有，退回随版本带的那份。
- **谁来读**：`insights` 开着时 worker 每小时看一次，每个文件每天读一次（`whileModuleActive`）；只读“统计”打勾
  的爬虫用到的文件，几个爬虫共用的文件读一次。没有为它新建队列：这是一个进程内的定时器，漏一次只是晚一天，
  多个 worker 同时读也只是多读一次。
- 读不到、或内容不合格：沿用已有的（读到过的，否则随版本带的），在行上记下原因与时间，不产生系统警告。列表页
  显示每个爬虫的地址段来自哪里（官方文件 / 随版本）、更新时间与最近一次失败的原因。
- 列表页有“立即更新地址段”按钮（仅管理员，模块关着也能用）：不等一天，把全部文件读一遍，提示更新了几个、几个
  没读到。
- 环境变量 `BLUEPAX_CRAWLER_RANGES_ENDPOINT`（开发与测试用）：设了之后所有文件都改从这个地址读，原地址放在
  `?source=` 里；端到端测试把它指向一个不存在的本地地址，所以测试不出外网、用的是随版本带的地址段。

## 核验

- 在收到事件时判断（`crawler-verify.ts`），结果与原因存进明细：
  - 地址段：IP 在内 → 已核验（`ip_range`）；不在内 `not_in_ranges`；没有可用的地址段 `no_ranges`。
  - 反向 DNS：反查 IP 的主机名，取后缀相符的（最多 3 个），正向解析后确认其中有这个 IP → 已核验
    （`reverse_dns`）；否则 `dns_mismatch`；DNS 报错 `dns_failed`；2 秒内没有结果 `dns_timeout`。
  - 没有核验办法 `no_method`；事件没带 IP 或不是一个 IP `no_address`。
- 除了前两种“已核验”，其余一律未核验，所以伪造 UA 的请求算未核验。
- 反向 DNS 的结果按“IP + 后缀”缓存在进程里：通过的 6 小时，不符的 1 小时，失败与超时 1 分钟；最多 10,000
  条；同一个 IP 同时来的几个事件只查一次。一批事件并行核验，整批最多等一个超时。
- **“已核验”的含义有限**：IP 是前台报来的，CMS 无从验证前台说的是不是实话。它的意思是“前台报来的地址属于该
  爬虫的运营方”。前台的地址取法见 0052；网关没按第 21 章配置时，前台看到的是网关的地址，访问会全部算未核验
  ——这是偏保守的一边。

## 事件与记录

- Event API 多认两种事件，请求与限速不变（一次最多 100 个，每个 Token 每分钟 120 次）：
  - `crawler_visit`：`path`、`status`、`userAgent`、`ip`、`at`。
  - `redirect_hit`：`path`、`at`。
- 事件自带的时间在过去 24 小时之内才采用（允许前台的时钟快 5 分钟，记为收到的时间），否则按收到的时间计。
  前台是攒批上报的，所以要认事件自己的时间；限制在一天之内，是为了不让一个时钟错乱的前台把数据写到任意日期。
- **爬虫访问**（`crawler-stats.ts`）：CMS 按自己的名单再比对一次 UA（前台的名单可能是一小时前的），不认识的、
  路径不可用的、没有状态码的不记。路径取规范形式（去掉查询与锚点、不分大小写、去掉结尾的斜杠，根路径是 `/`），
  与 404 日志、重定向表一致。
  - 计数 `crawler_hits_daily`：爬虫 × 路径 × 状态码 × 是否核验 × 日期（UTC）一行，记次数与最近时间，没有 IP。
    每天最多 20,000 行；满了之后，已有的行照常加，新的组合记到路径 `*` 的行上（总数不丢，只是不知道是哪一页）。
  - 明细 `crawler_visits`：时间、爬虫、路径、状态码、UA（截到 500 字符）、IP、是否核验、原因。每天最多
    50,000 条，满了之后只计数。
  - 两个上限都是“先查再写”，并发的请求可能超出几行，不为此加锁。
- **301 命中**：只记上报时重定向表里确有的 301 条目的来源路径；410 条目、表里没有的路径一律不记，所以这张表
  不会被编造的路径填满。按路径与日期（UTC）一行。条目后来删掉了，命中数留到保留期结束。
- **保留**：两张计数表 400 天（按日期），明细 30 天；每天的 cleanup 任务清理，模块关着也清——存下来的东西不该
  因为功能关了就一直留着。这两个天数是固定的，不在设置里。
- **模块关闭时**：这两种事件照常计入 `accepted`、不计入 `recorded`、不存；`GET /seo/crawlers` 的 `reporting`
  为 `false`。404 事件不受影响。前台不用因为 CMS 的开关改配置，也不会因为多报了事件收到错误。

## `GET /seo/crawlers` 与 SDK

- 端点返回 `{ reporting, crawlers: [{ token, match }] }`：统计打勾且有 UA 关键字的爬虫。属于 `seo`，范围
  `delivery:read`，与其他 SEO 数据一样带 ETag。
- `@bluepax/cms-client`：
  - `matchCrawler(userAgent, crawlers)`：不分大小写地包含即命中，同时命中几个取关键字最长的（`Applebot-Extended`
    先于 `Applebot`）。
  - `createCrawlerMatcher(client)`：名单保留 1 小时，读失败 5 分钟后再试并沿用上一份；第一次读成功之前什么都
    不命中（1.1 之前的 CMS 没有这个端点）；`reporting` 为 `false` 时也什么都不命中，所以“命中”就等于“该上报”。
    不抛错。
  - `getCrawlers()`、`crawlerVisitEvent()` / `redirectHitEvent()`（攒批用）、`reportCrawlerVisit()` /
    `reportRedirectHit()`（单发）。
- 示例前台 `examples/minimal-site`：原先只报 404 的队列改成通用的事件队列（`event-reports.ts`，三种事件共用一个
  队列与一份限速余量）；`hooks.server.ts` 在每个页面请求答完之后判断是否爬虫、是否 301 命中，不等它就返回响应。

## 页面

- **SEO → 爬虫**（仅管理员，`seo.manage`）：列表（名称、运营方、用途、核验方式与地址段的状态、统计、robots 禁止
  两列勾，一次保存）、“立即更新地址段”、添加 / 修改 / 删除自己的爬虫。robots 页的提示链到这里。
- **看板 → GEO → AI 爬虫访问**（`ready` 改为 `true`）：所选范围内已核验 / 未核验的次数与每天的折线；各爬虫的
  次数、页面数、最近一次访问；被已核验的爬虫抓取最多的 10 个页面；状态码分布；sitemap 列出的地址中范围内没被
  任何已核验的爬虫抓过的（最多列 20 条并给总数）；有超出每天上限的访问时写明。管理员另有“查看明细”。
- **看板 → GEO → 爬虫访问明细**（`/insights/geo/visits`，`insights.manage`）：近期明细，可按爬虫与是否核验筛选，
  每页 50 条，写明原因。带 IP，所以只给能管理看板设置的账号，不经任何 API 输出。
- **看板 → 技术健康 → 301 命中**（替换原先的占位）：范围内的命中总数与每天的柱状图、命中最多的 10 条规则
  （条目还在时链到它）、301 表里在保留期内从未命中过的规则数（链到 301 表）。
- 模块关着时这些看板页面 404；爬虫列表与 robots 属于 `seo`，不受影响。

## 与原先设想不同的地方

- 0054 的一览把爬虫列表写在 `insights` 名下；所有者决定并入 `seo`（它本来就管 robots 的名单），所以表在 `seo`、
  记录在 `insights`。
- “未被抓取的页面”比的是 sitemap 列出的地址，不是全部已上线的内容：sitemap 本来就是“希望被抓取的地址”的清单，
  设了 noindex 或指向别处 canonical 的页面没被抓不算问题。
- 地址段的每日更新没有做成队列任务（见“地址段的读取”）。

## 没有做的

- CMS 不读网关或 CDN 的日志；对 HTML 开了边缘缓存的站点，命中缓存的抓取不计入（规范第 14 章已写明）。
- 没有按爬虫的访问给 robots 提建议，也没有“发现未知爬虫”的功能：只统计名单上的。
- 明细没有导出，计数与明细都没有进 Management API，也没有进仪表盘（仪表盘的卡片是第 7 项）。
- 反向 DNS 的缓存在进程里，多个 web 进程各查各的；量不大，不为此引入共享存储。
- 真实爬虫的访问没有在线上验证过：核验逻辑由随版本带的真实地址段与 DNS 替身测试，线上的情况留给第 8 项验收。
