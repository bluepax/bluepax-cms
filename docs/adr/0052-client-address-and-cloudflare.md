# 0052 访客地址：自动识别 Cloudflare

- 状态：已采纳（2026-12-22）
- 涉及：规范主本 **rev 312**（第 6 章询盘转交访客 IP 的说明、接口表加 `GET /network`、“健康检查”加“访客地址”一项；
  第 8 章追踪加 GTM 的地区提示；第 9 章“网关要求”重写访客地址一条）；1.0.1 的代码部分。改写
  [0015](0015-image-compose-and-startup.md)“网关”一节关于真实 IP 的做法，补充 [0025](0025-management-api-and-system-status.md) 的检查项、
  [0035](0035-module-switches-and-tracking.md) 的追踪设置页与 [0045](0045-inquiry-routing-and-form.md) 的前台表单

## 背景

1.0.0 取访客地址只有一条路：adapter-node 的 `ADDRESS_HEADER` / `XFF_DEPTH`，部署时手填。接了 Cloudflare 的部署要么在
网关里手抄一份 Cloudflare 地址段（Caddy 的 `trusted_proxies`、OpenResty 的 `set_real_ip_from`），要么直接填
`ADDRESS_HEADER=CF-Connecting-IP`。线上验收（[docs/acceptance/m4.md](../acceptance/m4.md) 第 10 项 OL5）记下了后一种的
风险：源站端口对所有来源开放时，绕开 Cloudflare 直连的人可以自己写 `CF-Connecting-IP`，登录限速与审计里的地址就由他说了算。

所有者的要求（2026-12-22）：后台与前台都自动判断请求是否经过 Cloudflare，经过就按 Cloudflare 官方地址段取真实 IP，
没经过（例如中国大陆服务器裸机公网运行）就按没有 Cloudflare 处理；全自动、没有开关；系统状态页显示当前是否经
Cloudflare；已填的 `ADDRESS_HEADER` 照旧生效。

所有者对四个细节的决定（同日）：

- 系统状态页显示**本次请求**的判断：是否经 Cloudflare、系统看到的地址、地址段的来源与更新时间；只显示，不算警告，
  看到内网地址时加一句提示。
- 地址段**每天**更新一次；取不到**不警告**，状态页只写明正在用哪一份。
- 前台**向 CMS 取**地址段，SDK 内置一份兜底。
- **不考虑 Cloudflare Tunnel**：所有者不会用隧道部署，不为它做专门的识别。

## 决定

### 规则

一条规则，CMS 与前台共用（`@bluepax/cms-client` 的 `resolveClientAddress`）：

1. 先得到“请求从哪里来”的那一个地址：adapter-node 的 `getClientAddress()`。没有网关时它是 TCP 连接的对端；填了
   `ADDRESS_HEADER`（同机网关）时它是网关写进那个头的地址，规则与 1.0.0 完全相同。
2. 这个地址属于 Cloudflare 官方地址段、并且请求带着格式正确的 `CF-Connecting-IP`（恰好一个 IP）时，访客地址取
   `CF-Connecting-IP`，记为“经 Cloudflare”。
3. 否则访客地址就是第 1 步的地址。请求里的 `CF-Connecting-IP` 不看。

第 3 步就是防伪造：不是从 Cloudflare 的地址连过来的请求，写什么 `CF-Connecting-IP` 都没用。

各种部署下的结果（都有测试，见 `apps/cms/src/lib/server/client-address.test.ts`）：

| 部署                                                        | 第 1 步得到的地址          | 结果                                                     |
| ----------------------------------------------------------- | -------------------------- | -------------------------------------------------------- |
| 裸机直连，没有 Cloudflare                                   | 访客                       | 访客；伪造的头不看                                       |
| 裸机，前面是 Cloudflare                                     | Cloudflare 的地址          | `CF-Connecting-IP`；直连的人得到他自己的地址             |
| 同机网关（`X-Forwarded-For`、`XFF_DEPTH=1`），无 Cloudflare | 网关看到的访客             | 访客                                                     |
| 同机网关，前面是 Cloudflare                                 | 网关看到的 Cloudflare 地址 | `CF-Connecting-IP`；绕开 Cloudflare 的人得到他自己的地址 |
| 网关自己已按 Cloudflare 地址段改写（旧示例的做法）          | 访客                       | 访客（不再判断，结果相同）                               |
| 网关不透传 `CF-Connecting-IP`                               | Cloudflare 的地址          | Cloudflare 的地址（没有更好的可取）                      |
| `ADDRESS_HEADER=CF-Connecting-IP`（隧道等旧部署）           | 头里的访客地址             | 与 1.0.0 相同；头缺失时没有地址                          |
| 同机网关但没填 `ADDRESS_HEADER`                             | `127.0.0.1` 一类           | 本机地址；状态页提示                                     |

