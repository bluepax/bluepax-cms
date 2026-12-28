# 0063 引用监测的第五个引擎：DeepSeek

- 状态：已采纳（2026-12-24）
- 涉及：规范 rev 435 → 440 第 14 章“引用监测引擎”及其后各段（五个适配器、固定地址多一个 `api.deepseek.com`、
  DeepSeek 的搜索不能指定地区也不能要求必须搜索、它的搜索不另收费且内置单价取高峰时段的价格、估算不计分时段的
  价格）。在 [0060](0060-citation-monitoring.md) 的四个引擎之外加一个，费用上限沿用 0060 与
  [0062](0062-v1-1-review-fixes.md) 的全部做法，范围仍是 [0054](0054-v1-1-order.md) 的 1.1

0060 内置了 OpenAI、Anthropic、Perplexity、Google Gemini 四个监测引擎。所有者问为什么没有 DeepSeek，查过它的
官方文档后决定加上（2026-12-24）。Perplexity 保留不动：不用它的站点不填它的密钥即可。

## 接口（2026-12-24 对照官方文档核对）

读过的页面（`api-docs.deepseek.com`）：`/guides/web_tools/`、`/api/create-chat-completion`、`/quick_start/pricing`、
`/quick_start/error_codes`、`/quick_start/rate_limit`、`/api/list-models`、`/updates`、`/news/news261113/`、
`/guides/anthropic_api/`、`/guides/responses_api/`、`/guides/search/`。

DeepSeek 的联网搜索是 2026-11-13 开放的服务端工具，三种接口格式都能用。选 **Chat Completions**：

| 候选                                            | 引用链接在哪                                            | 结论                                                                                                      |
| ----------------------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Chat Completions（`POST /chat/completions`）    | `message.annotations[]` 的 `url_citation`，文档写明     | **采用**：这是它自己的格式，联网搜索的说明、字段与限制都以这一种写得最全                                  |
| Anthropic 兼容（`POST /anthropic/v1/messages`） | 文档没有说回答里有引用数组，请求里的 `citations` 被忽略 | 不用：能复用 Anthropic 适配器的只有请求，引用取不到                                                       |
| Responses 兼容                                  | 文档没有说有 `url_citation`                             | 不用：`web_search` 这个工具名在 `deepseek-flash` 上被忽略，要用它自己的工具名，与 OpenAI 适配器也共用不了 |
| 独立的 Search API（`/v1/tools/search`）         | —                                                       | 不用：那是原始的搜索结果，不是“AI 的回答”，而且每千次另收 0.75 美元                                       |

请求（不加 SDK，与另外四家一样直接调 REST）：

```json
{
  "model": "deepseek-flash",
  "messages": [{ "role": "user", "content": "<问题原文>" }],
  "thinking": { "type": "disabled" },
  "tools": [{ "type": "deepseek_web_search" }],
  "max_tokens": 4096,
  "stream": false
}
```

- 地址 `https://api.deepseek.com/chat/completions`（它的 OpenAI 兼容地址不带 `/v1`），`Authorization: Bearer`。
- **模型只能是 `deepseek-flash`**：文档写明联网搜索用这个模型。设置页在模型一栏下面注明。
- **关闭思考**：不传 `thinking` 时默认开启，那就成了“深度思考搜索”（回答前最多约 20 次工具调用），费用与耗时都
  高得多，也不是普通用户默认看到的回答。关闭时是“带引用的联网搜索”。
- **工具不带任何选项**：文档写明 `user_location`、`allowed_domains`、`blocked_domains` 都会被 400 拒绝，所以默认
  国家不传给它（与 Gemini 一样）。
- **不能要求必须搜索**：`tool_choice` 点名这个工具会 400，`required` 被当成 `auto`。是否搜索由模型自己决定——
  OpenAI 那里能写 `tool_choice: required`，这里做不到。模型没有搜索就回答时，回答里没有引用链接，这一条照常
  判定“有没有提到品牌”，“引用本站”自然是否。规范与部署说明都写了这一点。
