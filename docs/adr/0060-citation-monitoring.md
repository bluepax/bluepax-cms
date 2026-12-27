# 0060 引用监测：问题库、四个监测引擎、频率与月度费用上限

- 状态：已采纳（2026-12-24）
- 涉及：规范 rev 422 第 14 章（“引用监测引擎”之后新增六段：问题库与竞品词、引擎的接入、监测的运行、费用、判定、
  面板）、第 3 章（实例配置的“看板”一行加“竞品词、引用监测的频率与月度费用上限”）、第 4 章（`insights` 一行加
  “引用监测的问题库由能查看的账号维护”）、第 24 章（`insights` 的表加 `geo_spend`；`geo_prompts`、`geo_runs`、
  `geo_results` 早已列在那里）、第 25 章（AI 一行写明原文与结果各留多久）。沿用
  [0058](0058-google-credentials-and-search-console.md) 的凭证加密入库与出站调用的做法、
  [0055](0055-insights-base.md) 的页面、图表与“数据源同步”，[0054](0054-v1-1-order.md) 的范围

> **2026-12-27 补记**（下文是 2026-12-24 定下时的原样，没有改写；后来变了的几点）：
>
> - 引擎由四个变为五个：[0063](0063-deepseek-engine.md) 加了 DeepSeek。下文凡说“四个引擎”“四家”的地方，现在是五个。
> - “一次监测”一节里“它留下的预留额清零”已被 [0062](0062-v1-1-review-fixes.md) 改成相反的做法：
>   中断的监测留下的预留额按已花费记（宁可多算，不让上限被突破）。
> - 0062 还改了这几条：因费用上限停下之后，本月的定时检查不再启动监测，上限调高后恢复；每次提问之前重读条件（自己
>   是否还是在跑的那一次、模块是否开着、是否还设着上限、引擎是否还有通过测试的密钥、问题是否还启用），不满足就
>   不再问；排队超过 10 分钟没人接的手动监测作废；限速或暂时不可用之后的那一次重试也要再预留一次。
> - “判定”一节里引用链接的主机名：Gemini 给的引用链接是 Google 的跳转地址，
>   [0065](0065-v1-1-real-acceptance.md) 改为按链接的标题取主机名；其他引擎照旧用链接自己的主机名。
> - “四家接口”一节里选 Interactions API 的理由之一——它“给真实网址”——在真实验收里不成立：它给的同样是跳转地址
>   （0065）。另一条理由（它返回搜索次数）不受影响。

1.1 的第六项，也是最后一个面板：GEO 页签的“AI 引用监测”。把一份问题库定期拿去问四个带联网搜索的 AI 引擎，记下
回答里有没有提到品牌、有没有引用本站、提到了哪些竞品，给出趋势。这是会花钱的功能，所以费用上限是硬性的。

所有者选定（2026-12-24，八项都按推荐）：

- **问题库由能查看看板的账号维护**（编辑也可以），改动写审计。引擎的密钥、模型、单价、频率、费用上限与“立即监测”
  仍只有管理员（`insights.manage`）。
- **最多 50 个问题**，每个不超过 300 个字符，不设语言字段：用什么语言写就用什么语言问。每个问题可以单独停用。
- **竞品词放在看板设置**（管理员），存进实例配置 `insights.competitors`，最多 20 个、每个 100 个字符。
- **频率三档**：每周（默认）、每两周、每月；管理员另有“立即监测”。
- **费用**以美元计、按 UTC 自然月累计；用量乘内置单价估算（单价可改），Perplexity 直接用它返回的费用；每次提问前
  先预留单次的最高估算，预留后会超过上限就停，下个月恢复。
- **判定**：回答正文含品牌词算“提到”；引用链接的主机名是前台基础 URL 的主机名或它的子域名算“引用本站”。
- **回答原文与引用链接留 90 天**，判定结果与费用留 490 天。
- **趋势按引擎分线**：提及率与引用率两张折线图，四个引擎各一条线。

## 四家接口（2026-12-24 对照各家官方文档核对）

不加任何一家的 SDK，直接调 REST 接口。每家一个适配器（`geo-engines.ts` 的 `GeoEngine`：`test` 核对密钥、`ask` 提问并
取回答文本、引用链接与用量）。下表的接口、字段、模型名与价格都是当天从官方页面读到的；**模型名与价格会变**，所以
模型与三个单价都能在设置页改，内置值只是起点。

