# 0035 模块开关与 tracking 模块

- 状态：已采纳（2026-12-13）
- 涉及：规范第 2 章（实例配置“模块与区块”“运营”）、第 3 章（模块表、模块开关）、第 6 章（`GET /site`、`site.updated`）、
  第 8 章（追踪）、第 12 章（初始化、模块与权限第 3、5b 条）；M4 第 1 项（[0034](0034-m4-order.md)）。实例配置见 [0006](0006-instance-config-and-setup.md)，Webhook 见
  [0022](0022-webhooks.md)，示例前台见 [0014](0014-minimal-site-example.md)

> **2026-12-29 补记**：示例前台现在只要填了放行域名就放行，不再要求有容器或自定义代码（下面“示例前台”一节已改）。
> preview 上发现 Cloudflare 会自己往页面里加 Web Analytics 的脚本：后台填了 `static.cloudflareinsights.com` 也不起作用，
> 只能改前台代码。所有者决定放行名单完全由后台控制。预览页仍不放行：地址里带着预览令牌，会被统计服务记下来。

## 背景

M1 起就有模块注册表与 `instance_modules` 表：预设决定哪些可选模块开启，后台菜单、Delivery 接口（按 `operation.module`
答 404）、`/site` 的 `modules`、区块选择与系统状态都按“活动模块”工作。但开关只能在初始化时由预设或 YAML 决定，后台
没有入口；四个 1.0 的可选模块也都没有代码。第 12 章第 3 条（关闭可选模块后菜单、权限点、API、`/site` 字段、依赖它的
区块均不可用；重新开启数据仍在）与第 5b 条（编辑账号无法访问追踪）因此一直延后。

M4 第 1 项把通用的开关机制做出来，并用最小的可选模块 `tracking`（没有数据表、没有区块）走通它。后面的 `regions`、
`catalog`、`inquiries` 直接复用，不为某个模块写特例。

所有者 2026-12-13 的选择（七项都是推荐项，规范主本 rev 218 已写入第 3 章“模块开关”与第 8 章“追踪”）：

1. **尚无代码的模块**：开关页列出全部 6 个可选模块；这个版本没有代码的标“尚未提供”，开关不可用，预设写下的开启状态
   原样保留。否决“只列出有代码的模块”。
2. **关闭时的依赖**：还有活动模块依赖它时拒绝；内容里用着它的区块时给出数量并要求确认，确认后放行，区块留在内容里、
   不再输出。开启时，它依赖的模块没开则拒绝。否决“有内容使用就一律拒绝”和“级联关闭”。
3. **转化事件**：由各模块在清单里声明，追踪页的列表随活动模块变化；现在 4 个（`im_click`、`phone_click`、
   `email_click`、`search`），默认全开，`/site` 只给开着的事件 key。否决“在 tracking 模块里写死一张表”。
4. **自定义代码**：head、body 各 20 KB（按 UTF-8 字节），原样保存，只拒绝超长与控制字符；代码里重复出现已设置的
   容器 ID 时照常保存并警告。否决“清洗或解析 HTML”和“重复时拒绝保存”。
5. **前台 CSP 域名**：只收 https 主机名，可带 `*.` 通配与端口，最多 50 个；设置了容器 ID 时自动带上
   `https://www.googletagmanager.com`。否决“任意 CSP 来源表达式”。
6. **示例前台**：每次请求一个 nonce；没有追踪代码时策略不变。否决 `'unsafe-inline'` 与 `'strict-dynamic'`。
7. **编辑角色**：模块第一次生效时，内置的编辑角色得到它的内容权限点；之后的开关不再改动任何角色。否决“每次开启都
   授予”和“从不自动授予”。

## 决策

### 开关页与状态

- 入口在“设置 → 模块”（`/settings/modules`），权限点 `site.manage`（站点级设置，只有管理员）。
- 每个可选模块三个事实：`available`（这个版本注册了它的清单）、`enabled`（`instance_modules.enabled`）、`active`
  （开启、有代码、依赖的模块也都活动——即 `activeModules()` 的结果）。页面上的状态：已开启、已关闭、尚未提供、
  “已开启，但它依赖的模块未开启”。
- 切换由 `switchModule()` 完成，在一个事务里、拿着实例配置的咨询锁做：改 `instance_modules`、按需授予编辑角色、
  写审计（`site.module_enable` / `site.module_disable`）、发 `site.updated`。状态没变时什么都不写。
