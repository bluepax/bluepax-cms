# @bluepax/cms-blocks

[English](README.md)

[BluePax CMS](https://github.com/bluepax/bluepax-cms)（开源、MIT 的 Headless CMS，面向企业官网与博客）标准区块与富文本的数据结构：CMS 校验所用的
Zod schema、对应的 TypeScript 类型，以及同一份 schema 的 JSON Schema 文件（draft 2020-12），供其他语言的前台使用。

BluePax CMS 的页面由 13 种标准区块拼成（Hero、富文本、目录项列表、服务网络、联系 CTA 等）。Delivery API 把每个区块
作为 `{ type, data }` 给出；本包说明每种类型的 `data` 长什么样，前台据此为每种区块写一个带类型的组件。

## 它用在哪里

- JavaScript / TypeScript 前台安装 [`@bluepax/cms-client`](https://www.npmjs.com/package/@bluepax/cms-client)：它已依赖
  本包，并给页面里的区块加上类型（`knownBlock`）。只需要 schema 或 JSON Schema 文件时才单独安装本包。
- 其他语言的前台读 JSON Schema 文件，或读所连 CMS 的 `GET /api/delivery/v1/schema/blocks`（列出该实例提供的区块）。
- 区块怎么渲染见[前台接入指南](https://github.com/bluepax/bluepax-cms/blob/main/docs/frontend-integration.zh-CN.md)；
  [`examples/minimal-site`](https://github.com/bluepax/bluepax-cms/tree/main/examples/minimal-site) 里每种区块都有一个组件。

## 安装

本包发布在 npmjs：[`@bluepax/cms-blocks`](https://www.npmjs.com/package/@bluepax/cms-blocks)。包是公开的，
安装不需要令牌、`.npmrc` 或任何仓库设置。需要 Node.js 22 或更高版本。

```bash
pnpm add @bluepax/cms-blocks
```

包的版本号与 CMS 一致：安装与你运行的 CMS 相同的版本（`GET /api/health` 会返回版本号），如
`pnpm add @bluepax/cms-blocks@1.2.1`。npm 与 Yarn 用法相同（`npm install @bluepax/cms-blocks`）。正式版的 dist-tag 是
`latest`；有预发布版本时用 `beta`。

由发布工作流发布的版本带 npm 来源证明（provenance）：包页面会显示构建它的提交与 GitHub Actions 运行，
`npm audit signatures` 可以校验。

## 用法

```ts
import type { BlockData } from '@bluepax/cms-blocks';
import { BLOCK_KEYS, isBlockKey } from '@bluepax/cms-blocks/keys'; // 不依赖 Zod

function hero(data: BlockData<'hero'>) {
  return data.title;
}
```

- `blockSchemas`、`richTextSchema`：Zod schema；`BlockData<K>` 是类型为 `K` 的区块在 Delivery API 中的数据（已补全默认值）。
  `richTextWithCardsSchema` 是可以含目录项卡片的富文本（`{ type: 'catalogItem', attrs: { itemId } }`，只能在顶层，最多
  `RICH_TEXT_MAX_CARDS` 张），用于 `rich-text` 与 `text-media` 区块、文章正文和目录项描述。`blockCatalogRefs(block)`
  列出一个区块引用的目录项、品类与目录类型。
- `@bluepax/cms-blocks/keys`：`BLOCK_KEYS`（13 种标准区块，按规范中的顺序）与 `isBlockKey`，不依赖 Zod。
- `@bluepax/cms-blocks/schemas/index.json`：`{ richText, blocks }`，与 `GET /api/delivery/v1/schema/blocks` 相同；另有
  `schemas/rich-text.json` 与 `schemas/blocks/<key>.json`。

实例只提供已启用模块的区块，以 `GET /schema/blocks` 为准。遇到不认识的区块类型请忽略并记录。

## 许可

MIT