| 引擎          | 接口                                                                                                    | 引用链接在哪                                                              | 用量在哪                                                                                                                      | 内置模型                | 内置单价（美元）                             |
| ------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------- | -------------------------------------------- |
| OpenAI        | `POST api.openai.com/v1/responses`，工具 `web_search`，`tool_choice: required`                          | `output[].content[].annotations[]` 的 `url_citation`                      | `usage.input_tokens` / `output_tokens`，`tool_usage.web_search.num_requests`（没有时数 `web_search_call`）                    | `gpt-6-luna`            | 输入 0.10 / 输出 0.50 每百万，搜索 10 每千次 |
| Anthropic     | `POST api.anthropic.com/v1/messages`，工具 `web_search_20250305`，`max_uses: 3`                         | 文本块的 `citations[]`（`web_search_result_location`）                    | `usage.input_tokens` / `output_tokens`，`usage.server_tool_use.web_search_requests`                                           | `claude-haiku-5-5`      | 输入 0.10 / 输出 0.50 每百万，搜索 10 每千次 |
| Perplexity    | `POST api.perplexity.ai/v1/agent`，`effort` 或 `provider/model`，工具 `web_search`                      | `output[]` 的 `search_results`，按正文里的 `[n]` / `[web:n]` 标记取被引的 | `usage.cost.total_cost` 直接是美元；另有 `input_tokens` / `output_tokens`、`tool_calls_details.search_web.invocation`         | `fast`（档位）          | 输入 0.20 / 输出 1.00 每百万，搜索 1 每千次  |
| Google Gemini | `POST generativelanguage.googleapis.com/v1beta/interactions`，工具 `google_search`，`Api-Revision` 头部 | `steps[].content[].annotations[]` 的 `url_citation`                       | `usage.total_input_tokens` / `total_output_tokens` / `total_tool_use_tokens` / `total_thought_tokens`、`grounding_tool_count` | `gemini-3.1-flash-lite` | 输入 0.25 / 输出 1.50 每百万，搜索 14 每千次 |

出处（都是 2026-12-24 打开的页面）：

- OpenAI：`developers.openai.com/api/docs/guides/tools-web-search`、`/api/docs/pricing`、
  `/api/docs/guides/error-codes`、`/api/docs/models/gpt-6-luna`（`platform.openai.com/docs` 现在跳到这里）。
- Anthropic：`platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool`、`/docs/en/api/errors`、
  `/docs/en/about-claude/pricing`、`/docs/en/api/versioning`。
- Perplexity：`docs.perplexity.ai/docs/agent-api/quickstart`、`/docs/agent-api/tools/web-search`、
  `/docs/agent-api/effort`、`/docs/getting-started/pricing`、`/docs/agent-api/migrate-from-sonar/how-to`。
- Google：`aistudio.google.com/docs/google-search`、`/docs/pricing`、`/docs/api-errors`、
  `/api-reference/interactions-api`（`ai.google.dev` 现在跳到这里）。

核对时发现、影响了设计的几件事：

- **Perplexity 的 Sonar 接口（`/chat/completions`）已在 2026-09-27 停止支持**，现行的是 Agent API。它的“模型”一栏
  所以填的是档位（`fast`、`low`、`medium`、`high`）；填带斜杠的 `provider/model`（如 `perplexity/sonar`）时改发
  `model`。`fast` 档自带联网搜索，仍显式带上 `web_search` 工具以便传地区。
- **Gemini 用新的 Interactions API**，不用 `generateContent`：后者给的引用是 Google 的跳转链接（看不出是哪个站），
  也不返回搜索次数；前者给真实网址与 `grounding_tool_count`。
- **Gemini 的搜索工具没有国家参数**，默认国家只传给另外三家（`user_location.country`）。
- **OpenAI 要 `tool_choice: "required"`**，否则模型可以不搜索就回答，那就不是“联网搜索的回答”了。
- **Anthropic 用最早的工具版本 `web_search_20250305`**：后两个版本默认把搜索放进代码执行里，响应里多出别的块；
  `anthropic-version` 用文档现在示例里的 `2026-10-21`，请求里不带 `temperature`（该版本已去掉）。
- OpenAI 与 Anthropic 的回答长度设了上限（`max_output_tokens`、`max_tokens` 各 4,096），只为防止单次费用失控；
  Perplexity 与 Gemini 的这两个接口没有用到对应的参数，靠预留额兜底。

问题原样作为唯一的用户消息发出去，不加系统提示词——加了就不是用户会看到的回答了。

## 密钥与设置

- 四个引擎各自的密钥、模型、单价存在 `settings` 表的 `insights.geo`（一行，按引擎分）：密钥 AES-256-GCM 加密
  （`ENCRYPTION_KEY`），页面只拿到末四位；不进配置导出。