- 拒绝的情况（`ModuleSwitchError`，页面显示成句子）：`unknown_module`、`module_unavailable`（尚未提供）、
  `module_dependencies`（开启时依赖未开，列出模块）、`module_dependents`（关闭时仍被活动模块依赖，列出模块）、
  `confirm_required`（内容在用它的区块，带数量）。
- 确认：表单带回页面上显示的数量（`confirm`），与此刻的数量相同才放行；期间数量变了就再问一次。

### 关闭之后

| 方面       | 做法                                                                                                                                                                                              |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 菜单       | 布局只列活动模块清单里的菜单项（M1 已如此）                                                                                                                                                       |
| 权限点     | 每个请求把不活动的模块记在 `user.inactiveModules` 上；`can()` 对这些模块的权限点一律答否，管理员也一样；`requirePermission()` 先答 404 再谈 403。角色页不显示这些权限点，保存角色时原有的勾选保留 |
| 后台页面   | 模块自己的页面与表单动作都经 `requirePermission()`，所以对所有人 404                                                                                                                              |
| 接口       | Delivery 接口按 `operation.module` 答 404（M1 已如此）；Management API 目前没有属于可选模块的操作，第 8 项（`management-content`）加上时按同样的规则                                              |
| `/site`    | `modules` 不含它；它的字段不给（`tracking` 为 `null`）；`/site` 的 ETag 随之变化                                                                                                                  |
| 区块       | 它提供的区块、要它才有的区块功能不再出现在区块选择里，接口不输出、编辑器不能改（M1 的 `blockOffer` 已如此）；内容里的区块数据不动                                                                 |
| 后台任务   | `whileModuleActive(db, registry, id, run)` 包住任务处理函数：模块不活动时任务直接完成、不做事。`tracking` 没有任务，留给后面的模块用                                                              |
| 数据与设置 | 一律保留；重新开启后原样可用                                                                                                                                                                      |

“内容在用”的统计（`blockUsage()`）：已保存的页面语言版本（不论状态）里，含它提供的区块，或开着要它才有的区块功能
（`BLOCK_FEATURES`）的，按语言版本计数；工作副本不计。导航项指向可选模块的情况等有模块提供导航项时再计（第 4 项）。

### 编辑角色的权限

- `instance_modules` 加一列 `editor_granted_at`（core 迁移 0007）。模块第一次活动时，把清单里 `kind: 'content'` 的
  权限点加给内置的编辑角色并记下时间；有了时间就再也不授予——管理员之后从编辑角色里去掉的勾选，开关不会加回来。
- 三个时机：初始化（预设开启的模块）、后台开启、启动时（`grantArrivedModules()`：新版本带来了预设早已开启的模块的
  代码）。授予写审计 `site.module_editor_grant`，开关页的提示里列出加了哪些权限点。
- `tracking` 只有设置类权限点，所以编辑角色什么也得不到（第 12 章第 5b 条）。

### tracking 模块

- 清单：`id: tracking`，依赖 `site`；权限点 `tracking.manage`（设置类，只有管理员）；菜单“追踪”（`/tracking`）。
- 设置是实例配置的一节 `tracking`（存在 `settings` 表，随配置导出与无交互初始化）：

  | 字段             | 规则                                                                                                                                                         |
  | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
  | `gtmContainerId` | 空或 `GTM-` 加 4–12 位大写字母数字；小写输入转成大写                                                                                                         |
  | `headCode`       | 最多 20 KB（UTF-8 字节）；不得含控制字符（制表、换行、回车除外）；全是空白时存空串；其余原样保存                                                             |
  | `bodyCode`       | 同上                                                                                                                                                         |
  | `disabledEvents` | 关掉的事件 key。存“关掉的”而不是“开着的”，这样以后才到的模块，它的事件默认是开的；不活动模块的事件开关保持原样                                               |
  | `cspDomains`     | 每项一个 https 主机名：可带 `https://` 前缀、`*.` 通配与端口；不收裸 `*`、其他协议、路径、IP 地址、CSP 关键字；转小写、去重，存成 `https://host`；最多 50 个 |

- 表单提交的换行（CRLF）在保存前写成 LF，免得每保存一次代码就变一次。
- 警告：`headCode` 或 `bodyCode` 里出现已设置的容器 ID（不分大小写）时，照常保存，页面显示警告，直到改掉为止。
- 审计 `tracking.update`：记改了哪些字段、容器 ID、域名与关掉的事件；**不记代码本身**。有改动才写审计并发
  `site.updated`。
