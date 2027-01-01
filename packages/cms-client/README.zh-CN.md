# @bluepax/cms-client

[English](README.md)

[BluePax CMS](https://github.com/bluepax/bluepax-cms) 的类型化 SDK。BluePax CMS 是开源（MIT）的 Headless CMS，面向企业官网与博客：只提供管理界面与
接口，不渲染任何公开页面，前台由每个站点自己实现，本包就是前台与 CMS 对接用的。

- `@bluepax/cms-client`：Delivery API v1（已发布内容、站点设置、地址、SEO 数据、搜索）、预览、Webhook 验签、询盘表单
  与访客地址。
- `@bluepax/cms-client/manage`：Management API v1，供运维与内部系统使用。
- 类型来自 CMS 生成 OpenAPI 文档所用的同一组 Zod schema。其他技术栈可按 `GET /api/delivery/v1/openapi.json` 生成客户端。

**只在服务端使用。** Delivery Token 绝不能进入浏览器：请在服务端代码中创建客户端（SvelteKit 的
`+page.server.ts` / `hooks.server.ts`、Node.js 服务、边缘函数）。

## 接入步骤

1. 把 CMS 跑起来（[部署说明](https://github.com/bluepax/bluepax-cms/blob/main/deploy/README.zh-CN.md)），完成初始化向导。
2. 在后台“接入与 API”填写前台基础 URL，签发 Delivery Token。表单 Key、Webhook 密钥与预览密钥也在这一页。
3. 在前台安装本包，版本与 CMS 相同：`pnpm add @bluepax/cms-client`。
4. 在服务端创建客户端：用 `getSite()` 读语言、导航与路由模板，把每个地址交给 `resolveRoute()`，按它说的内容渲染。
5. 其余按需要加：SEO 文件、刷新缓存的 Webhook 端点、预览路由、搜索、询盘表单、追踪代码。

[前台接入指南](https://github.com/bluepax/bluepax-cms/blob/main/docs/frontend-integration.zh-CN.md)逐步讲解并附代码；
[`examples/minimal-site`](https://github.com/bluepax/bluepax-cms/tree/main/examples/minimal-site) 是只依赖本包的完整 SvelteKit 前台。CMS 本身怎么构成见
[架构说明](https://github.com/bluepax/bluepax-cms/blob/main/docs/architecture.zh-CN.md)。

## 安装

本包发布在 npmjs：[`@bluepax/cms-client`](https://www.npmjs.com/package/@bluepax/cms-client)。包是公开的，
安装不需要令牌、`.npmrc` 或任何仓库设置。需要 Node.js 22 或更高版本。

```bash
pnpm add @bluepax/cms-client
```

包的版本号与 CMS 一致：安装与你运行的 CMS 相同的版本（`GET /api/health` 会返回版本号），如
`pnpm add @bluepax/cms-client@1.4.2`。npm 与 Yarn 用法相同（`npm install @bluepax/cms-client`）。它会带上同一版本的
`@bluepax/cms-blocks`；只有直接引用那个包时才需要自己安装，版本保持一致。正式版的 dist-tag 是 `latest`；
有预发布版本时用 `beta`。

由发布工作流发布的版本带 npm 来源证明（provenance）：包页面会显示构建它的提交与 GitHub Actions 运行，
`npm audit signatures` 可以校验。

## 用法

```ts
import { createCmsClient, isCmsError, memoryCache } from '@bluepax/cms-client';

const cms = createCmsClient({
  baseUrl: 'https://cms.example.com', // CMS 的地址，不是前台的
  token: process.env.BLUEPAX_DELIVERY_TOKEN!, // “接入与 API”签发的 Delivery Token
  cache: memoryCache(), // 可选：按 ETag 复用响应
  staleIfError: true, // 可选：CMS 不可达时返回缓存内容
});

const route = await cms.resolveRoute('/en/blog/hello');
if (route.status === 200 && route.type === 'post') {
  const post = await cms.getPost(route.slug, { locale: route.locale });
}
```

方法与端点一一对应（见英文说明中的表格）：`getSite`、`resolveRoute`（总是返回结果，看 `status` 200 / 301 / 410 / 404）、
`getPage`、`listPosts`（可按 `category` / `tag` / `author` 过滤）、`getPost`、`listPostCategories`、`getListPage`（“全部文章”
`postList` 与“全部分类” `postCategoryList` 两个列表页的标题、描述与 `seo`）、`listTags`、
`listAuthors`、`getAuthor`、`listRegions`（regions 模块，关闭时 404）、`listCatalogCategories` / `listCatalogItems` /
`getCatalogItem`（catalog 模块，关闭时 404）、`getBlockSchemas`、`getNetwork`（Cloudflare 地址段，见“访客地址”）、`getPreview`（从不缓存）、`getSitemapIndex`、`getSitemapSegment`、
`getRobots`、`getLlms`、`getCrawlers`（要上报的爬虫，见“爬虫访问与 301 命中”）、`listRedirects`、`getFeed`、`search`（站内搜索，不进响应缓存）、
`reportEvents` / `reportNotFound` / `reportCrawlerVisit` / `reportRedirectHit`（Event API，需要 `events:write`，从不缓存或重试）、`getOpenApi`（不需要 Token）。

列表第 2 页起，给返回 `seo` 对象的那次调用（`getListPage`、`getAuthor`、带 `slug` 的 `listPostCategories` / `listTags`、
`listCatalogCategories`）传 `listPage` 与 `listPageSize`：canonical、hreflang、`og:url` 与 JSON-LD 就指向这一页（`?page=N`），
而不是第 1 页。1.4.1 及以前的 CMS 会忽略它们。

每个方法最后一个参数可传 `{ signal }`。`cms.withFetch(fetch)` 返回改用另一个 `fetch`（如 SvelteKit 的
`event.fetch`）、设置与缓存不变的客户端。

### 错误

所有失败都是 `CmsError`：`kind`（`bad_request`、`unauthorized` 401、`forbidden` 403、`not_found` 404、`gone` 410、
`rate_limited` 429、`http`、`server` 5xx、`network`、`timeout`、`invalid_response`）、`status`、接口的 `code`、
`message` 与 `details`、`retryAfter`（秒）以及请求的 `url`。

### 辅助函数

- `verifyPreviewToken(预览密钥, token)`：调用 CMS 前先用预览密钥校验预览链接的 token（Web Crypto），CMS 端还会再校验。
- `jsonLdScript(seo.jsonLd)`：生成 `<script type="application/ld+json">` 元素，`<`、`>`、`&` 已转义，数据无法闭合该元素。
- `routePath(模板, { locale, slug })`：按 `site.frontend.routes` 中的路由模板生成地址。
- `knownBlock(block)`：按 `@bluepax/cms-blocks` 给区块数据加上类型；本版本不认识的类型返回 null（忽略并记录）。
- `@bluepax/cms-client/contract`：所有响应的 Zod schema，可用于校验响应。

### SEO 文件与 404

CMS 提供数据，前台输出文件（`docs/adr/0023`）：

- `/sitemap.xml`：`sitemapIndexXml(await cms.getSitemapIndex(), (s) => 分片的完整网址)`；每个分片
  `sitemapXml(await cms.getSitemapSegment(type, { page }))`，每片最多 5000 个地址，带 hreflang。
- `/robots.txt` 与 `/llms.txt`：直接输出 `(await cms.getRobots()).text`、`(await cms.getLlms()).text`。
- RSS：`rssXml(await cms.getFeed({ locale }), { selfUrl })`，每种语言最新 20 篇文章。
- `resolveRoute` 已经应用了 CMS 的重定向表：301 可能指向外站的 `https://` 网址，`410` 表示内容已删除。
  `listRedirects` 供自行应用重定向表的前台使用（例如在边缘节点）。
- 404 页面用 `reportNotFound({ path, referrer, userAgent })` 上报，或用 `reportEvents` 一次报多个（每次最多 100 个）。
  Token 需要 `events:write` 权限；每个 Token 每分钟最多 120 次 Event API 请求，请合并上报（示例前台每 10 秒发一批）。
  CMS 按路径与日期汇总记入 404 日志，不记 IP。
- 爬虫访问与 301 命中用同样的方式上报，见下文“爬虫访问与 301 命中”。
- `/site` 的 `verification` 是搜索引擎的站点验证标签（在 `<head>` 中输出 `<meta name content>`）。
- `/site` 的 `tracking` 是追踪设置（追踪模块关闭时为 `null`）：`gtmContainerId`（或 `null`）、`headCode` 与
  `bodyCode`（管理员填的自定义代码，原样输出，CMS 不清洗）、`events`（开着的转化事件，如 `im_click`、`phone_click`、
  `email_click`、`search`）、`cspDomains`（前台内容安全策略要放行的 `https://host` 来源；设置了容器 ID 时含 GTM
  自己的域名）。这些只由前台输出。

### 爬虫访问与 301 命中

CMS 1.1 起，看板会显示哪些 AI 爬虫与搜索引擎在抓取站点、哪些 301 规则还在被命中（`docs/adr/0057`）。CMS 看不到
前台收到的请求，所以由前台经 Event API 上报：

```ts
import { crawlerVisitEvent, createCrawlerMatcher, redirectHitEvent } from '@bluepax/cms-client';

const crawlers = createCrawlerMatcher(cms); // 每个进程建一次

// 答完一个页面请求之后（不要让响应等它）：
if (await crawlers.match(request.headers.get('user-agent'))) {
  queue(crawlerVisitEvent({ path, status, userAgent, ip })); // ip 的取法见“访客地址”
}
// 按 resolveRoute 的结果回了 301 之后：
if (await crawlers.reporting()) queue(redirectHitEvent({ path }));

// 每隔几秒：await cms.reportEvents(batch)，一次最多 100 个事件。
```

- `createCrawlerMatcher` 读 `GET /seo/crawlers`（管理员要统计的爬虫，以及 CMS 现在是否记录这类事件），结果保留
  1 小时，CMS 连不上时沿用上一份。`match` 返回这个 UA 属于哪个爬虫，或 `null`——`insights` 模块关闭时、CMS 早于
  1.1 时也是 `null`，所以“命中”就等于“该上报”。它不会抛错。`matchCrawler(userAgent, crawlers)` 只做比对：UA 不分
  大小写地包含爬虫的关键字即命中，同时命中几个取最长的。
- 带上请求的来源地址（`createClientAddressResolver`）。CMS 用它核验每次访问（官方公布的地址段或反向 DNS），伪造
  UA 的请求计入“未核验”；不带地址的一律算未核验。
- 事件自带时间（`at`，不给就是现在），攒批不会把它们记到另一天。`reportCrawlerVisit` 与 `reportRedirectHit` 各发
  一个事件。
- 只统计 CMS 重定向表里的条目的命中，别的忽略。`insights` 关闭时这些事件照常返回成功（`recorded: 0`），不记录。

### 目录

`type` 是目录类型的标识；`getSite().catalogTypes` 列出已启用的类型及其类型页地址。`listCatalogItems(type, { locale,
category, brand, specs, q, sort, page, pageSize })` 返回卡片（`items`、`total`）与 `filters`——该类型或品类里在用的品牌
与可筛选规格，前台据此生成筛选表单。`specs` 按规格标识给条件：选项型给选项标识（多个为“或”），数值型给
`{ min, max }`；`q` 按型号匹配（`a100` 能找到 `A-100`，容许少量错字）或按名称匹配，带 `q` 的列表不进响应缓存。
筛选表单的字段名可以直接用接口的参数名（`brand`、`spec.<标识>`、`spec.<标识>.min`、`spec.<标识>.max`、`q`、`sort`），
再用 `catalogListQuery(url.searchParams)` 把页面的查询串变成这个查询（空字段会被去掉）。指向不可筛选规格的
`spec.*` 参数答 `400 invalid_query`，`details.parameter` 是参数名。`getCatalogItem(type, slug, { locale })` 一次给出
目录项的全部内容：规格、图库、资料下载、相关项与 `seo`（JSON-LD 为 `ItemPage`，内含 `Product`）。

页面与文章带着它们要显示的目录数据，前台不用再发请求：

- `category-entry` 区块有 `catalogType` 与 `categories`（名称、简介、封面、`itemCount`、`path`）；`catalog-list` 区块有
  `items`，与 `listCatalogItems` 的卡片相同；
- 带选型条的 `hero` 区块有 `selector`：目录类型、它的品类、可筛选的枚举规格及在用的选项。把访客的选择作为 `category`
  （品类的 slug）与 `spec.<标识>` 发到 `selector.type.path`；类型在该语言没有页面时 `selector` 为 `null`；
- 富文本里的目录项卡片在 HTML 里（`<aside class="catalog-item-card" data-catalog-item="…">`），自己渲染 JSON 文档的前台
  可以用 `catalogItems`（按目录项 ID；页面、文章、目录项都有）；
- 文章有 `relatedItems`，按编辑排的顺序。

只包含该语言已发布的目录项；目录模块关闭时这些都为空。`getSite().navigation` 的菜单项可以指向目录类型、品类或目录项
（`target.type` 为 `catalogType`、`catalogCategory`、`catalogItem`），也可以指向“全部文章”“全部分类”（`postList`、
`postCategoryList`，`id` 为 `null`）；该语言没有地址的不输出。

### 站内搜索

`search({ q, locale, type, page, pageSize })` 在一种语言里搜已发布的页面、文章、分类、标签、公开的作者、目录的品类与目录项，`q` 的每个词
都要命中（最多 200 个字符、10 个词，即 `SEARCH_MAX_LENGTH`、`SEARCH_MAX_TERMS`；超出答 `400 query_too_long`）。
不分大小写、重音与阿拉伯文字母变体；中日韩文按相邻两字匹配。每条结果有 `type`、`path`、`title`、`excerpt`、约 160 字的
`snippet` 和其中命中词的位置 `highlights`（UTF-16 下标）。用 `snippetParts(snippet, highlights)` 切成 `{ text, match }`
段，按段输出 `<mark>`，不要拼 HTML。常量与 `snippetParts` 也可从 `@bluepax/cms-client/search` 引入。站内搜索单独限速，
每个 Token 每分钟 600 次。结果页请输出 `noindex` 与 `Cache-Control: private, no-store`。

### Webhook

CMS 把事件（`content.published`、`content.unpublished`、`content.deleted`、`content.slug_changed`、`site.updated`、
`regions.updated`、`catalog.updated`、`media.replaced`、`media.processed`、`webhook.test` 等）以 JSON（`WebhookPayload`：`event`、`occurredAt`、
`contentType`、`contentId`、`locale`、受影响的前台路径 `paths`、`allPaths`、`pathChange`）POST 到“接入与 API”里
设置的 Webhook 地址，并用 Webhook 密钥签名。`verifyWebhook()` 以常量时间校验签名，拒绝与本机相差超过 5 分钟的时间戳，并识别 24 小时内见过的
投递 ID（重试或重复投递）：

```ts
import { verifyWebhook } from '@bluepax/cms-client';

export async function POST({ request }: { request: Request }) {
  const result = await verifyWebhook(request, { secret: process.env.BLUEPAX_WEBHOOK_SECRET! });
  if (!result.ok) return new Response(result.reason, { status: result.status }); // 400 / 401
  if (result.duplicate) return new Response(null, { status: 204 }); // 已处理过
  try {
    await refresh(result.payload.allPaths ? 'everything' : result.payload.paths);
  } catch (error) {
    await result.release(); // CMS 会重试，重试时重新处理
    throw error;
  }
  return new Response(null, { status: 204 });
}
```

- 必须传**原始**请求体：`Request`，或 `{ headers, body }`（收到的原样字符串或字节）。解析后再序列化的请求体验签会失败。
- 投递 ID 默认存在进程内的 `memoryDeliveryStore()`。前台有多个实例时，请传入共享的 `store`，其
  `claim(id, ttlSeconds)` 须是原子的，并按存储自己的时钟计时（例如 Redis `SET key 1 NX EX <ttlSeconds>`）。
  `now` 选项只影响时间戳检查，不影响投递 ID 记住的 24 小时。
- 不认识的事件照常通过：v1 只会新增事件与字段。忽略的事件也请返回 2xx；返回 `410` 表示让 CMS 不再重试。
- 签名：`X-BluePax-Signature: sha256=<hex>`，即以密钥的 UTF-8 字节为 key，对 `{X-BluePax-Timestamp}.{请求体}` 计算的
  HMAC-SHA256，每次尝试重新签名。

## 询盘

询盘模块开启时，`getSite()` 的 `inquiryForm` 描述表单（关闭时为 `null`）：`fields` 是按顺序排列的字段，带当前语言的名称、
选项与限制；`schema` 是 JSON Schema 2020-12；`version` 是表单版本。固定字段的 `label` 为空，“姓名”“邮箱”“留言”这些字由前台
自己写。浏览器把表单交给前台的服务器，前台服务器再用“接入与 API”里的**表单 Key**（`bpxf_…`）转交给 CMS：

```ts
import { createInquiryClient, readInquiryValues, validateInquiry } from '@bluepax/cms-client';

const inquiries = createInquiryClient({
  baseUrl: 'https://cms.example.com',
  formKey: process.env.BLUEPAX_FORM_KEY!,
});

const { inquiryForm } = await cms.getSite({ locale });
// 输入框的 name 与字段同名：email、message、fields.<key>；日期范围是 .from 与 .to 两个。
const values = readInquiryValues(inquiryForm!, formData);
const errors = validateInquiry(inquiryForm!.schema, values); // 可选，CMS 会再校验一遍
const result = await inquiries.submit(
  {
    submissionId: String(formData.get('submissionId')), // crypto.randomUUID()，每张表单一个
    formVersion: String(formData.get('formVersion')), // 访客看到的那一版
    locale,
    values,
    sourceUrl: 'https://www.example.com/zh/contact',
    honeypot: String(formData.get('leave-empty') ?? ''), // 访客看不见的输入框
    turnstileToken: String(formData.get('cf-turnstile-response') ?? ''),
  },
  { ip: visitorIp, userAgent: request.headers.get('user-agent') },
);
```

- `received`：已存下。`invalid`：`errors` 逐条给出 `field` 与 `code`（`required`、`not_allowed`、`type`、`too_short`、
  `too_long`、`too_small`、`too_large`、`option`、`format`）。`outdated`：表单已改动，重新读 `getSite()`，请访客重填。
  `unverified`：Turnstile 没有通过，重新显示验证。
- 其余情况抛出 `CmsError`：`rate_limited`（带 `retryAfter`）、Key 不对 401、模块关闭 404。客户端自己不会重发。
- **让访客可以放心地再提交一次。** 每次画出表单时放进一个随机 UUID（`submissionId`），重新显示表单时保持不变。编号与内容都相同的
  只存一条、只通知一次，返回第一次的回执；内容改过的算新询盘。出错后 `inquiryMayHaveArrived(error)` 只在确定没有存下时为
  `false`（没有连上，或 4xx）；其他情况应请访客再提交一次，不要说“没有提交”。
- **隐藏字段的名字不能像个人资料。** 不要叫 `website`、`url`、`company` 等浏览器或密码管理器会自动填写的名字，否则真人的询盘会
  变成垃圾。示例前台用 `leave-empty`，并加上 `autocomplete="off"`、`tabindex="-1"`、`data-1p-ignore`、`data-lpignore="true"`、
  `data-bwignore` 与 `data-form-type="other"`。`honeypot` 只是接口里的字段名。
- **`ip` 必须是访客的地址**：用下面“访客地址”一节的 `createClientAddressResolver` 取。传成前台服务器自己的地址，所有访客
  就会共用一份次数限制。
- `inquiryFieldsFor(form, businessType)` 给出所选业务类型该显示的字段；`COUNTRY_CODES` 是国家字段的可选值。有
  `inquiryForm.turnstileSiteKey` 时显示 Turnstile 组件。
- `attribution` 放首次访问的 UTM 参数、最近的广告点击 ID、首次访问页面与来路网站；`catalogItemId` 与 `officeId` 说明询盘
  关于什么。
- 采集 `attribution`：放在前台自己的 cookie 里（`ATTRIBUTION_DAYS` 为 90）。每次打开页面调用
  `updateAttribution(readAttribution(cookie), { url, referrer })`，返回新的内容；没有变化时返回传进去的同一个对象。用
  `writeAttribution(state)` 写入，已做 URL 编码，长度不会超出 cookie 的限制（太长时先去掉首次页面，再缩短
  UTM，点击 ID 与来路保留）。设置它的响应不要让 CDN 缓存；当地法律要求时先
  征得同意。
- `getCatalogItem()` 的 `defaultBusinessType` 与 `contact-cta` 区块的 `data.businessType` 是表单预先选好的业务类型；表单没有业务类型
  字段，或不提供这一项时为 `null`。
- 换用别的 JSON Schema 校验器，加上 `INQUIRY_FORMATS` 里的格式后结论相同。OpenAPI 文档在
  `GET /api/inquiry/v1/openapi.json`。

### 访客地址

前台在不在 Cloudflare 后面，都用同一个函数取访客地址，规则与 CMS 自己用的相同：请求来自 Cloudflare 官方地址段时取
`CF-Connecting-IP`，否则就是请求的来源地址，它自带的 `CF-Connecting-IP` 不被采信。

```ts
import { createClientAddressResolver } from '@bluepax/cms-client';

// 每个进程建一次。地址段经 cms.getNetwork() 向 CMS 取（CMS 每天从 Cloudflare 官方接口更新），保留 1 小时。
const visitor = createClientAddressResolver(cms);

// 每个请求（SvelteKit 的写法；其他框架传“连接的对端地址”和请求头）：
const { address, viaCloudflare } = await visitor({
  address: getClientAddress(),
  headers: request.headers,
});
await inquiries.submit(body, { ip: address ?? '', userAgent: request.headers.get('user-agent') });
```

- `address` 传服务器知道的“请求从哪里来”：没有网关时是连接的对端地址；前面有网关时是网关给出的那一个地址
  （SvelteKit 用 `ADDRESS_HEADER=X-Forwarded-For`、`XFF_DEPTH=1`）。不要直接传请求头里的 `CF-Connecting-IP`。
- CMS 连不上，或是没有 `GET /network` 的旧版本时，用上次取到的地址段，最初是随 SDK 内置的一份（`CLOUDFLARE_RANGES`）；
  这个函数不会抛错。
- 不想发请求时用同步的 `resolveClientAddress({ address, headers, ranges? })`，不传 `ranges` 就用内置的一份。
- 返回的地址写法统一：`::ffff:192.0.2.1` 写成 `192.0.2.1`。`normalizeAddress`、`parseRanges`、`addressInRanges` 可单独使用。

## Management API

`@bluepax/cms-client/manage` 给运维与内部系统使用，不给前台。它用 **Management Token**（`bpxm_…`）调用
`/api/manage/v1`；这种 Token 只能由管理员在“接入与 API”签发，不绑定账号，能做什么只看权限范围。接口只接受服务端调用
（其他网站的浏览器请求得到 `403`），每个 Token 每分钟最多 120 次。

```ts
import { createManagementClient } from '@bluepax/cms-client/manage';

const manage = createManagementClient({
  baseUrl: 'https://cms.example.com',
  token: process.env.BLUEPAX_MANAGEMENT_TOKEN!, // 范围 system:read
});

const status = await manage.getSystemStatus();
if (status.status !== 'ok') {
  for (const [name, check] of Object.entries(status.checks)) {
    if (check.status !== 'ok') console.warn(name, check.status, check.reasons);
  }
}
```

`getSystemStatus()`（`GET /system/status`，范围 `system:read`）返回每一项检查（`database`、`worker`、`queues`、
`backups`、`offsite`、`disk`、`webhooks`、`mail`、`storageSync`、`originCheck`、`modules`、`clientAddress`，看板模块开启时另有 `dataSources`，AI 模块开启时另有 `aiProviders`）的 `status`（`ok`、`warn`、`fail`）、
说明码 `reasons` 与数值；最外层的 `status` 取各项中最差的一项。某项 `fail` 时仍是 200；只有数据库连不上时调用才
失败（`CmsError`，`kind: 'server'`，状态 503）。结果不缓存。该入口也导出 Zod schema（`systemStatusSchema` 等）与 `MANAGEMENT_ENDPOINTS`；接口文档是
`GET /api/manage/v1/openapi.json`。

前台源站检查（范围 `storage:check`）读取前台页面，提取其中的媒体地址并逐个检查：媒体来自 CMS、R2 还是其他域名，
哪些地址与分发源不一致、无法访问或指向已删除的文件。

```ts
const started = await manage.startStorageCheck(); // 或 startStorageCheck(['/about', '/en/blog'])
// 由 worker 执行；轮询到完成或失败为止。
let check = started;
while (check.status === 'queued' || check.status === 'running') {
  await new Promise((resolve) => setTimeout(resolve, 3000));
  check = await manage.getStorageCheck(started.id); // 或 getStorageCheck('latest')
}
console.log(
  check.counts,
  check.addresses?.filter((a) => a.problems.length > 0),
);
```

`startStorageCheck(urls?)`（`POST /storage/check`）立即返回排队中的这次检查（202）；不带 `urls` 时检查每种内容
语言的首页与最近的 5 条页面和文章。`urls`（最多 20 个）是与前台基础 URL 同源的绝对地址或路径。已有一次在排队或
运行时为 409（`check_running`，`details.id` 是那一次）；地址不合格时为 400（`check_urls`，带 `details.invalid`、
`details.foreign` 或 `details.tooMany`）。`getStorageCheck(id)`（`GET /storage/checks/{id}`）读取一次检查：进行中
时带进度，结束后带每个页面、每个地址与计数；没有这次检查时为 404。保留最近 20 次。

### 内容与询盘

范围 `content:read` 的 Token 读后台能看到的东西：页面、文章与目录项的各种状态（草稿、待审核、已发布、已下线）及其
工作副本与定时计划，管理端搜索，以及询盘（含备注、指派与访客的 IP、浏览器信息）。这是个人数据，签发表单里默认不勾选；
之前签发的 Token 不会得到它。全部只读。

```ts
const pages = await manage.listPages({ locale: 'en', status: 'draft', pageSize: 50 });
const page = await manage.getPage(pages.items[0]!.id); // 各语言、工作副本、定时计划
const hits = await manage.searchContent({ q: '水泵', type: ['page', 'catalog_item'] });
const inquiries = await manage.listInquiries({ status: 'new', from: '2026-12-01' });
const inquiry = await manage.getInquiry(inquiries.items[0]!.id);
```

`listPages`、`listPosts`、`listCatalogItems`（另有 `type`，目录类型 key）接受 `locale`（缺省为主语言）、`status`
（一种状态，或 `scheduled`、`missing`）、`q`（标题或 slug）、`page` 与 `pageSize`（1–100，缺省 20）；超过最后一页
是空列表。`getPage`、`getPost`、`getCatalogItem` 按存储的样子给出每种语言（区块与富文本是带 ID 的 JSON，不像 Delivery
API 那样展开）、工作副本与定时计划。页面、文章与目录项的每个语言版本另有 `source`（`manual` 或 `ai`）与 `aiReviewedAt`：来源为 `ai` 而
`aiReviewedAt` 为 `null` 的是还没审核的 AI 草稿，在后台不能发布（CMS 1.3 起）。`searchContent` 查每个语言版本（已发布与否）的标题与 slug（目录项还有型号）。
`listInquiries` 的筛选与后台列表相同（不带 `status` 时不含垃圾）。不认识或重复的参数是 400（`invalid_query`，
`details.parameter` 指出参数）；目录、询盘模块关闭时它们的端点是 404。响应带 `ETag`。不给后台账号的邮箱：指派人与
备注作者只有显示名称。询盘的 `visitor`（访客 IP 与浏览器）可能是 `null`：现在凡是 `content:read` 的 Token 都会得到它，
但以后可能有只读询盘、不读访客信息的范围，两种情况都要处理。搜索（`searchContent`）另有限制：每个 Token 每分钟 30 次，
每个 CMS 同时最多 2 个；超出时为 429，告诉你要等几秒。

## 许可

MIT