- **“测试连接”不花钱**：调各家列出模型的接口（`GET /v1/models`，Gemini 是 `GET /v1beta/models`），只核对密钥。
  所以它测不出余额不足与模型名写错——这两种要到真正提问时才知道，届时记在那一条结果上：面板的“失败”数、
  问题在该引擎的最近结果与问题页都会写出原因。OpenAI 对缺 `api.model.read` 权限的密钥答 403：算通过（密钥是真的，只是受限）。
- 测试通过后该引擎才参与监测；换密钥要重新测试；只改模型或单价不用。移除密钥后不再参与，结果保留。
- 频率与月度上限、竞品词是实例配置（`insights.monitoring`、`insights.competitors`），随配置导出；上限留空表示
  没有设置，那时不运行（第 25 章“未设月度费用上限时不允许调用”）。上限最大 10,000 美元。
- 设置页的动作（`geoEngineSave`、`geoEngineTest`、`geoEngineRemove`、`geoMonitoring`、`geoCompetitors`、`geoRun`）
  都要 `insights.manage`；审计记 `insights.geo_engine`、`insights.geo_engine_remove`、`insights.update`、
  `insights.geo_run`。问题库的动作要 `insights.view`，审计记 `insights.geo_prompt`。
- 出站请求与 0058 相同：只连固定地址、不跟随跳转、每次 90 秒超时。环境变量 `BLUEPAX_GEO_ENDPOINT`（只给开发与
  测试）把四家的地址一起换成本地替身（`<base>/openai`、`/anthropic`、`/perplexity`、`/gemini`）。

## 一次监测

- 队列 `geo-monitor`（普通队列，**不重试**——重跑会再花一遍钱；同一时间只有一次监测，由 `geo_runs` 的行保证：
  已有一次在等或在跑时，定时的那次不开始，手动的那次被拒绝）。每天 UTC 7:15 的定时任务先看
  “到期没有”：自上一次监测（不论定时还是手动、只要问出过问题）开始已满 7 / 14 / 30 天（留 12 小时的余量）才开始。
  所以手动监测会把下一次定时的往后推。
- 开始前的条件：模块开着、至少一个测试通过的引擎、至少一个启用的问题、设了上限、本月还没到上限。不满足时定时的
  那次什么都不做（不留记录）；手动的那次在设置页说明原因。
- 各引擎并行、同一引擎一次只问一个（Perplexity 最低一档的限速是全组织每秒 1 个请求）。
- 单条失败不重问，只有“限速”与“服务暂时不可用”在 5 秒后再试一次。密钥、计费、权限、模型类的错误出现后，这次
  监测不再问这个引擎（剩下的问题记为跳过，不记成失败）。
- 一次监测最长 2 小时。每问完一个问题就更新一次进度；超过 10 分钟没有进度的（比如 worker 中途重启）算中断，
  下一次开始前把它标为失败（`interrupted`），它留下的预留额清零。
- 结果的三种状态：`done`（都问过了，个别可以失败）、`stopped`（因费用上限停止）、`failed`（一个回答都没拿到
  `no_answers`、中断，或开始时条件已经不满足）。

## 费用上限

`geo_spend` 每个 UTC 月一行：`spent`（已花的估算）与 `reserved`（正在问的预留），单位是百万分之一美元的整数。

- **预留是一条语句**：`update geo_spend set reserved = reserved + :ceiling where month = :m and spent + reserved +
:ceiling <= :limit`。更新不到行就是到了上限。并发的提问（四个引擎并行）不会一起挤过上限，这有测试。
- **单次最高估算**（预留额）由该引擎的单价算出：5 次搜索 + 60,000 个输入 token + 4,096 个输出 token。按内置单价，
  OpenAI 与 Anthropic 约 0.058 美元，Perplexity 约 0.021，Gemini 约 0.091。实际花费通常远低于它。
- 回答回来后按用量结算：预留退回，实际估算计入 `spent`。
- **到上限就停**：这次监测标为“因费用上限停止”，没问的问题不问；面板与设置页提示，系统状态的“数据源同步”给出
  警告（错误码 `cost_limit`）；本月之后的定时监测不再开始，下个月的第一次到期检查恢复。
- **失败的请求怎么记账**：对方明确拒绝的（4xx / 5xx，各家都不计费）与根本没连上的，记 0，预留退回；**超时**的可能
  已被对方计费，按预留额全额计入（宁多勿少）；回了 200 但没有可用回答的（拒答、空回答），按返回的用量计入。
- 一次回答的实际估算若高于预留额（比如模型搜了很多次），照实际计入，所以累计值可能比上限多出这一点差额；下一次
  预留就过不去了。