- 模块关闭期间设置保留；页面与动作 404。

### 转化事件

- 清单字段 `conversionEvents: [{ key, label }]`（`label` 是后台文案的消息 key）；注册表检查 key 的格式与跨模块唯一。
- 现在的声明：`site` 模块 `im_click`、`phone_click`、`email_click`（联系方式都在站点设置里）；`api` 模块 `search`
  （站内搜索的接口属于 `api`）。询盘提交等事件由后面的模块自己声明。
- 事件怎么命名、怎么上报由前台决定；CMS 只给开关。

### `GET /site` 的 `tracking`

模块活动时：

```json
{
  "gtmContainerId": "GTM-ABC1234",
  "headCode": "…",
  "bodyCode": "…",
  "events": ["im_click", "email_click", "search"],
  "cspDomains": ["https://www.googletagmanager.com", "https://px.example.com"]
}
```

- `gtmContainerId` 没设时为 `null`；`events` 是活动模块声明的事件里开着的；设置了容器 ID 时 `cspDomains` 以 GTM 的
  域名开头（不重复）。模块不活动时整个字段为 `null`。
- 代码原样给出，CMS 不输出、不执行、也不清洗：能改追踪设置的人（只有管理员）本来就是要在前台每个页面运行脚本。
  后台自己的页面从不加载这些代码。
- 拿到 Delivery Token 的人能读到这些代码——它们本来就会出现在每个公开页面里。

### 示例前台

- `hooks.server.ts` 为每个响应生成 nonce；`src/lib/server/tracking.ts` 把 `tracking` 变成 HTML，写进 `app.html` 的
  两个占位注释：`</head>` 之前是 GTM 容器代码、自定义 head 代码与转化事件脚本；`<body>` 之后是 GTM 的 `<noscript>`
  框架与自定义 body 代码。
- nonce 加在容器代码与自定义代码的每个 `<script>` 标签上（文本替换，不解析 HTML；已带 `nonce` 属性的不动）。
- CSP：`script-src 'self' 'nonce-…'` 加 `cspDomains`；`img-src`、`connect-src`、`frame-src` 也加这些域名。不带 nonce
  的内联脚本与没列出的域名仍然被拦——GTM 容器注入的标签，域名要先填进 CMS；内联的“自定义 HTML”标签会被拦，这是
  选择 nonce 而不是 `'unsafe-inline'` 的代价，README 里写明。
- 没有容器也没有自定义代码时什么都不输出；填了的域名照样放行，这时策略里没有 nonce。域名也没填时，以及预览页上，
  策略保持 `script-src 'self'`。
- 前台再检查一遍容器 ID、事件 key 与域名的格式，不合格的不写进页面与响应头。
- 转化事件：`static/tracking.js` 把开着的事件推进 `dataLayer`——`tel:`、`mailto:` 链接的点击，联系 CTA 的即时通讯
  按钮（`data-track="im_click"`），搜索结果页（`data-track-search`）。
- 带 nonce 的页面不能让 CDN 缓存 HTML（缓存的页面会重复同一个 nonce），README 里写明。

## 延后

- Management API 里属于可选模块的操作在模块关闭时答 404：第 8 项（现在没有这样的操作）。
- “内容在用”把导航项与文章里的目录项卡片也算进去：第 4 项（`catalog-delivery`）。
- `whileModuleActive` 的第一个使用者：第 5–7 项里有后台任务的模块。
- `insights`、`ai` 两个模块：1.1、1.2；在那之前开关页标“尚未提供”。
- 追踪没有“按语言 / 按页面”区分，也没有同意管理（cookie 横幅）：规范没有要求，需要的站点在自定义代码或 GTM 里做。

## 影响

- 新的可选模块只要：在清单里声明权限点（内容类 / 设置类）、菜单、区块、`conversionEvents`，页面与动作用
  `requirePermission()`，Delivery 操作写上 `module`，`/site` 字段按 `ctx.active` 给出，任务用 `whileModuleActive`
  包住——开关页、404、角色页与编辑角色的授予都不用再写。
- 加 core 迁移后 `migrate.test.ts` 的迁移数改为 8。
- 实例配置多了 `tracking` 一节：旧的导出文件没有这一节时按默认值（全空、事件全开）读入。
- `@bluepax/cms-client` 的 `siteSchema` 多了可为 `null` 的 `tracking`；随下一个版本发布。
