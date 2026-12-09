# 0024 站内搜索：检索列、归一化、`GET /search` 与 SDK

- 状态：已采纳（2026-12-09）
- 涉及：规范（主本 **rev 200**，本项改动：第 4 章“全文检索”写明哪些翻译表、语言与检索配置、阿拉伯文 light10、
  中日韩双字切分、权重与归一化，pg_trgm 随目录模块；第 6 章端点表与新增“站内搜索”一段；第 13 章限速加站内搜索），
  第 12 章（“搜索对大小写、重音符号、阿拉伯文变体做归一化；草稿不可搜”），`packages/db`（core 迁移集第 0005 个、
  pages 与 posts 迁移集各第 0001 个迁移）、`apps/cms/src/lib/server/search/`、`delivery/search.ts`、`delivery/http.ts`、
  后台页面 / 文章 / 分类 / 标签列表的搜索、`packages/cms-client`、`examples/minimal-site`

## 背景

第 4 章要求翻译表带生成列 `search_vector`（按语言选检索配置）+ GIN，型号模糊匹配用 pg_trgm，阿拉伯文在生成检索列与
处理查询词时做同一套归一化；第 6 章列出 Delivery `GET /search?q=`；第 12 章要求搜索对大小写、重音、阿拉伯文变体归一化，
草稿不可搜。[ADR 0018](0018-m2-order.md) 把它排在 M2 第 6 项，并接下 ADR 0009、0010 延后的 `search_vector`、ADR 0012
延后的 `/search` 与 ADR 0013 延后的 SDK 方法；[ADR 0020](0020-working-copies-revisions-rollback.md) 约定只索引翻译行，
工作副本不可搜。

开发库、CI 与部署 compose 都用 `postgres:18-alpine`：自带 29 种 Snowball 检索配置，没有中文；自带 pg_trgm 与 unaccent
（都是“受信任扩展”，库所有者即可创建），没有 zhparser / pg_jieba。内容语言在初始化时可以填任意 BCP 47 代码。

开工时请用户选定（2026-12-09，均取推荐方案）：

1. 中日韩文用**双字切分**，不用分词扩展（自建镜像、托管库装不了）、不用 Node 的 `Intl.Segmenter`（结果随 Node 版本变）、
   不只靠 pg_trgm（两字查询用不上索引、没有相关度）。
2. 语言按主代码映射到自带检索配置，其余用 simple。
3. 三级权重，按相关度排序，同分时新的在前。
4. 结果带摘要、命中片段与命中位置，接口不返回 HTML。
5. Delivery 只搜线上内容，noindex 的内容不列入。

另外按推荐执行：pg_trgm 随 M4 目录模块；查询最多 200 字符、10 个词，词之间为“且”；站内搜索单独限速，每 Token 每分钟
600 次；后台列表仍搜标题与 slug，但用同一套归一化；示例前台加 `/search` 页；仪表盘的“搜索摘要”是第 7 章 insights 的
GSC 搜索表现（1.1），本项不做，也不记录搜索词。这些已先写进主本，再写代码。

原型中发现，规范的 ة → ه 与 PostgreSQL 的 `arabic`（Snowball）配置不能一起用：Snowball 对带冠词的名词不剥 ه 词尾
（`المدرسه` → `مدرسه`，`مدرسه` → `مدرس`），归一化后 `مدرسة` 与 `المدرسة` 互相搜不到，而这正是最常见的查询。于是阿拉伯文
改用 light10 规则（Larkey 等，Lucene `ArabicStemmer` 与 Elasticsearch `arabic` 分析器的做法）：先做规范的归一化，再去掉
一个前缀（ال、وال、بال、كال、فال、لل、و）与若干后缀（ها、ان、ات、ون、ين、يه、ية、ه、ة、ي）。四种写法都归到 `مدرس`。
主本第 4 章已照此改写（rev 200），并已告知用户。

## 决策

### 归一化与切分：数据库函数（core 迁移集第 0005 个迁移）

建列与查询都只调用这些函数，所以“同一套归一化”由同一份代码保证。全部声明 `IMMUTABLE`（生成列的要求），只用
PostgreSQL 自带的函数，**不建任何扩展**（`normalize()` 是内置函数，去重音不需要 unaccent）。

- `bluepax_search_fold(text)`：NFKD 分解 → 小写 → 删去组合附加符（拉丁等文字的重音 U+0300–036F，阿拉伯文音标
  U+064B–0652、U+0656–065F、U+0670、古兰经标注符与延长符 U+0640）→ NFC 重组 → `ß` → ss、`æ` → ae、`œ` → oe，
  `ø ł đ ħ ı` → `o l d h i` → 阿拉伯文 `أ إ آ ٱ` → ا、ى → ي、ة → ه。NFKD 顺带把全角字母数字、半角片假名、阿拉伯文
  表现形式（如 ﻻ）、罗马数字等折回普通字符。表示 hamza 的组合符 U+0653–0655 不删，重组后 ؤ 与 ئ 保持原样（规范没有要求
  归一）；日文浊音符 U+3099–309A 也不删（が 不变成 か）。
