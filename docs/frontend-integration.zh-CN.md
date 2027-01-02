# 前台接入指南

[English](frontend-integration.md) | 简体中文

BluePax CMS 不渲染公开页面：网站的前台由你自己实现，从 CMS 的接口读内容。这篇指南按顺序讲一个前台要做的每件事，
并给出用 SDK [`@bluepax/cms-client`](../packages/cms-client/README.zh-CN.md) 的写法。

- 代码用 TypeScript 和标准的 `Request` / `Response`，不依赖某个框架。完整可运行的例子是
  [`examples/minimal-site`](../examples/minimal-site/README.zh-CN.md)（SvelteKit），文中会指出对应的文件。
- 不用 JavaScript 的技术栈按 OpenAPI 文档生成客户端：`GET /api/delivery/v1/openapi.json`（不需要 Token）。文中每个 SDK
  方法都对应一个端点，对照表在 [SDK 英文说明](../packages/cms-client/README.md)里。
- CMS 本身怎么构成见[架构说明](architecture.zh-CN.md)；规则的出处是[设计规范](spec/README.md)第三部分（第 15–20 章）。

## 先看全貌

```mermaid
sequenceDiagram
  participant V as 访客
  participant F as 前台（你的服务端）
  participant C as CMS
  V->>F: GET /en/blog/hello
  F->>C: GET /routes/resolve?path=/en/blog/hello
  C-->>F: 200 · post · slug=hello · locale=en
  F->>C: GET /posts/hello?locale=en
  C-->>F: 文章内容 + seo
  F-->>V: 渲染好的 HTML
  Note over C,F: 内容变更时
  C->>F: Webhook：受影响的路径
  F->>F: 丢掉这些路径的缓存
```

三条贯穿始终的规则：

1. **只在服务端调用 CMS。** Delivery Token、表单 Key 和各个密钥都不能进浏览器。SDK 在浏览器环境里会直接拒绝运行。
2. **地址由 CMS 说了算。** 前台不自己维护“哪个地址是什么内容”的表：把访客请求的路径交给 CMS 解析，按结果渲染、
   跳转或返回 404 / 410。
3. **不认识的东西就跳过。** v1 接口只加字段、不删不改。遇到不认识的区块类型、Webhook 事件或字段，忽略并记一条日志，
   不要报错。

接入清单（做完一项勾一项）：

- [ ] 在 CMS 登记前台、拿到凭证（第 1 节）
- [ ] 安装 SDK、创建客户端（第 2 节）
- [ ] 站点信息、语言与导航（第 3 节）
- [ ] 解析路径并渲染页面、文章、目录（第 4、5 节）
- [ ] 输出 `<head>` 与 JSON-LD（第 6 节）
- [ ] sitemap、robots.txt、llms.txt、RSS、404 上报、爬虫访问与 301 命中（第 7 节）
- [ ] 缓存与 Webhook（第 8 节）
- [ ] 预览（第 9 节）
- [ ] 站内搜索（第 10 节）
- [ ] 询盘表单（第 11 节，用到 `inquiries` 模块时）
- [ ] 追踪代码（第 12 节，用到 `tracking` 模块时）
- [ ] 访客真实地址（第 13 节，有询盘表单时必做）

## 1. 在 CMS 登记前台、拿到凭证

用管理员账号打开后台的“接入与 API”：

| 要做的事                              | 得到什么                               | 放进前台的环境变量（示例名） |
| ------------------------------------- | -------------------------------------- | ---------------------------- |
| 填写**前台基础 URL**                  | CMS 据此生成 canonical、sitemap 等地址 | —                            |
| 签发 **Delivery Token**               | 读内容的凭证，只显示一次               | `BLUEPAX_DELIVERY_TOKEN`     |
| 生成**表单 Key**（可选）              | 提交询盘的凭证，只显示一次             | `BLUEPAX_FORM_KEY`           |
| 填 **Webhook 地址**并生成密钥（可选） | 验证 CMS 推送的密钥                    | `BLUEPAX_WEBHOOK_SECRET`     |
| 生成**预览密钥**（可选）              | 签名预览链接的密钥，只显示一次         | `BLUEPAX_PREVIEW_SECRET`     |

另外还要一个 `BLUEPAX_CMS_URL`：CMS 的公开地址（不是前台的）。前台与 CMS 在同一台服务器或同一内网时，也可以填 CMS 的
内网地址（例如容器名）：它只给前台的服务端用，不要写进页面或 CSP，媒体的域名从 `site.mediaOrigin` 取。

