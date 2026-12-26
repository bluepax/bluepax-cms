# 0064 Google 数据源改用 Google 账号授权（OAuth 2.0）

- 状态：已采纳（2026-12-26）
- 涉及：规范 rev 440 → 441 第 14 章“看板”（“Google 的两个数据源…”与“接入 GA4 时…”两段重写）。取代
  [0058](0058-google-credentials-and-search-console.md) 里“凭证”一节与 [0054](0054-v1-1-order.md) 第 3 条“用服务
  账号密钥”的决定，[0059](0059-ga4-traffic-and-ai-referrals.md) 里“共用同一份服务账号密钥”随之改为“共用同一次授权”；
  两个数据源的同步、面板与 [0062](0062-v1-1-review-fixes.md) 的全部修复不变

## 为什么改

0054 定下 Google 用服务账号：建一个服务账号，把它的邮箱加为 Search Console 属性与 GA4 媒体资源的用户。准备 1.1 的
真实验收时发现这条路现在走不通：新建的服务账号加不进 Search Console 与 GA4，界面报找不到这个邮箱。

查到的情况（2026-12-26；都是 Google 帮助论坛里产品专家与用户的帖子，**没有找到 Google 的正式公告**）：

- 2026 年 4 月下旬起，新建的服务账号在 Search Console 与 GA4 里加不成用户。帖子
  [429020059](https://support.google.com/webmasters/thread/429020059)、
  [429294699](https://support.google.com/webmasters/thread/429294699)、
  [440146857](https://support.google.com/webmasters/thread/440146857)；产品专家说已上报，是 Google 一侧的问题。
- 6 月中旬之后看起来修好过（确切日期没有查到，当时的汇总帖 429538961 现已被删除）。
- 2026-12-20 前后有新的帖子 [482190528](https://support.google.com/webmasters/thread/482190528) 说它又出现了，到
  2026-12-26 仍有用户报告失败。
- 有人报告过绕法：让服务账号经 Site Verification API 自己验证成为属性的所有者，GA4 一侧经 Admin API 加访问绑定。
  这要站点管理员写脚本、改 DNS，不适合写进部署说明。
- 二手来源（时间线与绕法）：piunikaweb 2026-05-01 的报道、debugzy 2026-06-29 的文章、GitHub
  `ncosentino/google-search-console-mcp` 的 issue 4、brettridenour.com 的记录、`Performant-Web/sitesignals` 的 PR 6。

所有者的决定（2026-12-26，四项）：

1. **去掉服务账号，只留账号授权**。1.1 还没有发布过，没有站点在用服务账号；两套凭证并存要多一倍的界面、测试与文档。
2. **OAuth 客户端由每个站点的管理员自己建**，CMS 不自带公用的客户端；部署说明教他把应用发布为“正式版”。
3. 授权失效**不发邮件**：照现有惯例，设置页写明原因并给“重新授权”，系统状态警告（首页的提醒随之出现），面板继续
   显示旧数据并注明。
4. 设置页**显示授权的 Google 账号邮箱**与哪位管理员在什么时候授权；任何管理员都能重新授权换成自己的账号。

## Google 的接口（2026-12-26 对照官方文档核对）

读过的页面：`developers.google.com/identity/protocols/oauth2/web-server`、`…/oauth2`（刷新令牌失效的原因）、
`…/oauth2/policies`、`support.google.com/cloud/answer/15549945`（受众群体与发布状态）、`…/answer/13464323`
（未验证应用）、`accounts.google.com/.well-known/openid-configuration`。

- “Web 服务器应用”流程：浏览器去 `https://accounts.google.com/o/oauth2/v2/auth`，带 `client_id`、`redirect_uri`、
  `response_type=code`、`scope`、`state`；回调拿到 `code` 后服务器向 `https://oauth2.googleapis.com/token` 换令牌。
- 要拿到刷新令牌必须 `access_type=offline`；同一个账号对同一个客户端再次授权时，只有带 `prompt=consent` 才会再发
  刷新令牌。所以每次都带 `prompt=consent select_account`（顺带让接手的管理员能选自己的账号）。
- 账号可以在同意页上逐项取消勾选；令牌接口返回的 `scope` 才是实际授予的范围。
- 带 `openid email` 时令牌接口同时返回 `id_token`，其中有 `email` 与 `sub`。它是服务器经 TLS 直接从 Google 的令牌
  接口取到的，按 Google 的文档可以不验签直接读。
- 刷新令牌失效（令牌接口答 `invalid_grant`）的原因：账号撤销、6 个月没用过、同一账号对同一客户端超过 100 个刷新
  令牌（最早的被挤掉）、应用的受众是“外部”且发布状态是“测试”时 **7 天后过期**（只申请姓名、邮箱、头像的除外）、
  账号被停用等。客户端被删或密钥不对时答 `invalid_client` 等。
- 发布为“正式版”而未经验证的应用：同意前有一页“Google 尚未验证此应用”的提醒（高级 → 前往…），累计 100 个用户
  上限。“内部”应用没有提醒。
- 回调地址：必须 HTTPS（`localhost` 例外）、不能是裸 IP（`localhost` 的除外）、逐字符匹配、不能有通配符与片段。
- 撤销：`POST https://oauth2.googleapis.com/revoke`，`token=` 刷新令牌或访问令牌；撤销的是这个账号对这个客户端的
  **整份授权**。

没有从官方文档确认、留给真实验收的（验收记录 R24–R29）：

- Web 服务器类型的客户端带 PKCE（`code_challenge` / `S256`）：发现文档里列了 `S256`，Web 服务器流程的文档没有写
  这一参数。我们带上它；Google 若拒绝，要去掉。
- `webmasters.readonly` 与 `analytics.readonly` 各算“敏感”还是“非敏感”范围（只影响同意页与是否有未验证提醒）。
- “正式版 + 未验证”的应用刷新令牌是否长期有效：文档只说“测试”状态 7 天过期，没有正面写“正式版”不过期。

## 决定

### 存什么

`settings` 表仍是 `insights.google` 一行（0058 用的同一个键），内容换成：

- OAuth 客户端：客户端 ID、**客户端密钥（`ENCRYPTION_KEY` 加密）**、密钥末四位、保存时间。
- 进行中的授权（至多一份）：`state` 的 SHA-256、PKCE 的 verifier（加密）、发起的管理员、回调地址、到期时间
  （10 分钟）。
- 授权：**刷新令牌（加密）**、Google 账号的邮箱与 `sub`、实际授予的只读范围、授权时间、授权的管理员（ID 与当时的
  显示名）、失效时间（`lostAt`，正常时为空）。

访问令牌不落库，每个进程在内存里缓存到过期前 1 分钟；一次授权一个令牌，两个范围共用（0062 里“每个范围各取一个
令牌”是服务账号的做法，不再需要）。

客户端密钥与刷新令牌不回到浏览器，不进配置导出、日志与审计详情。页面读到的只有：客户端 ID、密钥末四位、邮箱、
授权人与时间、两项权限各自是否授予、是否已失效。审计动作：`insights.google_client_save`、
`insights.google_client_remove`、`insights.google_connect`（邮箱与范围的短名）、`insights.google_disconnect`。

### 授权流程

- 设置页（“看板 → 设置”，要 `insights.manage`）：先保存客户端，再点“用 Google 账号登录”。服务器生成随机的
  `state` 与 verifier，存下进行中的授权，把浏览器送去 Google。
- 回调 `GET /insights/settings/google/callback`：同样要 `insights.manage`（会话 Cookie 是 `SameSite=Lax`，顶层跳转
  回来时带得上）。只有**发起的同一位管理员**、`state` 对得上（定时安全比较）、未过期时才继续；进行中的授权被第一个
  对上 `state` 的回调用掉，不论结果。再次发起会顶掉上一份。
- 回调地址由 CMS 自己的地址得出：生产环境是环境变量 `ORIGIN`（本来就必填），开发时取请求的来源。不从请求头拼。
  地址不是 HTTPS 域名（也不是 localhost）时设置页直接提示 Google 不会接受。
- 换令牌时带 `code_verifier`。没有刷新令牌、两个只读范围一个都没授予时不保存（后者还把刚拿到的令牌撤销掉）。
- 授权成功后：两个数据源的“已测试”清空（换了账号，能读的属性可能不同），随即各自动测试一次；原来选的属性 /
  媒体资源新账号仍能读时，同步接着上次继续，已取回的数据保留。读不了时与 0058 / 0059 的“测试发现属性读不了”相同。
- **重新授权不撤销旧的授权**：同一个账号对同一个客户端的授权在 Google 那边是一份，撤销旧令牌会把新的一起撤掉。
- “断开”：向 Google 撤销（尽力而为，Google 不应答也照样删本地的），删除刷新令牌，两个数据源停止同步并离开系统
  状态；已取回的数据保留。更换或移除客户端先做同样的事（刷新令牌属于发它的那个客户端）。

### 失效与错误

`GoogleError` 新增三种，连同原有的都归为“重试也没用”的一类，同步记为失败、不交回队列重试：

| 原因              | 什么时候                                               | 界面怎么说                             |
| ----------------- | ------------------------------------------------------ | -------------------------------------- |
| `grant_revoked`   | 令牌接口对刷新令牌答 `invalid_grant`                   | 授权已失效或被撤销，请重新授权         |
| `client_rejected` | 令牌接口答 `invalid_client` / `unauthorized_client` 等 | Google 不接受这个客户端（ID 或密钥错） |
| `scope_missing`   | 账号授权时没勾这一项；不向 Google 发请求，直接给出     | 这项只读权限没有勾选，请重新授权并勾上 |

- 第一次遇到 `grant_revoked` 时把授权标为失效（`lostAt`）。之后的同步与测试直接给出 `grant_revoked`，**不再拿死掉的
  刷新令牌去问 Google**，直到有管理员重新授权。
- 设置页显示失效时间与“重新授权”；失效发生在授权后约 7 天（6.5–8 天）时多一句“应用多半还停在测试状态，请先发布为
  正式版”。系统状态的“数据源同步”照 0055 的规则警告，并多一行写明是授权失效。面板照旧显示已取回的数据。
- API 答 401 时丢掉缓存的访问令牌再取一次、重试一次：授权被撤销时这一次会得到 `grant_revoked`，而不是含糊的
  `auth_failed`。
- 不发邮件（所有者的决定 3）。

### 迁移与旧数据

1.1 没有发布过，存过服务账号密钥的只有集成分支上的开发实例。`insights` 的迁移 0006 把旧形状的 `insights.google`
行删掉，并清掉两个数据源的“已测试”与同步状态行；已取回的数据与所选的属性 / 媒体资源保留，重新授权后接着同步。
代码读到旧形状的行时当作没有。

### 本地替身

`e2e/fake-google-oauth.ts`（单元测试与 E2E 共用）按 Google 的规矩拒绝：不认识的客户端、没登记的回调地址（不跳转，
给错误页）、用过的 `code`、回调地址或 PKCE verifier 对不上、客户端密钥不对、被撤销的刷新令牌（`invalid_grant`）；
撤销一个令牌撤掉整份授权；访问令牌带着实际授予的范围，API 一侧缺范围答 403、令牌失效答 401。

## 没有做

- 不支持服务账号（所有者的决定 1），不支持多个 Google 账号或多个属性。
- 不读 GA4 Admin API：媒体资源 ID 仍由管理员手填（多申请一个范围不值得）。
- 不验 `id_token` 的签名（见上，Google 的文档允许）；邮箱只用于显示。
- 授权失效不发邮件、不自动重试。
- 真实的 Google 没有调过：OAuth 客户端、同意页、未验证提醒、PKCE 是否被接受、刷新令牌在“正式版”下的寿命，全部
  留给第 8 项后半段（验收记录 R24–R29）。
