# BluePax CMS

[English](README.md) | 简体中文

开源（MIT）的通用 Headless CMS，面向企业官网与博客。只提供管理界面与接口，不渲染任何公开页面：
每个站点自行实现前台，通过带版本号的 Delivery API、Webhook、预览链接与类型化 SDK 与 CMS 对接。

- **Docker 镜像：** `ghcr.io/bluepax/bluepax-cms`，发布在 GitHub Container Registry。
- **npm 包，发布在 npmjs：** 前台用的类型化 SDK
  [`@bluepax/cms-client`](https://www.npmjs.com/package/@bluepax/cms-client) 与标准区块、富文本的 Schema 包
  [`@bluepax/cms-blocks`](https://www.npmjs.com/package/@bluepax/cms-blocks)。两个包都是公开的，安装不需要令牌。
- **当前版本：** 1.x（代号 swift）。镜像与两个包用同一个版本号，变更见[更新日志](CHANGELOG.md)（英文）。

## 特性

- 一个站点一个实例：独立的数据库、域名、存储与账号；不做多租户。
- 企业与博客两种预设，同一套代码；可选模块可逐项开关。
- 区块页（13 种标准区块）、文章、可选的产品目录（规格与筛选）、区域与分部，以及带邮件通知和群机器人推送的询盘表单。
- 工作副本、审核、定时发布、版本与回滚、带签名的预览链接。
- 多语言内容（BCP 47 语言代码，支持 RTL）；管理界面支持中文与英文。
- 给前台的 SEO 数据：带 JSON-LD 的 `seo` 对象、sitemap、robots.txt、llms.txt、RSS、自动 301 与 410、404 日志；
  站内搜索直接用 PostgreSQL。
- Webhook 会写明受影响的前台路径，前台只刷新这些页面。
- 可选的数据看板（1.1 起）：SEO、GEO 两个页签（管理员另有“设置”页签）——内容体检、技术健康、Search Console 的
  搜索表现与收录状态、GA4 的流量与转化、AI 爬虫访问、AI 引荐流量、AI 搜索里的引用监测。Google 的数据每天同步到
  本地，引用监测默认每周运行一次，爬虫访问由前台随时上报；看板只读本地数据。
- 可选的 AI 写作与翻译（1.3 起）：接入自己的模型供应商（OpenAI 兼容接口或 Anthropic 接口），按品牌事实库起草文章，
  把文章、页面与目录项译成其他语言；草稿里没有依据的数值与标准编号会标出来提醒核对。AI 写入的内容一律是草稿，
  审核后才能发布，没有自动发布。
- 默认本地存储，可选接入 Cloudflare R2 作镜像与分发。
- 每日数据库备份，可选加密后复制到私有的 R2 桶。
- SvelteKit + Node.js + PostgreSQL，一个容器镜像，用 docker compose 部署，不使用 Redis。

## 界面截图

企业预设下的管理界面，以及示例前台。图中内容都是虚构的演示数据；看板的数字来自本地的
模拟数据源，不是真实的 Google 或 AI 引擎数据；AI 草稿与译文由本地的模拟模型给出，不是真实
供应商的输出。

|                                                                                                            |                                                                                                            |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| ![后台首页：定时发布、近期发布，以及搜索摘要、转化摘要与热门文章三张卡片](docs/images/zh-CN/dashboard.png) | ![页面编辑器：左边是页面的区块，右边是 SEO 面板](docs/images/zh-CN/page-editor.png)                        |
| **仪表盘**：待审草稿、新询盘、定时发布、近期发布，以及看板的搜索摘要、转化摘要与热门文章。                 | **区块页**：页面由一组区块组成，按语言编辑，旁边是 SEO 面板。                                              |
| ![目录：目录项的型号、状态、品类与语言](docs/images/zh-CN/catalog.png)                                     | ![询盘列表：业务类型、状态与负责人](docs/images/zh-CN/inquiries.png)                                       |
| **目录**（可选模块）：目录项、品类、规格与筛选。                                                           | **询盘**（可选模块）：表单提交、归属规则、统计与 CSV 导出。                                                |
| ![看板的 SEO 页签：搜索表现的点击、展示、点击率与平均排名](docs/images/zh-CN/insights-seo.png)             | ![看板的 GEO 页签：各家 AI 爬虫的访问次数，已核验与未核验分开](docs/images/zh-CN/insights-geo.png)         |
| **看板 · SEO**（可选模块）：搜索表现、机会词、收录状态、流量与转化、内容体检、技术健康。                   | **看板 · GEO**：AI 爬虫访问、AI 引荐流量、引用监测、内容就绪度。                                           |
| ![文章编辑页：AI 草稿的正文里标出的待核对数值，以及下面的核对清单](docs/images/zh-CN/ai-writing.png)       | ![页面编辑页：AI 译文的审核提示，以及译文里原文没有的数值与标准编号](docs/images/zh-CN/ai-translation.png) |
| **AI 写作**（可选模块）：按简报起草文章；没有依据的数值与标准编号会标出来，审核后才能发布。                | **AI 翻译**：文章、页面与目录项的译文草稿，同样要人审核后才能发布。                                        |
| ![媒体库：上传、文件夹与演示站点的图片](docs/images/zh-CN/media-library.png)                               | ![示例前台的首页，用上面的内容渲染](docs/images/zh-CN/frontend.png)                                        |
| **媒体库**：文件夹、自动生成 AVIF 与 WebP 衍生图，可选接入 R2。                                            | **你的前台**：这里是[最小示例前台](examples/minimal-site/README.zh-CN.md)，渲染的就是上面这些内容。        |

## 系统构成

```mermaid
flowchart LR
  visitor([访客]) --> frontend[你的前台<br/>服务端渲染]
  editor([编辑 / 管理员]) --> web
  subgraph cms[cms 容器（一个镜像）]
    web[管理界面与接口] --- worker[worker<br/>pg-boss 队列]
  end
  frontend -- "Delivery Token / 表单 Key" --> web
  worker -- "Webhook（HMAC 签名）" --> frontend
  cms --- pg[(PostgreSQL)]
  cms --- uploads[(uploads 卷)]
  worker -.-> r2[(可选：Cloudflare R2)]
```

- **CMS** 是一个 SvelteKit 应用，一个进程里有两种角色：`web`（管理界面与接口）和 `worker`（后台任务，队列就放在
  PostgreSQL 里）。
- **前台**由你实现。它只在服务端调用 CMS：把访客请求的路径交给 CMS 解析，再渲染内容；内容有变化时 CMS 用 Webhook 通知它。
- **接口**：Delivery（已发布内容）、Preview（工作副本）、Event（上报 404、爬虫访问与 301 命中）、Inquiry（提交询盘）与 Management（系统状态，
  以及给内部系统只读的内容），全部用 OpenAPI 3.1 描述。

各部分的说明见[架构说明](docs/architecture.zh-CN.md)。

## 项目结构

| 路径                    | 内容                                                             |
| ----------------------- | ---------------------------------------------------------------- |
| `apps/cms`              | CMS 本体：管理界面、全部接口与 worker（SvelteKit，adapter-node） |
| `packages/cms-client`   | 对外发布：前台与 Management API 用的类型化 SDK                   |
| `packages/cms-blocks`   | 对外发布：区块与富文本的 Zod schema、类型与 JSON Schema          |
| `packages/core`         | 模块表、模块清单与注册表                                         |
| `packages/db`           | 数据库表结构、按模块分开的迁移、备份、检索查询                   |
| `packages/jobs`         | 任务队列（pg-boss）                                              |
| `packages/storage`      | 存储驱动：本地与 Cloudflare R2                                   |
| `packages/presets`      | 企业 / 博客预设、实例配置文件的格式、各项默认值                  |
| `examples/minimal-site` | 只依赖 SDK 的最小 SvelteKit 前台，接入的参考实现                 |
| `examples/config`       | 实例配置文件示例                                                 |
| `deploy`                | Dockerfile、docker compose 文件、设置项、网关示例、部署说明      |
| `docs`                  | 架构说明、前台接入指南、设计规范、决策记录、验收记录             |
| `e2e`                   | Playwright 端到端测试                                            |

## 快速开始

CMS、数据库与负责 HTTPS 的网关都是 Docker 容器，这也是唯一支持的部署方式。在服务器上安装，照
[部署说明的“快速开始”](deploy/README.zh-CN.md#快速开始)做：建共用网络、启动 CMS、启动 Caddy 网关、打开初始化向导；升级、
备份与全部设置也在那里。

想先在自己电脑上看看，需要带 compose 插件的 Docker。在一个空目录中取得 compose 文件与设置：

```bash
curl -fsSLO https://raw.githubusercontent.com/bluepax/bluepax-cms/main/deploy/docker-compose.yml
curl -fsSLO https://raw.githubusercontent.com/bluepax/bluepax-cms/main/deploy/docker-compose.local.yml
curl -fsSL -o .env https://raw.githubusercontent.com/bluepax/bluepax-cms/main/deploy/.env.example
```

打开 `.env`，填写四个密钥（每个旁边都写了生成命令），并去掉 `COMPOSE_FILE` 与 `ORIGIN=http://localhost:3001` 两行前面的
`# `。然后启动：

```bash
docker compose up -d
```

打开 `http://localhost:3001`，用 `BLUEPAX_INSTALL_TOKEN` 完成初始化向导。

## 前台接入

1. 在后台“接入与 API”填写前台基础 URL，签发 Delivery Token。
2. 在前台安装 SDK，版本与你运行的 CMS 相同：

   ```bash
   pnpm add @bluepax/cms-client
   ```

3. 在服务端创建客户端，读站点设置，把每个路径交给 CMS 解析：

   ```ts
   import { createCmsClient } from '@bluepax/cms-client';

   const cms = createCmsClient({
     baseUrl: 'https://cms.example.com',
     token: process.env.BLUEPAX_DELIVERY_TOKEN!,
   });

   const site = await cms.getSite({ locale: 'en' });
   const route = await cms.resolveRoute('/en/blog/hello');
   if (route.status === 200 && route.type === 'post') {
     const post = await cms.getPost(route.slug, { locale: route.locale });
   }
   ```

[前台接入指南](docs/frontend-integration.zh-CN.md)讲了每一步：渲染区块、`<head>` 与 JSON-LD、sitemap 与 robots.txt、
缓存与 Webhook、预览、搜索、询盘表单、追踪代码和访客真实地址。[最小 SvelteKit 示例前台](examples/minimal-site/README.zh-CN.md)
只用 SDK 把这些都做了一遍。其他技术栈按 OpenAPI 文档生成客户端（`GET /api/delivery/v1/openapi.json`）。

## 文档

- [架构说明](docs/architecture.zh-CN.md)：系统由哪些部分组成、怎么配合。
- [前台接入指南](docs/frontend-integration.zh-CN.md)：一步步把站点接上来。
- [部署说明](deploy/README.zh-CN.md)：网关、升级、备份、R2、邮件、询盘、看板的数据源。
- [AI 写作与翻译使用说明](docs/ai.zh-CN.md)：接入供应商、事实库与提示词、写作、翻译与各项限制。
- SDK：[`@bluepax/cms-client`](packages/cms-client/README.zh-CN.md) 与
  [`@bluepax/cms-blocks`](packages/cms-blocks/README.zh-CN.md)。
- [设计规范](docs/spec/README.md)：唯一实现依据。
- [架构决策记录](docs/adr/README.md)：实现中对规范的解释、偏离与原因。
- [更新日志](CHANGELOG.md)（英文）
- [贡献指南](CONTRIBUTING.zh-CN.md)：开发环境、分支与提交规范。
- [安全策略](SECURITY.zh-CN.md)
- [行为准则](CODE_OF_CONDUCT.zh-CN.md)

## 许可

[MIT](LICENSE)
