# 0074 `ai` 模块骨架与 AI 供应商

- 状态：已采纳（2026-12-30）
- 涉及：规范第 3 章（实例配置“运营”：AI）、第 4 章（模块表、模块开关）、第 14 章（AI 供应商、引用监测引擎）、
  第 19 章（健康检查：AI 供应商）、第 24 章（表）、第 25 章（默认值）、第 28、29 章；规范主本 rev 489–495
- 属于 [0073](0073-v1-3-order.md) 的第 1 项

## 背景

1.3 的后面七项（事实库、写作、翻译、看板联动……）都要调用大模型。这一项先把地基做好：`ai` 成为一个可开关的
模块；管理员能接入供应商；所有调用走同一个入口，有记录、有估算费用、有月度上限。写作与翻译本身不在这一项里。

规范原文把 AI 供应商与引用监测的引擎写成“完全分开，各填各的密钥”。所有者提出：同一家的密钥不想填两遍，
要能“从引用监测带入”。规范先按这个改了，再写代码。

## 决策

### 模块

- 清单 `apps/cms/src/lib/server/modules/ai/manifest.ts`：`ai`，版本 `1.3.0`，依赖 `posts`、`site`，迁移集 `ai`。
- 两个权限：`ai.use`（“使用 AI”，内容类，编辑角色在模块第一次生效时得到；写作与翻译合用这一个）与 `ai.manage`
  （设置类，只有管理员：供应商、密钥、默认模型、月度上限、用量与调用记录）。这一项里 `ai.use` 还没有页面用到它，
  留给第 3、5 项。
- 菜单多一个“AI”入口（“客户与增长”一组，排在“看板”之后），只有 `ai.manage` 看得到；两个页签：“供应商”
  （`/ai`）与“用量”（`/ai/usage`）。
- 升级：核心迁移 `0013_ai_starts_off.sql` 把旧实例上由预设存下、从未生效过（`editor_granted_at IS NULL`）的 `ai`
  开关关掉，并写一条审计记录（`site.module_disable`，`reason: upgrade`，`version: 1.3`）。做法与 1.1 的 `insights`
  （[0055](0055-insights-base.md)）相同。新实例按预设，一装好就是开启的。
- 实例配置多一节 `ai`：只有 `monthlyLimit`（美元，精确到分；`null` 表示不设）。供应商、密钥、模型都**不是**配置，
  不进导出文件，也不能从配置文件导入。

### 供应商

- 两种接口：OpenAI 兼容接口（Chat Completions；OpenAI、DeepSeek、Google 的兼容入口、各类网关都走它）与
  Anthropic 接口（Messages）。与引用监测一样不引入 SDK，每次调用就是一个 HTTPS 请求（[0060](0060-citation-monitoring.md)
  的理由照旧：依赖少、许可证清单不变、请求里有什么一目了然）。
- 表 `ai_providers`：名称、接口类型、Base URL、加密的密钥、密钥末四位、模型清单、来源、测试结果。最多 10 个
  供应商，每个最多 10 个模型。
- 密钥用 `ENCRYPTION_KEY` 做 AES-256-GCM 加密后保存；保存后不再显示，页面只拿得到末四位；审计日志、配置导出、
  调用记录、系统状态里都没有密钥。
- Base URL 只接受公网 HTTPS 地址；每次请求都经 `security/outbound.ts` 的检查（解析出的地址必须是公网地址、
  连接钉在检查过的地址上、不跟随跳转、有超时与大小上限）。本机或内网的模型服务（如 Ollama）因此不能直接接入，
  要经一个公网 HTTPS 入口。
- 每个模型可以填输入、输出单价（美元 / 百万 token）。不填时用内置价目表（`#lib/ai.ts` 的 `AI_MODEL_PRICES`，
  2026-12-30 各家价格页上的数字）；价目表里也没有的模型是“未估价”：照常能调用，费用记 0 并标明未估价，
  月度上限管不到它。
- 写作与翻译各选一个默认的“供应商 + 模型”（设置键 `ai.defaults`），只能选已通过连接测试的供应商。
- **测试连接**：先读供应商的模型列表（不花钱，能证明密钥）；列表里没有已登记的模型时照样算通过，但会指出是哪几个。
  供应商没有模型列表接口（403 / 404 / 405 / 501）时，改发一条极短的消息（最多 16 个输出 token），这一次是真调用，
  照常记录与计费。
- 换密钥、换地址或换接口类型后要重新测试；只改名称、模型或单价不用。

### 从引用监测带入

- “供应商”页在看板模块开启、且引用监测里至少有一个已通过测试的可带入引擎时，多出“从引用监测带入”一栏；
  否则这一栏不出现。
- 可带入的是 OpenAI、Anthropic、Google Gemini、DeepSeek。Perplexity 的接口自带联网搜索，没有普通的对话接口，不能带入。
- 带入时把引擎的密钥解密、再重新加密存进新的供应商——是**一份副本**，不是引用。之后两边互不影响：在引用监测里
  改密钥、删引擎，供应商照旧；删供应商，引擎照旧；费用与上限分开算。
