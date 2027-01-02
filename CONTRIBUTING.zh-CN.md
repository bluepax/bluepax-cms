# 参与贡献 BluePax CMS

[English](CONTRIBUTING.md) | 简体中文

感谢你关注 BluePax CMS。[设计规范](docs/spec/README.md)是唯一的实现依据：改动影响行为时，先改规范，再改代码。
代码、注释、提交信息与 Issue 用英文书写。

对规范的解释或偏离记录在 [docs/adr](docs/adr/README.md)。

## 仓库结构

```
apps/cms/            SvelteKit 应用：管理界面、全部接口与启动入口
packages/core/       模块清单与注册表、权限、事件（不发布）
packages/db/         Drizzle 表结构、迁移集、备份与检索查询（不发布）
packages/jobs/       pg-boss 任务队列的定义与备份任务，其余处理函数在 apps/cms（不发布）
packages/presets/    企业与博客预设、实例配置文件的格式（不发布）
packages/storage/    存储驱动：本地与 Cloudflare R2（不发布）
packages/cms-blocks/ 区块与富文本的 schema，发布为 @bluepax/cms-blocks
packages/cms-client/ 前台与 Management API 用的类型化 SDK，以及接口契约，发布为 @bluepax/cms-client
examples/config/     虚构的实例配置文件
examples/minimal-site/ 只使用 @bluepax/cms-client 的最小 SvelteKit 前台（不发布）
deploy/              镜像（Dockerfile）、docker compose 文件、Caddy 网关（deploy/README.zh-CN.md）
deploy/dev/          开发用的数据库与代替 R2 的 S3 模拟服务（docker compose）
docs/                架构说明、前台接入指南与 AI 使用说明
docs/spec/           设计规范
docs/adr/            架构决策记录
docs/acceptance/     验收记录
docs/images/         README 与 AI 使用说明用的截图
e2e/                 Playwright 端到端测试
scripts/             仓库工具：许可证检查、发布脚本、第三方声明
```

不发布的包都标了 `"private": true`。只有 `@bluepax/cms-client` 与 `@bluepax/cms-blocks` 对外发布，发布到 npmjs
（docs/adr/0017）。在工作区里它们的 `exports` 指向 TypeScript 源码；`pnpm build` 生成 `dist/`，打包后的包由
`publishConfig.exports` 指向那里（docs/adr/0013）。Delivery API 的响应 schema 在
`packages/cms-client/src/contract.ts`：CMS 用它们生成 OpenAPI 文档。

## 开发环境

需要：Node.js 26（见 `.nvmrc`）、pnpm 12（见 `package.json` 的 `packageManager`）与 Docker。

```bash
pnpm install                                     # 同时安装 git 钩子
docker compose -f deploy/dev/compose.yaml up -d  # PostgreSQL 与 S3 模拟服务（代替 R2）
cp .env.example .env
pnpm --filter @bluepax/storage dev:bucket        # 在模拟服务上建公开桶 `bluepax-dev`
pnpm --filter @bluepax/cms seed:dev              # 按 .env 建一个虚构的实例与管理员
pnpm --filter @bluepax/cms dev                   # 第一次请求时执行待跑的迁移
pnpm check                                       # lint、类型检查与单元测试
```

集成测试在设置了 `TEST_DATABASE_URL` 时才运行，否则跳过；它们会清空那个数据库，所以绝不要把它指向真实数据：

```bash
TEST_DATABASE_URL=postgres://bluepax:bluepax@127.0.0.1:5432/bluepax_test pnpm test
```

开发、测试与 CI 中用 S3 模拟服务代替 Cloudflare R2（`deploy/dev/compose.yaml` 里的 Versity Gateway，
docs/adr/0027）。需要它的测试在设置了 `TEST_S3_ENDPOINT` 时运行；每个测试自己建桶、用完删除：

```bash
TEST_DATABASE_URL=postgres://bluepax:bluepax@127.0.0.1:5432/bluepax_test \
TEST_S3_ENDPOINT=http://127.0.0.1:7070 pnpm test
```

`.env` 里有 `BLUEPAX_R2_ENDPOINT` 时（见 `.env.example`），开发服务器把 R2 请求发给模拟服务；把 `dev:bucket`
打印出的桶名填进“媒体库 → 存储设置”。生产环境绝不要设置 `BLUEPAX_R2_ENDPOINT`：它还会允许公开域名使用 http
与内网地址。开发不需要真实的 Cloudflare 账号。`BLUEPAX_TURNSTILE_ENDPOINT` 对询盘的 Turnstile 验证起同样的作用：
填一个应答方式与 Cloudflare 的 `siteverify` 相同的地址。`BLUEPAX_GOOGLE_ENDPOINT` 把看板的 Google 账号授权（OAuth）与 Search Console、GA4
的同步指向一个替身（`node e2e/fake-google.ts`，用法见文件开头）：开发不需要 Google 账号，测试也从不访问 Google。
`BLUEPAX_GEO_ENDPOINT` 对引用监测的五个引擎起同样的作用（`node e2e/fake-engines.ts`）：开发不需要任何 API 密钥，
测试从不访问引擎，也不花钱。`BLUEPAX_AI_ENDPOINT` 对 AI 写作与翻译的供应商起同样的作用（`node e2e/fake-ai.ts`）：
这个地址之下的 Base URL 可以是 http 与本机地址，从引用监测带入的引擎也改到这里调用。只有开发服务器（`vite dev`）认它；
构建出来的实例忽略它，除非同时设了 `BLUEPAX_INSIGHTS_SCHEDULES=off`（端到端测试就是这样）。
`BLUEPAX_INSIGHTS_SCHEDULES=off`（由 `e2e/serve.ts` 设置）让 worker 不再自己按时启动看板的
定时任务，端到端测试就不会撞上不是它自己发起的每日扫描、同步或监测。