- `bluepax_search_config(locale)`：主代码 → Snowball 配置，ar armenian(hy) basque(eu) catalan(ca) danish(da) dutch(nl)
  english(en) estonian(et) finnish(fi) french(fr) german(de) greek(el) hindi(hi) hungarian(hu) indonesian(id) irish(ga)
  italian(it) lithuanian(lt) nepali(ne) norwegian(no / nb / nn) portuguese(pt) romanian(ro) russian(ru) serbian(sr)
  spanish(es) swedish(sv) tamil(ta) turkish(tr) yiddish(yi)；查 `pg_ts_config`，服务器缺某个配置（旧版本）时退回
  simple。**阿拉伯文、中文、日文、韩文与其他语言都用 simple**。
- `bluepax_search_stem(locale, text)`：只对 `ar` 生效，把每个阿拉伯文词按 light10 剥词缀（见“背景”；前缀只去第一个
  匹配的，剥后至少剩 2 个字母，连词 و 至少剩 3 个；后缀按列表顺序各去一次，剥后至少剩 2 个字母）。
- `bluepax_search_cjk(text)`：连续的汉字、假名、谚文（以及 々 〆 〇）切成相邻两字的片段（“搜索引擎” → 搜索 索引 引擎），
  只有一个字的段原样保留；其余文字不动。它与语言无关，英文内容里的中文同样切分。
- `bluepax_search_vector(locale, text)` = `to_tsvector(config, cjk(stem(fold(text))))` 再接上每段中日韩文字的**最后一个字**
  （simple 配置，位置排在后面，不影响相邻关系）。最后一个字让单字查询能用前缀匹配找到每一处出现。
- `bluepax_search_term(locale, term)` 把一个查询词变成 `tsquery`：同样 fold、stem，中日韩段变成相邻片段的短语
  （`'搜索' <-> '索引' <-> '引擎'`），单字段变成前缀 `'猫':*`，其余部分交给检索配置（词干、停用词），一个词内的各段
  用 `<->` 连成短语，只有标点的部分略去。

要求数据库编码 UTF-8、`LC_CTYPE` 不是 `C`（官方镜像默认 `en_US.utf8`）：`C` 下解析器不把非 ASCII 字母当作词。
tsvector 的位置最大 16,383，超出的位置都记为 16,383；按中文双字片段计，正文约 16,000 字之后的内容仍能按单个片段
命中，但跨片段的短语只在此之前可靠。改任何一个函数都要随迁移重算生成列（PostgreSQL 17 起可用
`ALTER TABLE … ALTER COLUMN search_vector SET EXPRESSION AS (…)`）。

### 检索列（pages 与 posts 迁移集各第 0001 个迁移）

- `pages_translations` 与 `posts_translations` 新增 `body_text`：正文的纯文本（区块里的标题、副标题、卡片、步骤、数据、
  标志名、联系区与富文本；文章的富文本正文），块之间换行。按钮文字、链接地址、媒体与引用其他内容的区块（最新文章等）
  不计入。
- 五张翻译表新增 `STORED` 生成列 `search_vector` 与 GIN 索引，按行的 `locale` 计算：

  | 表                                                  | A（最高） | B                                                | C           |
  | --------------------------------------------------- | --------- | ------------------------------------------------ | ----------- |
  | `pages_translations`                                | 标题      | SEO 描述、一句话结论、目标关键词                 | `body_text` |
  | `posts_translations`                                | 标题      | 摘要、文章要点、SEO 描述、一句话结论、目标关键词 | `body_text` |
  | `post_categories_translations`、`tags_translations` | 名称      | 介绍、SEO 描述、一句话结论、目标关键词           |             |
  | `authors_translations`                              | 名称      | 职位、简介、SEO 描述、一句话结论、目标关键词     |             |

- `body_text` 在写翻译行的同一处写入（pages / posts 的 `writeContent` 与新建语言版本），所以它总是翻译行本身内容的
  另一种形式。这不是 ADR 0020 所说的“发布副作用”：已上线的语言保存进工作副本，翻译行不变，检索列也不变；发布时
  `publishPage` / `publishPost` 写翻译行，检索列随之更新；未上线的语言直接写翻译行，但 Delivery 按状态过滤。
  工作副本（`drafts`）从不进检索列。
- 迁移前已有的行 `body_text` 为 NULL；启动时（迁移之后、开始服务之前）`fillBodyText` 按批补齐，只处理 NULL 的行，
  多个进程同时启动时用 `FOR UPDATE SKIP LOCKED` 各取各的。补齐前这些行仍能按标题与描述搜到。

### 查询与可搜范围

- `q` 按空白（含全角空格）分成词，最多 200 字符、10 个词，超出答 400 `query_too_long`；为空答 400 `invalid_query`。
  每个词经 `bluepax_search_term`，各词之间为“且”（`&&`）。只有停用词或标点的词略去；所有词都略去时结果为空。
  不支持引号短语、排除词与通配符，这些符号按标点处理。
- 语言 `locale` 必须是内容语言（默认主语言）。`type` 可选，逗号分隔的 `page`、`post`、`postCategory`、`tag`、
  `author`，未知值答 400。