- `web_search_options` 会 400，不传。`temperature` 等在声明了联网工具时被忽略，不传。
- `max_tokens` 限的是每一步推理的输出，不是整轮的总输出；仍设 4,096，其余靠预留额兜底（见下）。
- 非流式请求在等待时会先收到若干空行、再收到 JSON：JSON 解析本来就容许前导空白，替身也照这样回答。

回答：

- 正文在 `choices[0].message.content`。
- **引用只取 `message.annotations[]`**：每项 `{"type":"url_citation","url_citation":{"url","title","start_index","end_index"}}`，
  没有引用时整个字段省略。`message.server_tool_calls[].calls[].sources` 是搜索**找到**的网页，不是回答**引用**的，
  不取——取了会把“搜到过本站”误记成“引用了本站”。
- `finish_reason`：`stop` 是完整回答；`length` 是被截断的回答，照常判定（它说了什么就是什么）；`content_filter`
  （内容被过滤，正文为空）、`insufficient_system_resource`、`aborted` 都不算可用的回答，记 `no_answer`，按返回的
  用量计费。
- 生成开始之后才出的错，HTTP 状态仍是 200，正文是 `{"error":…,"usage":…}`：同样记 `no_answer`、按用量计费。
- 用量：`usage.prompt_tokens`（含缓存命中与未命中）、`usage.completion_tokens`、`usage.server_tool_use.tool_search`
  （搜索次数，全为 0 时省略）。
- 错误：401 密钥错、402 余额不足、422 参数不对、429 超过并发、500 / 503 服务端。`geoErrorOf` 原先不认识 422，
  现在与 400 一样归为“请求不被接受”（模型名写错时文档说回 400）。402 早已归为“余额”。
- “测试连接”是 `GET /models`，不花钱，与另外四家一样。

## 费用

- **联网搜索本身不收费**：价目页写明，自北京时间 2026-11-18 12:00 起，模型触发的搜索与抓取不再单独计费，搜到的
  内容进入上下文、按 token 计。所以内置的“每千次搜索”单价是 0；搜索次数照样记下来。
- **内置单价按高峰时段写**，每百万 token：输入 0.30 美元、输出 1.20 美元。它的价目是分时段的：

  | `deepseek-flash`，每百万 token | 非高峰 | 高峰  |
  | ------------------------------ | ------ | ----- |
  | 输入，命中缓存                 | 0.003  | 0.006 |
  | 输入，未命中缓存               | 0.15   | 0.30  |
  | 输出                           | 0.60   | 1.20  |

  高峰是周一至周五 UTC 1:00–4:00 与 6:00–10:00（中国法定假日除外），其余时间减半。估算不分时段、不计缓存，一律
  按“高峰、未命中缓存”算：**只会高估，不会低估**。每天 UTC 7:15 开始的定时监测正好落在高峰时段里，所以这个
  单价对定时监测来说就是实价。

- **预留额与另外四家同一个算法**（5 次搜索 + 60,000 个输入 token + 4,096 个输出 token）：按内置单价是
  22,916 个百万分之一美元，约 0.023 美元。
- 预留额仍不是严格上界（0060 已说明）：`max_tokens` 只限每一步，搜到的内容多时输入也可能超过 60,000 个 token。
  超出的照实计入，下一次预留就过不去了。真实的差距留给真实验收（R20）。
- 0062 修好的那一组行为都不分引擎，对 DeepSeek 同样成立，并各有一条专门的测试守住（`geo.test.ts`
  “holds DeepSeek to the monthly limit like every other engine”）：别的引擎失败不拖累它、它失败不拖累别的；到
  上限就停、本月不再自动监测；中断留下的预留额按已花费记；每次提问前重看模块开关与引擎。

## 与另外四家不一样的地方