- 引擎换了密钥之后，在带入的供应商上点“重新带入”，把新密钥再复制一次；供应商的其余设置不变，要重新测试
  （页面会紧接着测）。
- 一个引擎只能带入一次；带入的供应商删掉后可以再带入。

### 调用入口、记录与费用

- 唯一的入口是 `modules/ai/calls.ts` 的 `aiComplete(db, services, input)`。它选出供应商与模型（任务的默认值，或
  调用方指定的）、按最高估算预留费用、发请求、记录、结算。它不抛异常，失败以 `{ ok: false, error }` 返回。
- 表 `ai_calls`：每次调用一行——时间、用途（`writing` / `translation` / `test`）、谁、供应商（名称另存一份，
  供应商删掉后记录还在）、模型、输入与输出 token、估算费用、是否估价、结果与失败原因、耗时。**不保存提示词与
  回答正文。** 保留 90 天，由每日清理任务删除。
- 表 `ai_spend`：按 UTC 自然月累计的估算费用。预留是一条带条件的更新语句，所以同时发起的多个调用不会合起来
  冲过上限。
- 月度费用上限可以不设（只记录）。设了之后，调用前按“输入字节数 + 最多输出 token”估出上限预留；预留后会超过
  上限的调用在发出之前就被拒绝，原因是 `cost_limit`，并记一条失败的调用记录。未估价的模型不受上限约束。
- 供应商限速或暂时不可用时自动重试一次。超时的调用按预留的全额计入（供应商可能已经算过钱）。
- 费用是估算，以供应商账单为准；页面上写明了这一点。

### 与引用监测共用的部分

抽成了共用文件，没有复制：

- `lib/server/spend-ledger.ts`：按月累计与预留的账本，`geo_spend` 与 `ai_spend` 各用一份。
- `lib/server/provider-api.ts`：读 JSON 的小工具、把各家的错误归成同一组原因、Anthropic 的接口版本号。
- `security/outbound.ts` 的 `fetchChecked` 多了 `POST` 与请求体。

`geo-engines.ts`、`geo-spend.ts` 改为引用它们，对外的函数名与行为不变，引用监测原有的测试全部照旧通过。

### 系统状态

健康检查多一项“AI 供应商”（Management API 的 `checks.aiProviders`，只在模块启用时出现）：没有供应商时是 `ok`
加 `not_configured`；写作或翻译的默认供应商未通过测试（`default_untested`）、默认供应商最近一次调用因密钥、余额或
权限被拒（`default_refused`）、本月费用已达上限（`cost_limit`）时是 `warn`。它从不 `fail`。

### 所有者的选择（2026-12-30，十一项）

1. 写作与翻译合用一个权限“使用 AI”。
2. 后台菜单单独一个“AI”入口。
3. 一个供应商可以登记多个模型。
4. 可带入的引擎是 OpenAI、DeepSeek、Anthropic、Gemini 四家。
5. 没有可带入的引擎时，带入入口不出现。
6. 月度费用上限可以不设；不设就只记录。**这改了规范第 25 章原来的默认值**（原文是“未设上限时不允许调用”；
   引用监测那边不变，仍然是未设上限不运行）。
7. 价目表里没有的模型可以不填单价，记为“未估价”。
8. 调用记录不保存正文，保留 90 天。
9. 测试连接先读模型列表，没有列表再发一条短消息。
10. 系统状态增加“AI 供应商”一项，不做“已用 80%”之类的提前警告。
11. Base URL 一律只接受公网 HTTPS 地址。

### 实现时自己定的几件事

- 换 Base URL 或接口类型时必须重新填写密钥：已保存的密钥不会被发到不是为它填的地址上。
- 带入时给新供应商配的是适合写作的模型（OpenAI `gpt-6.2-sol`、Anthropic `claude-opus-5-6`、Gemini `gemini-helium`、
  DeepSeek `deepseek-v4-pro`），不是引用监测在用的那个；带入后可以改。
- 默认供应商换了密钥、还没重新测试时，默认值保留，但调用被拒（`provider_untested`），系统状态给出警告；只有供应商
  或模型被删掉时才清空默认值。
- OpenAI 自己的接口用 `max_completion_tokens`，其他兼容接口用 `max_tokens`；服务端明确说不认其中一个时，用另一个
  名字再试一次。
- 不向 Anthropic 发 `thinking`、`temperature` 之类的参数：现在的模型自己决定思考，后者会被拒绝。
- 环境变量 `BLUEPAX_AI_ENDPOINT`（只用于开发与测试）：这个地址之下的 Base URL 可以是 http 与本机地址，带入的引擎也
  改到这里调用。生产环境不要设置。

## 查证过的接口事实（2026-12-30）

- Anthropic（platform.claude.com 文档）：`POST /v1/messages`，请求头 `x-api-key` 与 `anthropic-version: 2026-10-21`；
  `stop_reason` 有 `max_tokens`、`refusal`；用量字段 `input_tokens`、`output_tokens`、`cache_creation_input_tokens`、
  `cache_read_input_tokens`；`GET /v1/models` 列模型。价格（每百万 token，输入 / 输出）：Fable 5.2 $8 / $40，
  Opus 5.6 与 5.5 $4 / $20，Sonnet 5.6 与 5.5 $2 / $10，Haiku 5.5 $0.10 / $0.50（提示不超过 10 万 token 时）。