- 可搜的就是前台能打开的：状态为 `published` 的页面与文章语言版本、有该语言译文的分类与标签、开启作者页的作者；
  SEO 面板设为 noindex（`robots.index = false`）的不列入。草稿、待审、已下线的语言版本与工作副本都搜不到。
- 排序：`ts_rank(search_vector, query, 1)`（默认权重 A 1.0、B 0.4、C 0.2，按长度取对数归一化，避免长文天然占优），
  同分时按发布时间（分类、标签、作者用修改时间）新的在前，再按类型与 ID 固定顺序。分页与列表接口相同（`page`，
  `pageSize` 默认 20、最多 100，返回 `total`）。

### 结果

每条：`type`、`id`、`locale`、`slug`、`path`（路由模板生成的前台地址）、`title`、`excerpt`、`snippet`、`highlights`、
`publishedAt`（页面与文章）、`cover`（文章封面，与 `/posts` 相同的媒体对象）。

- `excerpt` 原文：文章为摘要（空时用 SEO 描述），页面为 SEO 描述或一句话结论，分类与标签为介绍，作者为简介或职位。
- `snippet`：在正文（`body_text`）、摘要类字段中找第一处命中，取其前后共约 160 字的原文，空白合并，截断处加 “…”；
  都找不到（例如只有标题命中，或命中靠词干变化）时取摘要或正文开头，`highlights` 为空。
- `highlights`：`snippet` 里命中词的 `{ start, end }`，以 UTF-16 码元计（即 JavaScript 字符串下标）。前台自己加高亮，
  接口不返回 HTML。高亮在 CMS 里用 TypeScript 做同样的折叠（逐个码点，记下与原文的对应），中日韩按子串、阿拉伯文
  按 light10 词干在词内匹配并标出整个词，其余按词首匹配，其后最多再跟 3 个字母时标出整个词（`run` 标出 `runs`，
  `cat` 不标 `category`）；没有 Snowball 词干，所以 `running` 搜到的 `runs` 不标高亮（结果本身不受影响）。去掉的组合符
  （分开写的重音）算在它前面的字里，一个字折成两个（ﬁ → fi）时命中范围合并。

### Delivery

- 操作 `search`，`GET /search`，属 `api` 模块（与 `/routes/resolve` 一样跨 pages 与 posts），`delivery:read`，
  `revalidate` 缓存（ETag / 304）。
- 单独的限速桶：每个 Token 每分钟 600 次，不占 1200 次的内容配额（同 Event API 的做法），CORS 与其他端点相同。
- OpenAPI 由契约生成（`SearchResult`、`SearchResults`），契约测试照旧比对真实响应。

### 后台

页面、文章（含区块里的文章选择器）、分类、标签列表的搜索仍是标题（名称）与 slug 的包含匹配，因为编辑要搜到未发布的
版本；但两边都经 `bluepax_search_fold`，所以不分大小写、重音与阿拉伯文变体，`％` 等全角通配符先折叠再转义（按字面匹配）。
不用检索列：它只反映翻译行，不含工作副本里的标题。作者列表没有搜索框，不变。

### `@bluepax/cms-client`

- `client.search({ q, locale?, type?, page?, pageSize? })`，`type` 可传一个或一组；`DELIVERY_ENDPOINTS` 加一行（与 CMS
  的操作表对比的测试照旧）。搜索结果不进 SDK 的响应缓存：访客的查询很少重复，会把内容挤出有上限的缓存。
- `SEARCH_TYPES`、`SEARCH_MAX_LENGTH`、`SEARCH_MAX_TERMS`、`SEARCH_RATE_LIMIT`（`@bluepax/cms-client/search`，不依赖 Zod）。
- `snippetParts(snippet, highlights)` 把片段切成 `{ text, match }` 段，前台按段渲染 `<mark>`，不用拼 HTML。

### 示例前台

`/search?q=…&locale=…`（单段路径，与 `/preview` 一样不占内容地址），页头每种语言一个搜索框（纯 HTML 表单，不需要
脚本，符合现有 CSP），结果按类型标注、片段用 `snippetParts` 高亮，分页；`noindex` 且 `Cache-Control: private,
no-store`；超长查询在表单上用 `maxlength` 拦住，CMS 的 400 显示为提示。文字只有 zh / en。

## 延后

- pg_trgm 与型号模糊匹配：M4 目录模块（目录项的翻译表同样加 `body_text` / `search_vector`，并进 `/search` 的并集）。
- 搜索词统计、热门搜索：1.1 insights（v1 不记录搜索词）。
- 同义词、拼写纠正、拉丁文字的边输入边搜（前缀）、引号短语与排除语法、繁简转换、波斯文 / 乌尔都文的专门归一化：
  需要时再加。

## 影响

- 新的可路由内容（M4 目录项等）照同一张表加列，搜索并集加一段，可搜条件与前台能否打开保持一致。
- 改归一化或切分函数是一次迁移：新函数加重算生成列，不能只改函数。
- 部署要求：数据库 UTF-8 且 `LC_CTYPE` 不是 `C`（compose 默认满足）；托管数据库不需要任何扩展。
