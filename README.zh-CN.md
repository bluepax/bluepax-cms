# BluePax CMS

[English](README.md) | 简体中文

开源的通用 Headless CMS，面向企业官网与博客。只提供管理界面与接口，不渲染任何公开页面：
每个站点自行实现前台，通过带版本号的 Delivery API、Webhook、预览 Token 与区块 JSON Schema
与 CMS 对接。

- **Docker 镜像：** `ghcr.io/bluepax/bluepax-cms`，发布在 GitHub Container Registry。
- **npm 包，发布在 npmjs：** 类型化 Delivery API 客户端
  [`@bluepax/cms-client`](https://www.npmjs.com/package/@bluepax/cms-client) 与区块、富文本 Schema 包
  [`@bluepax/cms-blocks`](https://www.npmjs.com/package/@bluepax/cms-blocks)。两个包都是公开的，安装不需要令牌。

> **状态：** beta，持续开发中。首个 beta 为 `1.0.0-beta.34`（代号 swift）；1.0.0 之前镜像与 npm 包都以 `beta` 标签发布。

## 特性

- 一个站点一个实例：独立的数据库、域名、存储与账号；不做多租户。
- 企业与博客两种预设，同一套代码；可选模块可逐项开关。
- 结构化内容 + 由 13 种标准区块拼装的页面。
- 多语言内容（BCP 47 语言代码，支持 RTL）；管理界面支持中文与英文。
- 默认本地存储，可选接入 Cloudflare R2 作镜像与分发。
- 每日数据库备份，可选加密后复制到私有的 R2 桶。
- SvelteKit + Node.js + PostgreSQL，以容器形式通过 docker compose 部署，不使用 Redis。

## 快速开始

需要带 compose 插件的 Docker。在一个空目录中取得 compose 文件与设置：

```bash
curl -fsSLO https://raw.githubusercontent.com/bluepax/bluepax-cms/main/deploy/docker-compose.yml
curl -fsSL -o .env https://raw.githubusercontent.com/bluepax/bluepax-cms/main/deploy/.env.example
```

在 `.env` 中填写 `ORIGIN`（CMS 的公开地址，本机试用可填 `http://localhost:3001`）与四个密钥，每个旁边都写了生成命令。
然后一条命令启动实例：

```bash
docker compose up -d
```

打开 `ORIGIN`，用 `BLUEPAX_INSTALL_TOKEN` 完成初始化向导。网关（HTTPS）、升级、备份与全部设置见
[部署说明](deploy/README.zh-CN.md)。

## 前台接入

前台从 npmjs 安装类型化 SDK `@bluepax/cms-client`（它会带上区块 Schema 包 `@bluepax/cms-blocks`），
或按 OpenAPI 文档生成客户端。安装不需要令牌或 `.npmrc`。请安装与你运行的 CMS 相同的版本；1.0.0 之前，
`@beta` 即最新的 beta：

```bash
pnpm add @bluepax/cms-client@beta
```

详见 [SDK 说明](packages/cms-client/README.zh-CN.md)、只依赖它的[最小 SvelteKit 示例前台](examples/minimal-site/README.zh-CN.md)
与[设计规范](docs/spec/README.md)第 15–20 章。

## 文档

- [设计规范](docs/spec/README.md)：唯一实现依据。
- [架构决策记录](docs/adr/README.md)：实现中对规范的解释与偏离。
- [贡献指南](CONTRIBUTING.md)（英文）：开发环境、分支与提交规范。
- [安全策略](SECURITY.md)（英文）

## 许可

[MIT](LICENSE)
