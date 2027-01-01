# 0085 内置爬虫从 20 个增加到 42 个

- 状态：已采纳（2027-01-01）
- 涉及：规范 rev 580 第 14 章“AI 爬虫统计”的两段。沿用 [0057](0057-crawlers-and-redirect-hits.md) 的列表、核验与
  同步做法，补充它的名单

所有者在看板的“AI 爬虫访问”里发现没有国内的搜索引擎与 AI 爬虫，Google 的也不全。内置名单因此增加 22 个，标准不变：
**名称要有运营方自己的公开说明，只有第三方提到的不收。** 2027-01-01 逐个打开官方页面与地址段文件核对。

## 新增的 22 个

| 名称                  | 运营方       | 用途     | 核验                                                                                | 官方页面                                                                |
| --------------------- | ------------ | -------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Baiduspider           | 百度         | engine   | 反向 DNS：`.baidu.com`、`.baidu.jp`                                                 | `help.baidu.com/question?prod_id=99&class=476&id=2996`                  |
| Sogou web spider      | 搜狗         | engine   | 无法核验                                                                            | `zhanzhang.sogou.com/index.php/help/spider`                             |
| 360Spider             | 360          | engine   | 网页上列出的 6 个地址段                                                             | `www.so.com/help/spider_ip.html`                                        |
| YisouSpider           | 神马（阿里） | engine   | 反向 DNS：`.crawl.sm.cn`                                                            | `zhanzhang.sm.cn/open/optimizaGuide`                                    |
| PetalBot              | 华为         | engine   | 反向 DNS：`.petalsearch.com`                                                        | `webmaster.petalsearch.com/site/petalbot`（核对当天打不开，见下）       |
| YandexBot             | Yandex       | engine   | 反向 DNS：`.yandex.ru`、`.yandex.net`、`.yandex.com`                                | `yandex.com/support/webmaster/en/robot-workings/check-yandex-robots`    |
| DuckDuckBot           | DuckDuckGo   | engine   | `https://duckduckgo.com/duckduckbot.json`                                           | `duckduckgo.com/duckduckgo-help-pages/results/duckduckbot`              |
| BraveSearchBot        | Brave        | engine   | `https://search.brave.com/crawler/bravesearchbot.json`                              | `search.brave.com/help/brave-search-crawler`                            |
| KimiBot               | 月之暗面     | training | `https://www.kimi.ai/policies/kimibot.json`                                         | `www.kimi.com/policies/kimi-crawlers`                                   |
| Kimi-SearchBot        | 月之暗面     | search   | `https://www.kimi.ai/policies/kimi-searchbot.json`                                  | 同上                                                                    |
| Kimi-User             | 月之暗面     | user     | `https://www.kimi.ai/policies/kimi-user.json`                                       | 同上                                                                    |
| HySpider              | 腾讯（混元） | training | `https://hy.tencent.com/policy/hyspider.json`                                       | `hunyuan.tencent.com/polices/hy-crawlers`                               |
| GoogleOther           | Google       | other    | `https://developers.google.com/static/crawling/ipranges/common-crawlers.json`       | `developers.google.com/crawling/docs/crawlers-fetchers/` 下的两页       |
| Google-CloudVertexBot | Google       | other    | 同上                                                                                | （`google-common-crawlers`、`google-user-triggered-fetchers`）          |
| Google-Agent          | Google       | user     | `https://developers.google.com/static/crawling/ipranges/user-triggered-agents.json` | 同上                                                                    |
| Google-GeminiNotebook | Google       | user     | 无法核验                                                                            | 同上                                                                    |
| Amzn-SearchBot        | Amazon       | search   | `https://amzndevresources.com/amazonbot/searchbot-ip-addresses.json`                | `developer.amazon.com/docs/amazonbot/amazonbot`                         |
| Amzn-User             | Amazon       | user     | `https://amzndevresources.com/amazonbot/amznuser-ip-addresses.json`                 | 同上                                                                    |
| MistralAI-Index       | Mistral      | search   | `https://mistral.ai/mistralai-index-ips.json`                                       | `docs.mistral.ai/robots`                                                |
| MistralAI-Training    | Mistral      | training | 无法核验                                                                            | 同上                                                                    |
| Meta-WebIndexer       | Meta         | search   | 无法核验                                                                            | `developers.facebook.com/documentation/sharing/webmasters/web-crawlers` |
| Claude-Agent          | Anthropic    | user     | 无法核验                                                                            | `support.claude.com/en/articles/18234133`                               |