- 升级后旧部署不会变差：凡是 1.0.0 能取对的，第 1 步的地址就已经是访客，第 2 步只在它恰好是 Cloudflare 地址时才换成
  `CF-Connecting-IP`——那时两者说的是同一个访客。
- （2026-12-28：部署方式改为网关也在容器里，表中的“同机网关”现在是共用网络上的网关容器，规则与结果不变；没有网关时的
  本机地址变成 Docker 的内网地址，状态页同样提示。Cloudflare Tunnel 的示例已删，代码仍照旧认它的设置。见
  [0068](0068-docker-only-deployment.md)。）
- 地址统一写法：`::ffff:192.0.2.1` 写成 `192.0.2.1`，IPv6 按 RFC 5952 写。审计与限速从此用同一种写法（1.0.0 在双栈
  监听时会记下 `::ffff:` 开头的地址）。不是 IP 的值（配置错误的头）照原样传下去，与 1.0.0 相同。
- 后台只有 `http.ts` 的 `clientIp` 一处取地址，登录与重置密码的限速、审计、三套 API 都经它，所以用的是同一个地址。
- 前台转交给询盘接口的 `X-BluePax-Client-IP` 不再判断一次：CMS 只校验它是一个 IP（[0044](0044-inquiries.md)）。前台服务器
  调 CMS 的那个请求自己的地址照规则取（前台经 Cloudflare 访问 CMS 时，得到的是前台服务器的地址）。

### 地址段

- 来源：`GET https://api.cloudflare.com/client/v4/ips?networks=jdcloud`，不需要 Token，一次返回 `ipv4_cidrs`、
  `ipv6_cidrs` 与中国网络（京东云机房）的 `jdcloud_cidrs`，三份合并使用。`https://www.cloudflare.com/ips-v4` 与
  `ips-v6` 是同一份数据的文本版，但不含中国网络；中国网络的地址段只在这个接口里（Cloudflare 文档
  “China Network → Infrastructure”），而用户的部署场景恰好可能用到它。
- worker 每天取一次：启动时取，之后每小时看一次是否已满 24 小时（多个 worker 时由存下的时间决定，谁先到谁取）。
  超时 10 秒，不跟随跳转，不阻塞启动。存在 `settings` 表的 `network.cloudflare` 一行（地址段、取到的时间、Cloudflare
  给的 etag），不加迁移；这一行不属于实例配置，不进配置导出。
- 每个进程启动时读一次存下的地址段，之后每 10 分钟再读；读不到就用手上已有的。
- 取到的内容要像一份地址段才用：每条都是合法 CIDR，1–1000 条，IPv4 不宽于 /8、IPv6 不宽于 /16，两个地址族都要有。
  否则整份不要——哪怕只混进一条 `0.0.0.0/0`，所有人就都能自报地址。存下的那一行读出来时按同样的条件再查一遍。
- 取不到（连不上 Cloudflare、返回的不是地址段）：沿用上次取到的；从未取到过就用随版本内置的一份
  （`CLOUDFLARE_RANGES`，2026-12-22 取自上面的接口，共 115 条）。只写一条 `warn` 日志，**系统状态不警告**：没接
  Cloudflare 又连不上它的服务器（大陆裸机）不该被一直提醒，而 Cloudflare 自己的地址段几年才变一次。
- 环境变量 `BLUEPAX_CLOUDFLARE_IPS_ENDPOINT` 只给开发与测试用（与 `BLUEPAX_TURNSTILE_ENDPOINT` 同类），E2E 用它保证
  测试不向外发请求。

### 前台与 SDK

- Delivery API 新增 `GET /network`（范围 `delivery:read`，属于核心的 `api` 模块）：
  `{ cloudflare: { ranges, source: "official" | "builtin", updatedAt } }`，给出 CMS 此刻用的那一份。
