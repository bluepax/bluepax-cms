# @bluepax/cms-blocks

[简体中文说明](https://github.com/bluepax/bluepax-cms/blob/main/packages/cms-blocks/README.zh-CN.md)

Data structures of the standard blocks and rich text of [BluePax CMS](https://github.com/bluepax/bluepax-cms), an open-source (MIT)
headless CMS for corporate websites and blogs: the Zod schemas the CMS validates with, their
TypeScript types, and the same schemas as JSON Schema files (draft 2020-12) for frontends in
other languages.

Pages in BluePax CMS are put together from 13 standard blocks (hero, rich text, catalog list,
service network, contact call to action and so on). The Delivery API sends each block as
`{ type, data }`; this package says what `data` looks like for every type, so a frontend can
write one typed component per block.

## Where it fits

- A JavaScript or TypeScript frontend installs
  [`@bluepax/cms-client`](https://www.npmjs.com/package/@bluepax/cms-client), which depends on this
  package and gives the blocks of a page their types (`knownBlock`). Install this package on its
  own only for the schemas or the JSON Schema files.
- A frontend in another language reads the JSON Schema files, or `GET /api/delivery/v1/schema/blocks`
  of its CMS, which lists the blocks that instance offers.
- The [frontend integration guide](https://github.com/bluepax/bluepax-cms/blob/main/docs/frontend-integration.md) shows how blocks
  are rendered; [`examples/minimal-site`](https://github.com/bluepax/bluepax-cms/tree/main/examples/minimal-site) has a component for
  each of them.

## Install

Published on npmjs: [`@bluepax/cms-blocks`](https://www.npmjs.com/package/@bluepax/cms-blocks). The
package is public, so no token, `.npmrc` entry or registry setting is needed. It needs Node.js 22
or later.

```bash
pnpm add @bluepax/cms-blocks
```

The packages share their version numbers with the CMS: install the version of the CMS you run
(`GET /api/health` shows it), e.g. `pnpm add @bluepax/cms-blocks@1.0.0`. npm and Yarn work the
same way (`npm install @bluepax/cms-blocks`). Releases have the dist-tag `latest`; prereleases,
when there are any, `beta`.

Versions published by the release workflow carry npm provenance: the package page shows the commit
and the GitHub Actions run that built them, and `npm audit signatures` verifies it.

## 简体中文

[BluePax CMS](https://github.com/bluepax/bluepax-cms)（开源、MIT 的 Headless CMS）标准区块与富文本的数据结构：Zod schema、TypeScript 类型与 JSON Schema
文件。JavaScript / TypeScript 前台一般只装 `@bluepax/cms-client`（它已依赖本包）；只需要 schema 时单独安装：

```bash
pnpm add @bluepax/cms-blocks
```

完整的中文说明见[本包的中文说明](https://github.com/bluepax/bluepax-cms/blob/main/packages/cms-blocks/README.zh-CN.md)与
[前台接入指南](https://github.com/bluepax/bluepax-cms/blob/main/docs/frontend-integration.zh-CN.md)。

## Use

```ts
import type { BlockData } from '@bluepax/cms-blocks';
import { BLOCK_KEYS, isBlockKey } from '@bluepax/cms-blocks/keys'; // no Zod

function hero(data: BlockData<'hero'>) {
  return data.title;
}
```

- `blockSchemas`, `richTextSchema`: Zod schemas; `BlockData<K>` is the data a block of type `K`
  has in the Delivery API (defaults filled in). `richTextWithCardsSchema` is rich text that may
  hold catalog item cards (`{ type: 'catalogItem', attrs: { itemId } }`, top level only, at most
  `RICH_TEXT_MAX_CARDS`): the bodies of the `rich-text` and `text-media` blocks, of posts and of
  catalog item descriptions. `blockCatalogRefs(block)` lists the catalog items, categories and
  types a block names.
- `@bluepax/cms-blocks/keys`: `BLOCK_KEYS` (the 13 standard blocks in the specification's order)
  and `isBlockKey`.
- `@bluepax/cms-blocks/schemas/index.json`: `{ richText, blocks }`, like
  `GET /api/delivery/v1/schema/blocks`; also `schemas/rich-text.json` and
  `schemas/blocks/<key>.json`.

An instance only offers the blocks of its active modules: ask `GET /schema/blocks` for those.
Ignore block types you do not know, and log them.

## License

MIT