- **Baiduspider** 的渲染、图片、视频等变体的 UA 都包含这个名称，合在一起统计。它少数地址（如 `123.125.66.120`）的
  主机名不能正向解析回来，会计入未核验。
- **搜狗**官方只要求反查一步，而它的主机名解析不回原地址。反查的结果由地址的持有者自己填写，谁都能写成
  `*.sogou.com`，所以不为它放宽“两步都要对上”的规则，记为无法核验。
- **YisouSpider** 官方写了名称，没写核验办法。它的地址反查是 `shenmaspider-….crawl.sm.cn`，正向解析能对上，而 `sm.cn` 是
  神马自己的域名：两步都对上就说明地址属于神马，所以用反向 DNS。抽查了两个地址。
- **PetalBot** 是唯一没有看到官方原文的：官方页面当天整站返回 500，名称与 UA 取自搜索引擎收录的该页摘要。六个抽查的地址里
  五个的主机名带 `petalbot`，其中两个能正向解析回来，所以一部分真实的访问会计入未核验。页面恢复后应再核对一次。
- **Kimi** 的页面写的是 `www.kimi.com` 上的文件，在中国以外会跳转到 `www.kimi.ai`。读取地址段不跟随跳转，所以直接用跳转后的地址；
  读不到时沿用随版本带的。
- **GoogleOther** 由 Google 各产品团队共用，训练也在其中，不归入任何一种单一用途。**Gemini 的训练与 AI 摘要没有单独的爬虫**，
  用的是 Googlebot，统计上分不出来。
- **Google-GeminiNotebook** 接替了 2026-08 停用的 `Google-NotebookLM`；Google 没有写明它用两份文件中的哪一份。
- **Claude-Agent** 的地址公布在 `https://claude.com/.well-known/sail`，是 TOML，不是现有读取办法认的 JSON，先不核验。

## 只列在网页上的地址段

360 与字节把地址段写在给人看的网页上，没有数据文件。它们的核验方式仍是“官方公布的 IP 段”，但地址段写在
`crawler-list.ts`（`listed-ranges`，带官方页面与核对日期），不每天读取，列表页写明“取自官方网页、不自动更新”。没有去解析
网页：版式一变就会读错，而读错的地址段会把别人判成已核验。

原有的 **Bytespider** 因此从“无法核验”改为按地址段核验：0057 时没找到官方页面，这次找到了
（`zhanzhang.toutiao.com/docs/intro/26899`，10 个地址段）。官方只说它是头条搜索的爬虫；名单里它的用途仍是 `training`，改成
`engine` 会让已经禁止它的站点的 robots.txt 悄悄放行。

## 没有收的

- **豆包、DeepSeek、通义千问、元宝（联网检索）、文心、智谱**：没有找到运营方的爬虫说明。网上流传的 `Doubaobot`、`DeepSeekBot`、
  `QwenBot`、`YuanbaoBot`、`ERNIEBot`、`ChatGLM-Spider` 只有第三方来源，各处写法也不一致。收进来若名称不对，看板会一直显示 0，
  让人以为它们没有来过。管理员在日志里看到时可以自己添加。
- **xAI（Grok）、Cohere、Manus**：没有官方名称，或官方说现在没有爬虫。
- 广告、购物、网页检测类（AdsBot-Google、OAI-AdsBot、Storebot-Google 等）与地区性的搜索引擎（Naver、Seznam、Kagi）：有官方说明，
  但与这块面板要回答的问题关系不大。

## 升级

- 每次启动的同步会补上新的行：统计、不禁止。**robots.txt 不变**，没有数据库迁移。前台的名单取自 `GET /seo/crawlers`，
  1 小时内自动更新，SDK 与前台都不用升级。
- **管理员已自行添加的同名爬虫**（不分大小写）改为内置：名称、规则用内置的，两个勾保留，不再占用 50 个的名额。
- **例外**：搜索引擎的爬虫不能逐个禁止。管理员若已经自己添加并禁止了它（PetalBot、YandexBot 常见），收为内置会让 robots.txt
  悄悄放行，所以那一行保持是管理员自己的、照旧禁止；取消禁止或删除之后，下次启动才变为内置的。
- 名称不同、关键字相同的自建爬虫（如名称 `Baidu`、关键字 `Baiduspider`）不合并；关键字一样长时内置的在前，此后的访问记在内置的名下。
- 原来自建的名称大小写与内置的不同时，已有的计数留在原来的写法下，看板上会有两行，直到它们过了保留期。

随版本带的地址段同一天全部重新读取了一遍。

## 没有验的

真实爬虫的访问没有在线上看过；判断依据是官方页面、地址段文件与抽查的 DNS。