- `@bluepax/cms-client` 新增（主入口，无运行时依赖，不用 `node:net`，所以也能在边缘运行时里用）：
  - `resolveClientAddress({ address, headers, ranges? })`：上面的规则，返回 `{ address, viaCloudflare, peer }`；
  - `createClientAddressResolver(client, options?)`：给前台服务器用。它经 `client.getNetwork()` 取地址段，保留 1 小时；
    取不到时用上次取到的（一开始是内置的），5 分钟后再试；同时到达的请求只取一次；永不抛错。连的是没有
    `/network` 的旧版 CMS 时（404）就一直用内置的一份；
  - `normalizeAddress`、`parseRanges`、`addressInRanges`、`isPrivateAddress`、`isPlausibleRangeList`、
    `CLOUDFLARE_RANGES`、`CLOUDFLARE_RANGES_DATE`。
- 示例前台的询盘转交改用 `createClientAddressResolver`（`src/lib/server/cms.ts` 的 `visitorAddress`）。得不到地址时
  传空值，由 CMS 按规范答 400，前台显示“没有提交成功”，不再是 500。

### 系统状态

新检查项 `clientAddress`（“访客地址”），状态恒为 `ok`：

- `viaCloudflare`、`address`：发出这次查询的那个请求是否经 Cloudflare、系统看到的地址。后台“关于”页上就是管理员自己
  这一次打开页面的情况，可以当场核对地址取得对不对；经 Management API 查询时是调用方的情况；仪表盘只取总体状态，
  这两项为空。
- `ranges`：`source`（`official` / `builtin`）、`updatedAt`、条数。
- 原因 `private_address`：看到的是内网或本机地址。多半是同机网关没有把访客地址传过来（没填 `ADDRESS_HEADER`）；也可能
  只是管理员从内网访问。所以只提示、不改变状态。

### 追踪页的提示与 Turnstile 的语言

- 追踪设置页的 GTM 容器 ID 下加一句固定提示（中英文）：处在无法访问 Google 的国家或地区时，不要设置 GTM 相关内容
  （容器 ID 与依赖 Google 的自定义代码），以免追踪等功能无法正常使用。只是提示，不检测、不拦截。
- 示例前台的 Turnstile 组件加 `data-language`，取页面语言而不是访客浏览器的语言。Turnstile 对不认识的代码显示英文
  （官方文档 “widget configurations”），所以先按官方的语言表对照（`turnstileLanguage`）：完整代码在表里就用它（小写）；
  中文按繁简归到 `zh-tw` / `zh-cn`；挪威语归到 `nb`；其余取两位语言代码；表里完全没有的语言给 `auto`（跟浏览器），
  比一律英文更可能对。

## 没有做的与已知的限制

- **Cloudflare Tunnel 不自动识别。** 隧道把请求从本机或容器网络送进来，对端地址不在 Cloudflare 地址段里；要自动采信就得
  相信“本机来的 `CF-Connecting-IP`”，而同机有 Caddy / OpenResty 又没接 Cloudflare 时，任何访客都能伪造。所有者不用
  隧道，所以保持现状：隧道部署仍填 `ADDRESS_HEADER=CF-Connecting-IP`，结果与 1.0.0 相同。
- **仍填着 `ADDRESS_HEADER=CF-Connecting-IP` 而源站端口对外开放的部署**，伪造的风险与 1.0.0 相同（“照旧生效”）。
  部署说明改为：不用隧道时不要这样填——留空（没有网关）或用 `X-Forwarded-For`（同机网关），让 CMS 自己判断。
- **从 Cloudflare 的地址直连源站的人仍可伪造。** 地址段只能说明“请求来自 Cloudflare 的网络”，不能说明“经过了本站的
  代理”：用 Cloudflare WARP 之类出口落在这些地址段里的访客，直连一个没接 Cloudflare 的源站时可以自带
  `CF-Connecting-IP`。这是所有按地址段信任的做法（包括 Cloudflare 文档给 nginx / Apache 的做法）共有的限制。接了
  Cloudflare 的站应当让防火墙只放行 Cloudflare 的地址段，或用 Authenticated Origin Pulls；部署说明里写了这一条。
- 示例网关里手抄地址段的注释删掉了：不再需要，留着反而会过期。按旧注释配置过的网关不用改。
- 前台没有自己的系统状态页；示例前台不显示“是否经 Cloudflare”。要看时调 `resolveClientAddress` 的 `viaCloudflare`。
- 没有新依赖，没有数据库迁移。

## 验收

见 [docs/acceptance/1.0.x.md](../acceptance/1.0.x.md)。