- OpenAI（developers.openai.com/api/docs）：Chat Completions 的 `max_tokens` 已弃用，改用 `max_completion_tokens`；
  用量字段 `prompt_tokens`、`completion_tokens`；`finish_reason` 有 `length`、`content_filter`；拒绝写在
  `message.refusal`。价格：gpt-6.3-astra $8 / $40，gpt-6.2-sol $2 / $10，gpt-6.1-terra $1 / $5，gpt-6-luna $0.10 / $0.50。
- DeepSeek（官方 API 文档）：兼容接口的 Base URL 是 `https://api.deepseek.com`（路径里没有版本号）；
  价格：deepseek-flash $0.30 / $1.20，deepseek-v4-pro $1.32 / $3.96。
- Google Gemini（aistudio.google.com/docs）：OpenAI 兼容入口 `https://generativelanguage.googleapis.com/v1beta/openai`
  （Google 标为 beta），模型列表里的名字带 `models/` 前缀；价格：gemini-4-carbon $4 / $20，gemini-4-neon $3 / $15，
  gemini-helium $1.5 / $7.5，gemini-3.8-flash $0.75 / $3.75（2027-01-01 起 $1.5 / $7.5，价目表按后者）。

各家有高峰价、缓存折扣时，价目表取高的一档：估算宁高勿低。

## 测试

- 单元测试（`modules/ai/ai.test.ts`、`routes/(app)/ai/access.test.ts`、`packages/presets/src/ai.test.ts`）：两种接口的
  请求与应答、地址检查、密钥加密且不出现在页面数据 / 审计 / 导出里、测试连接的几种结果、默认模型、带入后两边
  互不影响与重新带入、调用记录不含正文、月度上限（含同时发起的调用）、未估价模型、系统状态、每个页面与动作的
  权限、升级迁移只关一次。
- 供应商全部是本地替身 `e2e/fake-ai.ts`（也可以单独启动给开发用）：没有任何请求离开本机，没有花钱。
- E2E（`e2e/v1-3.spec.ts`）：开关模块 → 手工添加供应商 → 测试连接 → 选默认模型 → 从引用监测带入 → 重新带入 →
  用量与调用记录 → 月度上限 → 删除 → 编辑账号看不到。
- 因为 `ai` 有了代码而改的旧测试：`packages/db/src/migrate.test.ts`（核心迁移 13 → 14）、
  `module-switches.test.ts`、`routes/(app)/menu.test.ts`、`system/status.test.ts`、`packages/cms-client` 的样例、
  `e2e/m4.spec.ts`（不再有“尚未提供”的模块）。

## 影响

- 真实的供应商接口一次都没有调过，要到第 8 项的真实验收（Anthropic 一家，加一家 OpenAI 兼容接口）。Gemini 的
  兼容入口是 beta，1.3 的真实验收不包括它。
- 内置价目表是 2026-12-30 的数字，会过时；过时了由管理员在模型后面填单价，或在后续版本里更新价目表。
- 后面各项调用模型只走 `aiComplete`；要用 `ai.use` 把关的页面与动作由它们自己加。

## 补记（2026-12-31，见 [0081](0081-v1-3-review-fixes.md)）

独立审查之后改了几处，上文是 2026-12-30 定下时的原样：

- “从引用监测带入”与“重新带入”读的是监测引擎的密钥，所以除了 `ai.manage` 还要有 `insights.manage`；没有后者的账号
  看不到这一栏。
- 带入之后改过 Base URL 或接口类型的供应商不再算带入的（保存时清掉来源），不能“重新带入”；“重新带入”自己也再核对
  一次地址与接口类型是不是该引擎的官方值，不是就拒绝（`not_imported`）。免得把监测引擎的密钥发到别的地址。
- 费用：有单价的模型，回答里没有用量（或写成 0）时按发出的文字与回答的文字估算，不超过预留额；不只是超时，请求发出
  之后才失败的（回答中断或读不出来）也按预留额计入。还没收到任何响应头就断开的连接仍记 0。
- 一个模型的输入与输出单价要么都填、要么都不填，只填一个被拒绝（`price_pair`），内置模型也一样。
- `BLUEPAX_AI_ENDPOINT` 在构建出来的实例里被忽略，除非同时设了 `BLUEPAX_INSIGHTS_SCHEDULES=off`（测试运行的标志）。
- 预留与写调用记录放进同一个事务；数据库出错时 `aiComplete` 回 `unavailable`，仍然不抛异常。每日清理先关掉没有结束
  的调用记录。

## 补记（2026-12-31，菜单与页签）

上文“模块”一节写的“‘AI’入口只有 `ai.manage` 看得到；两个页签”后来变了：有 `ai.use` 的账号也看得到“AI”，页签增至
六个。见 [0075](0075-ai-facts-and-prompts.md)、[0076](0076-ai-writing.md)、[0078](0078-ai-translation.md)。