| 方面           | DeepSeek                                            | 另外四家                                  |
| -------------- | --------------------------------------------------- | ----------------------------------------- |
| 能否要求搜索   | 不能，模型自己决定                                  | OpenAI 可以（`required`）；其余没有这样写 |
| 默认国家       | 不传（接口不接受）                                  | Gemini 也不传；其余三家传                 |
| 搜索的费用     | 不收，只按 token                                    | 都按次收（Perplexity 直接给出总费用）     |
| 单价           | 分时段，内置取高峰价                                | 不分时段                                  |
| 余额不足       | 402                                                 | OpenAI 是 429，Anthropic 是 402           |
| 回答之后才出错 | 状态 200 + `error`                                  | 没有这种情况                              |
| 可用的模型     | 只有 `deepseek-flash`                               | 各有多个                                  |
| 搜索引擎       | DeepSeek 自己的搜索，结果可能偏中文站点（没有验证） | 各家自己的                                |
| 网络           | 中国大陆的服务，大陆服务器一般连得上（没有验证）    | 大陆服务器一般连不上                      |

## 图表多了一条线

0055 定的是“一张图最多四个序列，四个序列色”。五个引擎都接入时，趋势图要画五条线，否则排在最后的 DeepSeek 正好
画不出来。所以序列上限改为五个，加第五个序列色（浅色 `#ee7fac`、深色 `#e24d8b`，就是那套配色的第五槽）。
用 0055 同一个校验脚本（dataviz 的 `validate_palette.js`）校验五色：浅色（白底）明度带、彩度、相邻色的色觉差异
（最差 ΔE 11.8）与正常视觉差异（最差 20.5）通过，对比度有四色低于 3:1——与原来一样靠图例、提示框与图下的数据表
补足；深色（`#171717`）五项全过。

## 数据与升级

- **没有迁移**。引擎是 `settings` 里 `insights.geo` 的一个键与 `geo_results.engine` 的一个文本值，库里没有枚举
  约束。已有的库升级后一切照旧：DeepSeek 在设置页多出一行“未设置”，不填密钥、不通过测试就不参与监测、不花钱。
- 实例配置与配置导出没有变化（密钥从不导出；频率、上限、竞品词不分引擎）。
- 系统状态的“数据源同步”没有变化：它看的是“至少一个引擎通过测试”。
- 环境变量 `BLUEPAX_GEO_ENDPOINT`（只给开发与测试）下 DeepSeek 的替身地址是 `<base>/deepseek`。

## 替身

`e2e/fake-engines.ts` 多了 DeepSeek，并且**文档写明真实接口会拒绝的请求它也拒绝**（400）：工具带任何选项
（`user_location`、`allowed_domains` 等）、同一个工具声明两次、与别的工具同时声明、`tool_choice` 点名工具、
带 `web_search_options`、`response_format` 不是文本、带 `logprobs`、模型不是它的两个模型之一、`max_tokens` 不在
1–393,216 之间。余额不足回 402，回答前先发两行空行，`sources` 里放一个“搜到但没有引用”的本站地址——适配器要是
误把 `sources` 当引用，E2E 里 DeepSeek 的引用率就不是 0% 了。单元测试“gets along with a DeepSeek stand-in that
refuses what the real one refuses”让真实的适配器经 HTTP 对着这个替身走一遍，并逐条发那些该被拒绝的请求。

## 没有验证的（留给第 8 项后半段，验收清单 R20–R23）

- **真实接口一次都没有调过**，全部按 2026-12-24 的官方文档写。文档里没有一份完整的“Chat Completions + 联网搜索”
  的响应示例（完整示例只有 Messages 格式的），`annotations`、`server_tool_calls` 与 `usage` 的形状是按字段说明
  拼出来的：最需要用真实密钥核对的就是这一处。
- 搜到的内容是否计入 `usage.prompt_tokens`：价目页说“进入上下文、按 token 计费”，没有直接说在哪个字段里。
- 关闭思考时一次回答会搜几次、输入 token 一般多大，预留额（约 0.023 美元）够不够。
- 真实账单与估算差多少；模型不搜索就回答的比例；搜到的网页是否偏中文站点；大陆服务器能否连上。
- `GET /models` 的鉴权头部：列出模型那一页没有写，按其他页面一律用 `Authorization: Bearer`。

## 没有做的

- 不用“深度思考搜索”，不做按引擎开关思考的设置。
- 不为 DeepSeek 做分时段、分缓存的计价；不把定时监测挪到非高峰时段（那是所有引擎共用的时间）。
- 不删 Perplexity，不动“AI 引荐流量”的来源清单（DeepSeek 早已在里面）。