- **估算不是账单**：不计各家的免费额度（Gemini 每月前 5,000 次搜索免费）、阶梯价（Anthropic 超过 10 万 token 的
  提示词更贵）、缓存折扣与服务档位的差别（Perplexity 的 `fast` 档按 2 倍计，内置单价已按 2 倍写）。Perplexity
  返回了费用就直接用它的。设置页与部署说明都写明以各家账单为准，并建议在各家后台另设消费上限。

## 判定

- 文本先做 NFKC 归一与小写。词的某一端是字母或数字（拉丁、西里尔、希腊、阿拉伯等用空格分词的文字）时，那一端
  要求词边界（`Acme` 不会命中 `Acmeology`）；中日韩文、泰文等不用空格分词的文字按包含（`Acme的产品` 算提到）。规范初稿（rev 421）写的是“拉丁字母或数字”，
  做的时候放宽到所有用空格分词的文字，规范随后改成一致（rev 422）。品牌词是站点的那一份（`site.brandTerms`），竞品词同样判定。
- 引用本站：引用链接的主机名去掉 `www.` 后，等于前台基础 URL 的主机名（同样去掉 `www.`）或以 `.` + 它结尾。
  没有设前台基础 URL 时一律算没有引用。
- 判定在收到回答时做一次并存下来；之后改了品牌词或竞品词，旧结果不重算（原文 90 天后就没有了，重算不了全部）。
- 每条结果最多存 50 个引用链接，只存 http(s) 地址，同一个地址只存一次。
- “本月还没到上限”的判断：最便宜的那个引擎的预留额还放得下。

## 数据

`geo_prompts`（问题）、`geo_runs`（一次监测：状态、来源、问了多少、成功 / 失败 / 跳过多少、花了多少、为什么停）、
`geo_results`（一个问题 × 一个引擎的一条结果：判定、竞品、引用链接、原文、用量、估算费用、失败原因）、`geo_spend`。
结果里另存问题当时的文字；问题删除后结果的 `prompt_id` 置空，趋势照算。每天的清理任务把 90 天前的原文与引用链接
清空，把 490 天前的监测整条删掉（模块关闭时照样清理）。

## 面板与页面

- GEO 页签的“AI 引用监测”面板（`citations.svelte`）：两张折线图（提及率、引用率，横轴是各次监测）、各引擎的汇总、
  每个问题在各引擎最近一次的结果、竞品与域名的排行、最近一次监测的状态。本月费用与上限只给能管理设置的账号。
- `/insights/geo/prompts`：问题库（`insights.view`）。
- `/insights/geo/prompts/[id]`：一个问题在各引擎最近一次的回答原文与引用链接，以及它的历次结果（`insights.view`）。
- 设置页用“监测引擎”“引用监测”两张卡片换掉了“其他数据源”的占位。
- 系统状态的“数据源同步”多一项 `citations`（至少一个引擎测试通过且设了上限才列出）：最近一次监测失败或因上限
  停止时警告；超过一个周期又 3 天没有完成的监测算迟。

## 与原先设想不同的地方

- 0054 的一览里写“各引擎的监测适配器（联网搜索）”，没有写接口。Perplexity 与 Gemini 实际用的都不是一年前常见的
  那个接口（见上）。
- 规范原先在第 24 章就列了 `geo_prompts`、`geo_runs`、`geo_results`，照用；只多一张 `geo_spend`。

## 没有验证的（留给第 8 项）

- **四家的真实接口一次都没有调过**：全部是按文档写的本地替身。要核对的有：请求能否被接受（特别是 OpenAI 的
  `max_output_tokens` 与 `search_context_size`、Anthropic 的 `anthropic-version: 2026-10-21`、Gemini 的
  `Api-Revision: 2026-05-20`）、响应里引用与用量的字段是否如文档、内置的四个模型名是否可用。
- Gemini 列出模型的接口用 `x-goog-api-key` 头部是否可行（文档的例子用的是 `?key=`，那会把密钥放进地址，没有采用）；
  坏密钥时它答什么。
- 各家对余额不足、限速的真实应答是否被归到了对的错误类别。
- 估算费用与各家账单差多少。
- 7:15 的定时检查真正到点。

## 没有做的

- 不做“也算本站的域名”清单（所有者选了只认前台域名）；不做按语言或按问题分组的趋势；不做 80% 预警。
- 不重问失败的提问，不做流式回答，不存各家返回的搜索词。
- 引用监测的数据没有进 Management API，也没有进仪表盘卡片（第 7 项的三张卡片不含它）。