- Delivery Token 默认带两个范围：`delivery:read`（读内容）与 `events:write`（上报 404、爬虫访问与 301 命中）。
- 一个实例只对接一个前台。轮换 Token 的做法是先签发新的、前台换上、再吊销旧的；表单 Key 换新后旧的立即失效。
- Webhook 地址一般填前台的公网地址。填内网地址时（例如前台的容器名，或本机的 `localhost`），需要在这一页打开“允许内网地址”。
- 前台怎样做成容器、与 CMS 放在同一台服务器上，见部署说明的
  [前台放进容器](../deploy/README.zh-CN.md#前台放进容器)。

## 2. 安装 SDK、创建客户端

```bash
pnpm add @bluepax/cms-client
```

包的版本号与 CMS 一致，请安装与你运行的 CMS 相同的版本（`GET /api/health` 会返回版本号）。它会带上同版本的区块 Schema 包
`@bluepax/cms-blocks`。需要 Node.js 22 或更高版本，也能在支持 Web 标准 API 的边缘运行时里用。

整个进程建一个客户端，放在只有服务端能引用的文件里：

```ts
// src/lib/server/cms.ts
import { createCmsClient, memoryCache } from '@bluepax/cms-client';

export const cache = memoryCache({ maxEntries: 1000 });

export const cms = createCmsClient({
  baseUrl: process.env.BLUEPAX_CMS_URL!, // CMS 的地址，不是前台的
  token: process.env.BLUEPAX_DELIVERY_TOKEN!,
  cache, // 按 ETag 复用响应
  staleIfError: true, // CMS 连不上时返回缓存里的内容
  onStale: ({ url, error }) => console.warn(`[cms] ${error.code}：用缓存回应 ${url}`),
});
```

所有失败都抛出 `CmsError`，用 `isCmsError()` 判断，看它的 `kind`：

```ts
import { isCmsError } from '@bluepax/cms-client';

/** 把 CMS 的错误变成前台的 HTTP 状态。 */
export function statusOf(error: unknown): { status: number; retryAfter?: number } {
  if (!isCmsError(error)) return { status: 500 };
  if (error.kind === 'not_found') return { status: 404 };
  if (error.kind === 'gone') return { status: 410 };
  // CMS 连不上、超时、出错或限速：503，并告诉对方多久后再试。
  if (['network', 'timeout', 'server', 'rate_limited'].includes(error.kind)) {
    return { status: 503, retryAfter: error.retryAfter ?? 30 };
  }
  return { status: 500 }; // unauthorized / forbidden：检查 Token
}
```

> 示例前台：`src/lib/server/cms.ts`、`src/lib/server/content.ts`（`cmsFailure`）。

## 3. 站点信息、语言与导航

`getSite({ locale })` 一次给出整站都要用的东西，每个页面的布局都从它开始：

```ts
import { cms } from './cms.ts';

const site = await cms.getSite({ locale: 'en' }); // 不传 locale 就是主语言

site.name; // 站点名称
site.locale; // 这次响应里文字的语言
site.languages.primary; // 主语言
site.languages.content; // [{ code: 'en', dir: 'ltr' }, { code: 'ar', dir: 'rtl' }]
site.navigation.header; // 顶部菜单：{ label, href, newTab, children }[]
site.navigation.footer; // 页脚菜单
site.branding.logo; // 标志（媒体对象，可能为 null）
site.contact; // { email, phone }
site.frontend.routes; // 路由模板，见第 4 节
site.catalogTypes; // 已启用的目录类型及其地址（catalog 模块）
site.inquiryForm; // 询盘表单的定义，见第 11 节（模块关闭时为 null）
site.tracking; // 追踪设置，见第 12 节（模块关闭时为 null）
site.verification; // 搜索引擎的站点验证标签：[{ name, content }]
site.mediaOrigin; // 媒体文件从哪里分发，写 CSP 时用
```

- **语言**：所有路由模板都以 `{locale}` 开头，所以路径的第一段就是语言。用它调 `getSite`；不是有效语言时接口返回
  `invalid_locale`，这时退回主语言。`<html>` 的 `lang` 与 `dir` 按当前语言设置（`dir: 'rtl'` 是从右到左的文字）。
- **导航**：菜单项的 `href` 已经是这种语言下的地址，直接用；`href` 为 `null` 的是分组标题。指向的内容在这种语言下没有
  发布时，CMS 不会给出这一项。菜单也可以指向“全部文章”“全部分类”这两种列表页（见第 4 节）。
- **语言切换**：`resolveRoute()` 的结果里有 `alternates`，是同一内容在每种已发布语言下的地址，用它做语言切换器。

> 示例前台：`src/routes/+layout.server.ts`、`src/lib/server/content.ts`（`siteFor`）。

### 日期与时间：收到的是 UTC，显示访客的时间

CMS 里所有时间都按 UTC 存储，接口也按 UTC 给出（ISO 8601，例如 `2026-11-25T23:30:00Z`）。站点没有自己的时区：
谁在看，就按谁的钟显示。换算放在浏览器里做，它知道这台设备的时区：

1. **服务端输出 UTC**，写在 `<time datetime="…">` 里，`datetime` 就是接口给的原值。这样每个人拿到的 HTML 都一样，
   可以放进 CDN 缓存，爬虫读到的也是准确时间。
2. **页面加载后由浏览器改写文字**，时区取 `Intl.DateTimeFormat().resolvedOptions().timeZone`：

```ts
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

for (const element of document.querySelectorAll<HTMLTimeElement>('time[datetime]')) {
  element.textContent = new Intl.DateTimeFormat(document.documentElement.lang, {
    dateStyle: 'long',
    timeZone,
  }).format(new Date(element.dateTime));
}
```

- 放进网站自己的一个小脚本文件（`defer`），严格的 Content-Security-Policy 就不用开口子。框架会水合页面的话，要在水合
  **之后**做（`onMount`、`useEffect`），不要在渲染时做：浏览器的首次渲染必须与服务端的 HTML 一致。
- 显示到几点几分的地方，把时区也写出来（`timeZoneName: 'short'`）。
- JSON-LD、sitemap 与 RSS 保持 CMS 给的 UTC，不要换算。
- **不要用 IP 猜时区。** VPN 和移动网络会把访客算到别的地方；按访客渲染的页面不能缓存；拿 IP 去第三方查询，等于把
  访客的地址交给别人。浏览器定位要弹窗征求许可，为一个日期不值得。浏览器自己的时区两样都不需要，而且正是访客自己的钟。

> 示例前台：`static/local-time.js`、`src/lib/components/LocalTime.svelte`。

到 1.3 为止 `GET /site` 有一个 `timezone` 字段，1.4 已删除。还在读它的前台照常工作：读到的是 `undefined`，`Intl` 就按前台
服务器自己的时区显示（容器里多半是 UTC）。`@bluepax/cms-client` 1.4 的类型里也没有这个字段了，类型检查会指出每一处要改的
地方。

## 4. 解析路径：一个路由接住所有地址

前台只需要一个“兜底”路由。访客请求任何路径，都先问 CMS 这是什么：

```ts
import { cms } from './cms.ts';

export async function handle(url: URL): Promise<Response> {
  const route = await cms.resolveRoute(url.pathname);

  if (route.status === 301) {
    // 改过 slug 的旧地址，或 301 表里的一条（可能指向别的网站）。
    return new Response(null, { status: 301, headers: { Location: route.location } });
  }
  if (route.status === 410) return new Response('Gone', { status: 410 }); // 内容已永久删除
  if (route.status !== 200) return new Response('Not found', { status: 404 });

  // route.type 说这是什么，route.slug 与 route.locale 用来取内容。
  switch (route.type) {
    case 'page':
      return render(await cms.getPage(route.slug, { locale: route.locale }));
    case 'post':
      return render(await cms.getPost(route.slug, { locale: route.locale }));
    case 'catalogItem':
      return render(
        await cms.getCatalogItem(route.catalogType!, route.slug, { locale: route.locale }),
      );
    default:
      // 其余类型见下表。不认识的类型（更新的 CMS 才有）一律按 404 处理。
      return new Response('Not found', { status: 404 });
  }
}

declare function render(content: unknown): Response;
```

`resolveRoute()` 总是返回结果、不抛 404；`status` 是 200 / 301 / 410 / 404 之一。

| `route.type`       | 是什么           | 取内容                                                                                 |
| ------------------ | ---------------- | -------------------------------------------------------------------------------------- |
| `page`             | 区块页（含首页） | `getPage(slug, { locale })`                                                            |
| `post`             | 文章             | `getPost(slug, { locale })`                                                            |
| `postList`         | 全部文章         | `getListPage('postList', { locale })` + `listPosts({ locale, page })`                  |
| `postCategoryList` | 全部分类         | `getListPage('postCategoryList', { locale })` + `listPostCategories({ locale, page })` |
| `postCategory`     | 文章分类页       | `listPostCategories({ locale, slug })` + `listPosts({ locale, category: slug })`       |
| `tag`              | 标签页           | `listTags({ locale, slug })` + `listPosts({ locale, tag: slug })`                      |
| `author`           | 作者页           | `getAuthor(slug, { locale })` + `listPosts({ locale, author: slug })`                  |
| `catalogType`      | 目录类型页       | `listCatalogCategories(slug, { locale })`                                              |
| `catalogCategory`  | 品类页           | `listCatalogItems(route.catalogType, { locale, category: slug })`                      |
| `catalogItem`      | 目录项详情页     | `getCatalogItem(route.catalogType, slug, { locale })`                                  |

- 列表都分页：`page` / `pageSize`（默认 20，最多 100），返回 `items` 与 `total`。
- 分了页的列表还要告诉 CMS 正在显示第几页，见下面的“分页的列表”。
- 内容对象上都带着现成的 `path`，链接直接用它。确实要自己拼地址时，用
  `routePath(site.frontend.routes.post, { locale, slug })`。
- 末尾斜杠、大小写这类差异由 CMS 用 301 统一，前台不用自己处理。
- 301 的目标如果是本站路径，记得带上访客原来的查询参数；示例前台的 `redirectTarget()` 是这么做的。

### 分页的列表

对搜索引擎来说，列表的第 2 页是一个独立的页面：它的 canonical、hreflang、`og:url` 与 JSON-LD 都要写 `?page=2`，否则只有这一页
链接到的文章会很晚才被发现，甚至一直不被发现。这些都由 CMS 写好，但正在显示第几页、每页几条只有前台知道。取 `seo` 对象的那次
请求里把两者传上：

```ts
import type { CmsClient } from '@bluepax/cms-client';

const POSTS_PER_PAGE = 10;

export async function blogPage(cms: CmsClient, locale: string, url: URL) {
  const page = Math.max(1, Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1);
  const [list, posts] = await Promise.all([
    cms.getListPage('postList', { locale, listPage: page, listPageSize: POSTS_PER_PAGE }),
    cms.listPosts({ locale, page, pageSize: POSTS_PER_PAGE }),
  ]);
  // 最后一页之后的页不存在。
  if (page > 1 && posts.items.length === 0) return null; // 回 404
  return { seo: list.seo, posts };
}
```

- 接受这两个参数的有：`getListPage`、`getAuthor`、带 `slug` 的 `listPostCategories` 与 `listTags`、`listCatalogCategories`。
  目录里，带 `slug` 时指这个品类的目录项的第几页，不带时指整个类型的目录项的第几页。
- `listPageSize` 要和取列表用的 `pageSize` 相同：CMS 靠它判断哪些语言有这一页，hreflang 只列这些语言。
- 地址是这一页自己的地址加 `?page=N`，第 1 页不带页码。前台的链接里参数名也用 `page`。访客地址里的其他参数（`utm_source` 等）
  不会进入这些地址。
- 目录列表带了筛选或排序时，两个参数都不要传：这样的地址仍指向不带条件的第 1 页。
- 编辑手工填写的 canonical 优先。
- 各页之间用普通的 `<a href>` 链接，爬虫才能跟着走。

### 列表页：全部文章与全部分类

`/{locale}/blog`（全部文章）与 `/{locale}/blog/category`（全部分类）不对应某一条内容，所以 `resolveRoute()` 给出的
`id` 是 `null`、`slug` 是空字符串。`getListPage(type, { locale })` 给出这一页的 `title`、`description`、`path` 与 `seo`
（第 6 节的 `<head>` 照常用它）；列出的内容仍用 `listPosts()` 与 `listPostCategories()` 按页取。

- 标题与描述由编辑在“SEO → 全局默认”按语言填写；标题留空时用“全部文章”“全部分类”（其他语言为英文）。
- 某种语言没有已发布的文章（或没有分类）时，这一页在该语言不存在：返回 404，不进 sitemap，菜单里也没有这一项。
- 地址由“设置 → 前台”的两个模板决定。**前台不做其中某一页时，把它的模板清空**，否则 CMS 会把这个地址写进
  sitemap、llms.txt，访客与搜索引擎打开却是错误页。

> **从 1.1.2 或更早的版本升级 CMS**：两种列表页自动打开，地址按已有的文章与分类模板推出。前台还没有这两页时，
> 升级后先到“设置 → 前台”清空“全部文章”与“全部分类”两个模板，前台做好后再填回。升级 SDK 后，`resolveRoute()` 结果
> 与菜单目标里的 `id` 可能是 `null`，用 TypeScript 的前台可能要补一处判断。

> 示例前台：`src/routes/[...path]/+page.server.ts`、`src/lib/server/content.ts`（`viewOf`）、
> `src/lib/components/PostListView.svelte`、`src/lib/components/CategoryListView.svelte`。

## 5. 渲染内容

### 页面与区块

页面是一串区块：`page.blocks` 里每一项是 `{ id, type, data, html }`。标准区块有 13 种，为每种写一个组件，按 `type` 分发：

```ts
import { knownBlock, type Page } from '@bluepax/cms-client';

export function renderBlocks(page: Page): string {
  return page.blocks
    .map((raw) => {
      const block = knownBlock(raw); // 给 data 加上类型；不认识的类型返回 null
      if (!block) {
        console.warn(`[cms] 不认识的区块类型 ${raw.type}，页面 ${page.path}`);
        return '';
      }
      switch (block.type) {
        case 'hero':
          return `<section class="hero"><h1>${escapeHtml(block.data.title)}</h1></section>`;
        case 'rich-text':
          // html 是 CMS 净化过的安全 HTML，可以直接输出。
          return `<section class="prose">${block.html.body ?? ''}</section>`;
        // …其余 11 种：text-media、cards、steps、stats、logos、category-entry、catalog-list、
        // featured-posts、service-network、latest-posts、contact-cta
        default:
          return '';
      }
    })
    .join('\n');
}

declare function escapeHtml(text: string): string;
```

- **每种区块的 `data` 长什么样**：看 `@bluepax/cms-blocks` 的类型（`BlockData<'hero'>`），或它附带的 JSON Schema 文件；
  所连实例实际提供哪些区块，问 `cms.getBlockSchemas()`。
- **媒体**：区块的 `data` 里只放媒体的 ID，媒体对象在 `page.media[id]` 里：绝对 URL、宽高、`alt` 和各尺寸的衍生图
  （AVIF / WebP），用它们写 `<picture>` 或 `srcset`。
- **富文本**：区块的 `html` 按字段名给出净化过的 HTML；想自己渲染的话，`data` 里有 Tiptap 的 JSON。除了这些 `html`
  字段和 JSON-LD，不要把 CMS 的任何文字当 HTML 输出。
- **区块里的现成数据**：文章类区块带 `posts`，品类入口带 `categories`，目录项列表带 `items`，服务网络带区域与分部，
  Hero 的选型条带 `selector`。CMS 已经把它们解析好放进区块，前台不用再发请求。

### 文章

`getPost()` 给出标题、摘要、封面、作者、分类、标签、发布时间，正文是 `bodyHtml`（安全 HTML），另有 `keyTakeaways`
（要点）与 `relatedItems`（关联的目录项卡片）。列表页用 `listPosts()`，返回的是不含正文的摘要。

### 目录（`catalog` 模块）

- `site.catalogTypes` 列出已启用的目录类型（比如“产品”“案例”）和它们的地址。
- 品类页的筛选表单可以直接用接口的参数名做字段名（`brand`、`spec.<key>`、`spec.<key>.min`、`spec.<key>.max`、`q`、
  `sort`），然后用 `catalogListQuery(url.searchParams)` 把地址里的查询变成接口的查询。这样筛选结果就是一个普通地址，
  不依赖 JavaScript：

```ts
import { catalogListQuery } from '@bluepax/cms-client';
import { cms } from './cms.ts';

export async function categoryPage(url: URL, type: string, category: string, locale: string) {
  const { items, total, filters } = await cms.listCatalogItems(type, {
    ...catalogListQuery(url.searchParams),
    locale,
    category,
    page: 1,
    pageSize: 12,
  });
  // filters：这个品类里用到的品牌与可筛选的规格，用它画筛选表单。
  return { items, total, filters };
}
```

- 地址里带了这个列表没有的筛选项时，接口返回 `400 invalid_query`，前台也回 400 即可。
- 模块关闭时，目录的端点都返回 404，`site.catalogTypes` 为空。

> 示例前台：`src/lib/components/blocks/`（每种区块一个组件）、`src/lib/components/catalog/`。

## 6. `<head>` 与 JSON-LD

每个可路由的内容（页面、文章、分类、标签、作者、目录类型、品类、目录项）都带一个 `seo` 对象。回退规则 CMS 已经全部
算好，前台照着输出就行（列表第 2 页起，按第 4 节“分页的列表”去取）：

```ts
import { jsonLdScript, type Seo } from '@bluepax/cms-client';

export function head(seo: Seo): string {
  return [
    `<title>${escapeHtml(seo.title)}</title>`,
    `<meta name="description" content="${escapeHtml(seo.description)}">`,
    `<link rel="canonical" href="${escapeHtml(seo.canonical)}">`,
    `<meta name="robots" content="${escapeHtml(seo.robots)}">`,
    ...seo.hreflang.map(
      (a) =>
        `<link rel="alternate" hreflang="${escapeHtml(a.hreflang)}" href="${escapeHtml(a.href)}">`,
    ),
    `<meta property="og:type" content="${seo.og.type}">`,
    `<meta property="og:title" content="${escapeHtml(seo.og.title)}">`,
    `<meta property="og:url" content="${escapeHtml(seo.og.url)}">`,
    seo.og.image ? `<meta property="og:image" content="${escapeHtml(seo.og.image.url)}">` : '',
    // jsonLdScript 会转义 <、> 和 &，数据无法提前闭合 <script>。
    jsonLdScript(seo.jsonLd),
  ].join('\n');
}

declare function escapeHtml(text: string): string;
```

另外在每个页面的 `<head>` 里输出 `site.verification` 的每一项：`<meta name="…" content="…">`。

> 示例前台：`src/lib/components/Seo.svelte`。

## 7. sitemap、robots.txt、llms.txt、RSS、404、爬虫访问与 301 命中

这些文件的**数据**由 CMS 给，**文件**由前台在自己的域名上提供：

```ts
import { rssXml, sitemapIndexXml, sitemapXml } from '@bluepax/cms-client';
import { cms } from './cms.ts';

const origin = 'https://www.example.com';

// /sitemap.xml：索引。每一段的地址由你决定，这里是 /sitemaps/post-1.xml。
const index = sitemapIndexXml(
  await cms.getSitemapIndex(),
  (segment) => `${origin}/sitemaps/${segment.type}-${segment.page}.xml`,
);

// /sitemaps/post-1.xml：一段，最多 5000 个地址，带各语言的 hreflang。
const segment = sitemapXml(await cms.getSitemapSegment('post', { page: 1 }));
// “全部文章”与“全部分类”在 page 这一类里，没有单独的一段。

// /robots.txt 与 /llms.txt：CMS 给出写好的全文。
const robots = (await cms.getRobots()).text;
const llms = (await cms.getLlms()).text;

// /en/feed.xml：一种语言最新的 20 篇文章。
const feed = rssXml(await cms.getFeed({ locale: 'en' }), { selfUrl: `${origin}/en/feed.xml` });
```

这几个文件可以缓存几分钟（示例前台是 5 分钟）。

**上报 404**：前台回了 404 的地址报给 CMS，管理员就能在后台的 404 日志里看到，并据此补 301。Token 需要 `events:write`
范围；每个 Token 每分钟最多 120 次 Event 请求，所以要攒起来成批发（一次最多 100 条）：

```ts
import { cms } from './cms.ts';

await cms.reportEvents([
  { type: 'not_found', path: '/en/old-page', referrer: null, userAgent: 'Mozilla/5.0 …' },
]);
```

上报是尽力而为的事：失败了就丢掉，不要影响页面。404 不保存 IP。

**上报爬虫访问与 301 命中（CMS 1.1 起）**：`insights` 模块开启时，看板会显示哪些 AI 爬虫与搜索引擎在抓取站点、哪些
301 规则还在被命中。CMS 看不到前台收到的请求，所以由前台随同一批事件上报：

```ts
import { crawlerVisitEvent, createCrawlerMatcher, redirectHitEvent } from '@bluepax/cms-client';

const crawlers = createCrawlerMatcher(cms); // 每个进程建一次；每小时读一次 GET /seo/crawlers

// 答完一个页面请求之后，不要让响应等它：
const userAgent = request.headers.get('user-agent');
if (userAgent && (await crawlers.match(userAgent))) {
  queue(crawlerVisitEvent({ path: url.pathname + url.search, status, userAgent, ip }));
}
// 按 resolveRoute() 的结果回了 301 之后：
if (await crawlers.reporting()) queue(redirectHitEvent({ path: url.pathname }));
```

- 普通访客、模块关闭时、CMS 早于 1.1 时，`match` 都返回 `null`，这时什么都不发。它不会抛错。
- `ip` 是按第 13 节取得的访客地址。CMS 用它核验爬虫（官方公布的地址段或反向 DNS），伪造 UA 的请求计入“未核验”。
  地址只保留 30 天、只有管理员能看；按天的计数里没有地址。
- 统计的是到达前台服务器的请求。CDN 若缓存了 HTML，命中缓存的抓取不计入。
- 只统计 CMS 重定向表里的条目的命中，别的路径忽略。
- 按 `resolveRoute()` 的结果上报命中，不要按自己响应的状态码判断。站内跳转时单独取数据的框架（SvelteKit 的
  `__data.json`）会把跳转放在一个 200 的回答里交给浏览器，而访客点到站内旧链接恰恰是最该统计的那种命中。

> 示例前台：`src/routes/sitemap.xml/`、`src/routes/sitemaps/[file]/`、`src/routes/robots.txt/`、`src/routes/llms.txt/`、
> `src/routes/[locale]/feed.xml/`、`src/lib/server/event-reports.ts`（攒批）、`src/lib/server/cms.ts`（`reportVisit`）、
> `src/hooks.server.ts`。

## 8. 缓存与 Webhook

缓存有两层，各管各的：

**SDK 的响应缓存**（第 2 节的 `cache`）。CMS 的每个响应都带 `ETag`；有缓存时 SDK 用条件请求去问，内容没变就只收到一个
很小的 304，正文用缓存里的。加上 `staleIfError: true`，CMS 连不上时已经缓存过的页面照常能渲染；没缓存过的返回 503 并带
`Retry-After`。多个前台实例想共用缓存，自己实现 `ResponseCache` 接口（`get` / `set` / `delete`，可以是异步的，比如 Redis）。

**你自己的页面缓存**（CDN、框架的 ISR、静态生成）。这一层靠 Webhook 知道何时刷新。在“接入与 API”登记接收地址后，内容
发布、下线、删除、改地址，或站点设置、导航、301 表、目录、区域发生变化时，CMS 会 POST 一个签名的 JSON 过来，里面写着
**受影响的前台路径**：

```ts
import { verifyWebhook } from '@bluepax/cms-client';

// POST /api/bluepax-webhook
export async function POST(request: Request): Promise<Response> {
  // 传原始请求：验签用的是收到的原文，解析后再序列化的 body 过不了。
  const result = await verifyWebhook(request, { secret: process.env.BLUEPAX_WEBHOOK_SECRET! });
  if (!result.ok) return new Response(result.reason, { status: result.status }); // 400 / 401
  if (result.duplicate) return new Response(null, { status: 204 }); // 处理过了

  const { event, paths, allPaths } = result.payload;
  try {
    if (event !== 'webhook.test') {
      // allPaths 为 true 时整站刷新，否则只刷新 paths 里的路径。
      await purge(allPaths ? 'everything' : paths);
    }
  } catch (error) {
    await result.release(); // 忘掉这个投递 ID，CMS 重试时会再处理一次
    throw error;
  }
  return new Response(null, { status: 204 });
}

declare function purge(what: 'everything' | readonly string[]): Promise<void>;
```

`verifyWebhook()` 替你做三件事：用常量时间比较签名、拒收时间戳相差超过 5 分钟的请求、24 小时内按投递 ID 去重。

- 事件有 `content.published`、`content.unpublished`、`content.deleted`、`content.slug_changed`、`site.updated`、
  `redirects.updated`、`catalog.updated`、`regions.updated`、`media.replaced`、`media.processed`、`media.origin_changed`、
  `webhook.test`。大多数前台不用区分事件，只看 `paths` 与 `allPaths`。
- 不认识的事件也回 2xx。回 `410` 表示“别再重试了”；其他非 2xx 和超时（10 秒），CMS 会按指数退避重试，最多 8 次。
- 多个前台实例时，去重记录要放在共用的地方：传 `store`，它的 `claim(id, ttlSeconds)` 必须是原子的（比如 Redis 的
  `SET key 1 NX EX <秒数>`）。
- 页面被 CDN 缓存时，在 `purge` 里调 CDN 的清除接口；用框架的按需重新生成时，调框架的对应函数。
- 后台“接入与 API”里可以发测试事件（`webhook.test`），并能看到每次投递的结果。

> 示例前台：`src/routes/api/bluepax-webhook/+server.ts`、`src/lib/server/webhook-cache.ts`（记录每个页面用了哪些响应，
> 收到 Webhook 时只丢掉对应的缓存）。

## 9. 预览

编辑在后台点“预览”，会打开前台的 `/preview?token=…`（链接 1 小时内有效），看到还没发布的工作副本。前台要提供这个路由：

```ts
import { isCmsError, verifyPreviewToken } from '@bluepax/cms-client';
import { cms } from './cms.ts';

// GET /preview?token=…
export async function preview(url: URL): Promise<Response> {
  const token = url.searchParams.get('token');
  if (!token) return new Response('Missing preview token', { status: 400 });

  // 可选：先在本地用预览密钥校验一遍，省一次请求。CMS 无论如何都会再校验。
  const check = await verifyPreviewToken(process.env.BLUEPAX_PREVIEW_SECRET!, token);
  if (!check.ok) return new Response('Invalid or expired preview link', { status: 403 });

  try {
    const result = await cms.getPreview(token); // 从不缓存
    const content =
      result.type === 'page' ? result.page : result.type === 'post' ? result.post : result.item;
    return render(content, {
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
    });
  } catch (error) {
    if (isCmsError(error) && ['preview_expired', 'preview_invalid'].includes(error.code)) {
      return new Response('Invalid or expired preview link', { status: 403 });
    }
    throw error;
  }
}

declare function render(content: unknown, headers: Record<string, string>): Response;
```

预览页必须 `Cache-Control: no-store`、`noindex`，并且不输出追踪代码：它是给编辑看的，不是给访客和搜索引擎的。

> 示例前台：`src/routes/preview/+page.server.ts`。

## 10. 站内搜索

```ts
import { snippetParts } from '@bluepax/cms-client';
import { cms } from './cms.ts';

const { items, total } = await cms.search({
  q: 'release notes',
  locale: 'en',
  page: 1,
  pageSize: 10,
});

for (const hit of items) {
  hit.type; // page、post、postCategory、tag、author、catalogCategory、catalogItem
  hit.path; // 结果的地址
  hit.title;
  // 摘要里命中的词：按片段输出，命中的包进 <mark>。不要把 snippet 当 HTML。
  for (const part of snippetParts(hit.snippet, hit.highlights)) {
    part.match; // true 表示命中的词
    part.text;
  }
}
```

- 搜的是这种语言下已发布的内容，要求匹配 `q` 里的每个词；不分大小写和变音符号，中日韩文字按两个字一段匹配。
- `q` 最长 200 个字符、最多 10 个词（常量 `SEARCH_MAX_LENGTH`、`SEARCH_MAX_TERMS`），超过返回 `400 query_too_long`。
- 搜索有单独的限速：每个 Token 每分钟 600 次。结果不进 SDK 的缓存。
- 结果页要 `noindex`，并且 `Cache-Control: private, no-store`。

> 示例前台：`src/routes/search/`。

## 11. 询盘表单（`inquiries` 模块）

流程是：浏览器把表单提交给**你的服务端**，服务端加上访客的 IP、带着表单 Key 转给 CMS。表单 Key 不进浏览器。

表单长什么样由后台定义，经 `site.inquiryForm` 给出：`fields`（按顺序的字段，带这种语言下的标签、选项与限制）、`schema`
（JSON Schema）、`version`，以及配置了 Turnstile 时的 `turnstileSiteKey`。按 `fields` 画表单，输入框的 `name` 用字段名
（`email`、`message`、`fields.<key>`；日期范围是 `.from` 与 `.to`）。

```ts
import {
  createInquiryClient,
  inquiryMayHaveArrived,
  readInquiryValues,
  validateInquiry,
} from '@bluepax/cms-client';
import { cms } from './cms.ts';
import { visitorAddress } from './visitor.ts'; // 第 13 节

const inquiries = createInquiryClient({
  baseUrl: process.env.BLUEPAX_CMS_URL!,
  formKey: process.env.BLUEPAX_FORM_KEY!,
});

// POST /inquiry
export async function submit(request: Request, peerAddress: string, locale: string) {
  const data = await request.formData();
  const text = (name: string) => String(data.get(name) ?? '');

  const { inquiryForm } = await cms.getSite({ locale });
  if (!inquiryForm) return { status: 404 as const }; // 模块已关闭

  const values = readInquiryValues(inquiryForm, data);
  // 先在本地校验一遍，省一次往返；CMS 会再校验。
  const errors = validateInquiry(inquiryForm.schema, values);
  if (errors.length > 0) return { status: 422 as const, errors };

  try {
    const result = await inquiries.submit(
      {
        submissionId: text('submissionId'), // 每张表单一个随机 UUID，见下
        formVersion: text('formVersion'), // 访客看到的那一版表单
        locale,
        values,
        sourceUrl: request.headers.get('referer') ?? request.url,
        honeypot: text('leave-empty'), // 访客看不见的输入框，只有机器人会填
        turnstileToken: text('cf-turnstile-response') || null,
      },
      {
        ip: (await visitorAddress(peerAddress, request)) ?? '',
        userAgent: request.headers.get('user-agent'),
      },
    );
    // received：已收到。invalid：result.errors 里每条有 field 与 code。
    // outdated：表单改过了，重新读 getSite() 让访客重填。unverified：Turnstile 没通过，重新显示。
    return result;
  } catch (error) {
    // 只有确定没存进去时才能说“没发出去”；否则请访客原样再发一次。
    return { status: 'error' as const, maybeArrived: inquiryMayHaveArrived(error) };
  }
}
```

要注意的几点：

- **让访客可以放心重发。** 每次渲染表单时放一个随机 UUID 进隐藏字段 `submissionId`，出错后重新显示表单时保持不变。
  内容相同、编号相同的提交，CMS 只存一份、只通知一次。
- **蜜罐字段的名字不能像个人信息。** 不要叫 `website`、`url`、`company`：浏览器和密码管理器会自动填它，真询盘就成了
  垃圾。示例前台用 `leave-empty`，并加上 `autocomplete="off"`、`tabindex="-1"` 等属性。
- **`ip` 必须是访客的地址**，按第 13 节的办法取。把前台服务器自己的地址传过去，所有访客会共用一个限速额度（默认每个
  IP 每 10 分钟 5 次），Turnstile 的校验也会出错。没有有效 IP 的提交，CMS 返回 400。
- **Turnstile**：`inquiryForm.turnstileSiteKey` 有值时显示 Cloudflare 的验证组件，并在 CSP 里放行
  `https://challenges.cloudflare.com`。组件的语言要跟着页面走，不要跟着浏览器：示例前台 `src/lib/inquiry.ts` 的
  `turnstileLanguage(locale)` 把内容语言换成 Turnstile 认识的代码（它不支持的语言用 `auto`），放进组件的
  `data-language`。
- **业务类型**：表单可以按业务类型显示不同的字段，`inquiryFieldsFor(form, businessType)` 给出某个类型下的字段。
- **询盘是关于什么的**：从目录项或分部点进来的表单，提交时带上 `catalogItemId` 或 `officeId`。

### 归因：访客从哪里来

询盘可以带上访客第一次来访时的来源（UTM 参数、落地页、来源网站）和最近一次广告点击的 ID。SDK 负责解析和编码，
前台负责把它存在自己的 Cookie 里：

```ts
import {
  ATTRIBUTION_DAYS,
  readAttribution,
  updateAttribution,
  writeAttribution,
} from '@bluepax/cms-client';

// 每个页面请求：
export function noteVisit(cookieValue: string | undefined, url: URL, referrer: string | null) {
  const previous = readAttribution(cookieValue);
  const next = updateAttribution(previous, { url, referrer });
  if (!next || next === previous) return null; // 没变化，不用写 Cookie
  return {
    value: writeAttribution(next), // 已做 URL 编码，长度保证放得进 Cookie
    maxAge: ATTRIBUTION_DAYS * 24 * 60 * 60, // 90 天
  };
}

// 提交询盘时，把 readAttribution(cookieValue) 作为 attribution 传给 inquiries.submit()。
```

Cookie 设成第一方、`HttpOnly`。设置了这个 Cookie 的响应要 `Cache-Control: private, no-store`，否则 CDN 会把一个访客的
Cookie 发给别人；也不要让 CDN 缓存访客落地的第一个页面而绕过你的服务端，那样来源就丢了。法律要求先征得同意的地方，
同意之后再调用。

> 示例前台：`src/routes/inquiry/`、`src/lib/server/inquiry.ts`、`src/lib/inquiry.ts`、
> `src/lib/components/InquiryForm.svelte`。

## 12. 追踪代码（`tracking` 模块）

管理员在后台“追踪”里填 Google Tag Manager 的容器 ID、自定义代码和要开启的转化事件。CMS 只负责保存，**输出是前台的事**。
`site.tracking`（模块关闭时为 `null`）里有：

| 字段             | 内容                                                                  | 前台怎么做                                                                 |
| ---------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `gtmContainerId` | GTM 容器 ID，或 `null`                                                | 有值时在 `<head>` 输出 GTM 的加载代码，`<body>` 开头输出 `<noscript>` 那段 |
| `headCode`       | 自定义的 head 代码                                                    | 原样输出在 `</head>` 之前                                                  |
| `bodyCode`       | 自定义的 body 代码                                                    | 原样输出在 `<body>` 之后                                                   |
| `events`         | 开启的转化事件，如 `im_click`、`phone_click`、`email_click`、`search` | 只为这些事件往 `dataLayer` 推数据                                          |
| `cspDomains`     | 要在 CSP 里放行的来源（`https://host`）                               | 加进 `script-src`、`img-src`、`connect-src`、`frame-src`                   |

- 自定义代码是管理员写的，CMS 不净化，前台也照原样输出：这个功能本来就是让管理员能在每个页面上运行脚本。
- 有 CSP 的话，每个响应生成一个随机的 nonce，放进 `script-src`，并加到 GTM 代码和自定义代码的每个 `<script>` 标签上。
- 没有 GTM 也没有自定义代码时，`cspDomains` 照样要放行。网站前面的代理可能自己往页面里加脚本，例如 Cloudflare Web
  Analytics：没填 `static.cloudflareinsights.com` 就会被拦下。
- 预览页不输出追踪代码，也不放行这些域名：预览地址里带着令牌，会被统计服务记下来。
- **地区提示**：GTM 的脚本从 Google 的域名加载。访客主要在无法访问 Google 的国家或地区时，GTM 加载不出来，还可能拖慢
  页面；这种站点不要设置 GTM，改用当地可访问的统计服务，把它的代码放进自定义代码。后台的追踪设置页上有同样的提示。

> 示例前台：`src/lib/server/tracking.ts`、`src/hooks.server.ts`（CSP 与 nonce）、`static/tracking.js`（转化事件）。

## 13. 访客的真实地址

提交询盘时必须把访客的 IP 告诉 CMS。前台前面可能有 Cloudflare，也可能没有；SDK 用一个函数处理两种情况，规则和 CMS
自己用的完全一样：

- 请求的来源地址属于 **Cloudflare 官方地址段**时，访客是 `CF-Connecting-IP` 里的地址；
- 否则访客就是来源地址本身，请求里自带的 `CF-Connecting-IP` 不被采信（直接连过来的人可以随便写这个头）。

```ts
// src/lib/server/visitor.ts
import { createClientAddressResolver } from '@bluepax/cms-client';
import { cms } from './cms.ts';

// 每个进程建一次。地址段经 cms.getNetwork() 从 CMS 取（CMS 每天从 Cloudflare 官方接口更新），保留 1 小时。
const resolveVisitor = createClientAddressResolver(cms);

/** peerAddress：服务器知道的“这个请求从哪里来”。 */
export async function visitorAddress(peerAddress: string, request: Request) {
  const { address } = await resolveVisitor({ address: peerAddress, headers: request.headers });
  return address; // 访客的地址；服务器什么地址都不知道时为 null
}
```

`peerAddress` 传什么，看前台是怎么部署的：

| 前台前面有什么                                   | `peerAddress` 传什么                                                                                    |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| 什么都没有，或只有 Cloudflare                    | 连接的对端地址（Node.js 的 `socket.remoteAddress`，SvelteKit 的 `getClientAddress()`）                  |
| 网关（例如 Caddy），前面有没有 Cloudflare 都一样 | 网关写在 `X-Forwarded-For` 里的那一个地址（SvelteKit：`ADDRESS_HEADER=X-Forwarded-For`、`XFF_DEPTH=1`） |

**不要**直接把请求头里的 `CF-Connecting-IP` 当访客地址传过去：那正是这个函数要防的事。

几个相关的函数：

- `createClientAddressResolver(cms)`：上面用的。CMS 连不上，或者是还没有 `GET /network` 的旧版本时，沿用上次取到的
  地址段，最初是随 SDK 内置的一份（`CLOUDFLARE_RANGES`）。它不会抛错。
- `resolveClientAddress({ address, headers, ranges? })`：同一条规则，同步的、不发请求；不传 `ranges` 就用内置的一份。
  不想依赖 CMS 时用它。
- `cms.getNetwork()`：直接读 `GET /network`，返回 `cloudflare.ranges`（CIDR 列表）、`source`（`official` 或 `builtin`）
  与 `updatedAt`。想自己缓存地址段，或给别的系统用时用它；配合 `parseRanges()` 与 `addressInRanges()`。
- 返回的地址写法统一：`::ffff:192.0.2.1` 会写成 `192.0.2.1`。

> 示例前台：`src/lib/server/cms.ts`（`visitorAddress`）、`.env.example`（`ADDRESS_HEADER` 的说明）。

## 上线前检查

- [ ] 浏览器里（页面源码、网络请求、打包后的 JS）找不到 Token、表单 Key 和各个密钥。
- [ ] 随便编一个不存在的地址，返回 404；删掉一条已发布的内容，旧地址返回 410；改一次 slug，旧地址 301 到新地址。
- [ ] 在后台发布一处修改，前台对应的页面随即更新（Webhook 生效）；后台的投递记录（选“全部”）里是成功。
- [ ] `/sitemap.xml`、`/robots.txt` 打得开；`robots.txt` 里指向的 sitemap 地址是前台的域名。
- [ ] 预览页与搜索结果页带 `noindex`，响应头里是 `no-store`。
- [ ] 列表第 2 页的 canonical、hreflang、`og:url` 以 `?page=2` 结尾；最后一页之后的页返回 404。
- [ ] 停掉 CMS：访问过的页面仍然打得开，没访问过的返回 503 和 `Retry-After`。
- [ ] 有询盘表单时：提交一条，后台记录的访客 IP 是你自己的公网 IP，而不是前台服务器或 Cloudflare 的地址。
- [ ] 每种内容语言各看一遍，从右到左的语言方向正确。

## 接着读

- [SDK 说明](../packages/cms-client/README.zh-CN.md)：每个方法、每种错误与全部辅助函数。
- [`examples/minimal-site`](../examples/minimal-site/README.zh-CN.md)：把本文所有步骤都做了的最小前台，可以直接拿来改。
- [部署说明](../deploy/README.zh-CN.md)：CMS 一侧的网关、询盘、邮件与 R2 设置。
- [设计规范](spec/README.md)第 15–20 章：接口的全部规则；第 25 章：各项默认值与限速。