同一个数据库连接上还有查询在执行时又发出另一个查询，集成测试也会失败（pg 9 会拒绝这种用法）。一个事务占用一个
连接，所以可能在事务里运行的代码要并行读取时，用 `@bluepax/db` 的 `allQueries`（在连接池上并行，在事务里逐个
执行），不要用 `Promise.all`。

每个用到数据库的测试套件都要写明超时（在它的 `describe` 上加 `{ timeout: 30_000 }`）：CI 运行器上磁盘偶尔卡顿，
平时半秒的测试可能要好几秒，超过 Vitest 默认的 5 秒。

端到端测试（Playwright，`e2e/`）在空数据库（`<TEST_DATABASE_URL>_e2e`）上驱动构建好的 CMS 与构建好的示例前台，
走完安装、权限、发布、Delivery API 与前台：

```bash
pnpm exec playwright install chromium   # 只需一次
pnpm build
TEST_DATABASE_URL=postgres://bluepax:bluepax@127.0.0.1:5432/bluepax_test \
TEST_S3_ENDPOINT=http://127.0.0.1:7070 pnpm e2e   # 没有模拟服务时跳过 R2 的测试
```

新的迁移按迁移集（`core` 或某个模块 ID）从 `packages/db/src/schema/<set>.ts` 生成：

```bash
pnpm --filter @bluepax/db generate <set> <label>
```

Git 钩子（由 `pnpm install` 安装）：

- `commit-msg` 用 commitlint 检查提交信息。
- `pre-push` 运行 lint、类型检查、单元测试与生产构建（`pnpm build`）。

## 分支（BluePax Flow）

| 分支                     | 用途                                          |
| ------------------------ | --------------------------------------------- |
| `main`                   | 只放发布。每个提交都是从 `dev` 合并来的发布。 |
| `dev`                    | 默认分支，用于开发与热修复。                  |
| `feature/xxx`、`fix/xxx` | 从 `dev` 切出，以主要的功能或修复命名。       |

1. Fork 仓库，从最新的 `dev` 建 `feature/xxx` 或 `fix/xxx`。
2. 发起 Pull Request 之前，把最新的 `dev` 合并进你的分支，并确认 CI 通过。
3. Pull Request 提向 `dev`。它以合并提交的方式合并；squash 与 rebase 合并已禁用，历史从不改写。

热修复同样用 `fix/xxx` 分支。仓库所有者自己的分支（含热修复）在本地用 `git merge --no-ff` 合并，再直接推送 `dev`
（所有者可绕过 Pull Request 规则）；`pre-push` 钩子代替 CI 的预检，推送后 CI 照常运行，只改文档（Markdown 文件
与 `docs/`）的推送除外。

## 提交信息

```
<type>[(scope)][!]: <description> [#issue]

[optional body]

Signed-off-by: Your Name <you@example.com>
```

- 类型（type）：`feat`、`fix`、`perf`、`refactor`、`docs`、`test`、`build`、`ci`、`revert`、`chore`。
- 范围（scope）可以不写。写的话是模块 ID 或包名，例如 `feat(storage): add R2 backfill #42`。允许的范围：
  - 核心模块：`dashboard`、`site`、`pages`、`posts`、`media`、`seo`、`api`、`users`
  - 可选模块：`catalog`、`inquiries`、`regions`、`tracking`、`insights`、`ai`
  - 应用与包：`cms`、`core`、`db`、`jobs`、`presets`、`storage`、`cms-blocks`、`cms-client`、`minimal-site`、
    `deploy`
  - 日常维护：`deps`、`release`
- 描述（description）是一句英文祈使句，小写开头，结尾不加句号。
- `!` 或 `BREAKING CHANGE:` 脚注表示不兼容的改动。

CI 用 commitlint 检查 Pull Request 的每个提交和每次推送到 `dev` 的提交，并运行 lint、类型检查、单元与集成测试
（连 PostgreSQL，含 Delivery API 的契约测试）、端到端测试、许可证检查与构建；CodeQL 同时运行。Dependabot 的提交
不受提交信息规则约束，因为它的标题格式无法配置。

## 开发者原创声明（DCO）

参与贡献即表示你认可 [Developer Certificate of Origin](https://developercertificate.org/)。每个提交都要用
`git commit -s` 签署；没有 `Signed-off-by` 一行的提交通不过检查。

## 行为准则

本项目遵循 [Contributor Covenant](CODE_OF_CONDUCT.zh-CN.md)（贡献者公约）。
