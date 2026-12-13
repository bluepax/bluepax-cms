# 0033 在真实 R2 上验收 M3 时的修正

- 状态：已采纳（2026-12-13）
- 涉及：规范（主本 **rev 217**，本项不改）第 5 章“存储驱动”“写入”“接入 R2”“分发源”“前台源站检查”，第 12 章
  “媒体与存储”与第 25b 条；M3 第 7 项（[0026](0026-m3-order.md)），修正 [0027](0027-r2-driver-and-connection.md)
  的 R2 驱动、[0028](0028-image-jobs.md) 的 `image` 队列、[0029](0029-r2-mirror.md) 的镜像、
  [0030](0030-media-origin.md) 的全量校验与 [0031](0031-origin-check.md) 的源站检查

## 背景

第 1–6 项用本地 S3 模拟服务（versitygw）开发与测试。第 7 项在所有者的 Cloudflare 账号上用真实的 R2 逐条复核：两个
只授权一个桶的 Account API Token（媒体桶 `test-standard`、私有的异地桶 `test-backup`），媒体桶的自定义域名，
加 `X-Robots-Tag: noindex` 的响应头转换规则，以及异地桶上临时的桶锁定规则。所有凭证由所有者自己在后台填写。

模拟服务与真实环境有四处不同，验收时才看到：

1. **Cloudflare 会压缩 SVG 与 ICO。** 客户端接受 gzip 时，Cloudflare 对 `image/svg+xml`、`image/x-icon` 这类可压缩
   的类型返回 `Content-Encoding: gzip`，`HEAD` 也一样，这时响应里没有 `Content-Length`。Node 的 `fetch` 默认就带
   `Accept-Encoding: gzip, deflate`，驱动的 `stat` 于是读到大小 0。全量校验每次都把站点图标和 SVG 标志判为不一致并
   重新上传；镜像本身没受影响，因为上传只看状态码。PNG、JPEG、WebP、AVIF 不压缩。
2. **pg-boss 的轮询限制了镜像速度。** 一个 worker 做完一个任务后要等下一次轮询（2 秒）才取下一个，所以镜像的 4 个
   worker 无论任务多短，每秒最多完成约 2 个。1286 个对象的回填用了 648 秒，改缓存天数后改写它们的响应头用了 646 秒；
   每个任务本身只要约 0.5 秒。衍生图队列也是同样的取法。
3. **Cloudflare 边缘缓存的副本保留旧的响应头。** 缓存天数从 365 改到 30，worker 用 CopyObject（`REPLACE`）改完所有
   对象后，新请求与 `HEAD` 都是新的 `max-age`，但边缘已缓存的副本（`cf-cache-status: HIT`）仍返回旧的
   `max-age=31536000`，直到过期或清除缓存。浏览器里带 `immutable` 的副本也一样。后台的提示却写着“修改后立即生效”。
4. **Cloudflare 对 `HEAD` 一律回答 `cf-cache-status: DYNAMIC`。** 同一个文件 `GET` 先 `MISS` 后 `HIT`，`HEAD` 始终
   是 `DYNAMIC`。源站检查用 `HEAD` 并记下这个头，看上去像是没有缓存。

其余都与模拟服务一致：路径式地址与 SigV4（`auto` 区域）、`x-amz-meta-sha256`、CopyObject `REPLACE`、列表的
`continuation-token` 分页（1294 个对象分两页）、只授权一个桶的 Token 对其他桶 `AccessDenied`、桶锁定规则下删除被
拒（`ObjectLockedByBucketPolicy`，异地同步只记警告），以及从异地备份在全新环境恢复、经全量校验取回全部媒体。验收
记录见 [docs/acceptance/m3.md](../acceptance/m3.md) 第 7 项。

## 决定

1. **驱动要求未压缩的响应。** `S3Connection.request` 给每个请求加 `Accept-Encoding: identity`，不放进签名（路上的
   代理可能改写这个头，签了反而会让请求失败）。`stat` 因此总能读到 `Content-Length`，`get` 读到的就是存的字节。
   新测试用一个“对接受 gzip 的请求压缩”的假服务复现，去掉修复时失败。
2. **积压时连续取任务。** `Jobs.work` 新增选项 `burst`：设了时传给 pg-boss `burstWhenReadyExceeds = 并发数`，
   排队中的任务多于并发数时，worker 做完一个立刻取下一个，取空一次就回到普通轮询。pg-boss 按缓存的队列统计判断：
   统计每 60 秒算一次，各进程再每 60 秒读一次，所以积压出现后要 1–2 分钟才开始连续取，之前仍是每秒约 2 个。`image` 与 `mirror` 两个队列开启；其他队列的任务
   少，保持原样。不改并发数，也不调短轮询间隔（空闲时每 2 秒一次查询已经够频繁）。在真实 R2 上复核：缓存天数从
   30 改到 7 后，1294 个对象 206 秒改写完（修正前 1286 个用了 646 秒），开始连续取之后约每秒 11 个。
3. **缓存天数的提示改为说清已缓存的副本。** 规范第 5 章“修改后本地源立即生效”指的是本服务器的响应头立即用新的
   天数；已经缓存在浏览器或 CDN 里的副本按旧的天数到期，这是 HTTP 缓存本身的行为，不是规范要改的地方，因此不改
   规范。后台提示改为“新的天数立即用于本服务器的响应 … 已缓存在浏览器或 CDN（如 Cloudflare）里的副本仍按旧的天数
   到期，CDN 上的可以在那里清除缓存”；部署说明的“镜像”一节写明在 Cloudflare 清除缓存的位置。
4. **源站检查仍用 `HEAD`，部署说明写清 `cf-cache-status` 的含义。** 改用 `GET` 要读完整个文件，500 个地址可能是
   几百 MB，得不偿失。部署说明的“前台源站检查”一节写明：Cloudflare 对 `HEAD` 一律回答 `DYNAMIC`，这个头只说明
   地址经过 Cloudflare，不说明是否命中缓存。
5. **SVG 的 CSP 规则保持可选。** 所有者没有为 R2 域名加 `.svg` 的 Content-Security-Policy 规则。分发源为 R2 时
   SVG 一律给本地地址（本服务器带严格的 CSP），R2 上的 SVG 还带 `Content-Disposition: attachment`，所以这条规则只
   在有人直接打开 R2 上的 SVG 地址时起作用。部署说明仍把它列为可选。

## 影响

- `@bluepax/storage`：每个 R2 请求多一个不签名的请求头，没有接口变化。
- `@bluepax/jobs`：`Jobs.work` 多一个选项 `burst`，`JobsOptions` 多一个只供测试的 `statsIntervalSeconds`（同时设
  pg-boss 的 supervise、monitor 与队列缓存间隔）。
- 后台“存储设置”缓存天数的提示文字（中英文）；中英文部署说明的“镜像”与“前台源站检查”两节。
- 没有迁移、没有新的设置或错误码，规范不改。

## 延后

- 改缓存天数后自动清除 Cloudflare 的缓存：需要一个有 Zone 权限的 Token，超出 R2 的范围；现在由管理员在 Cloudflare
  手动清除。
- 用 `GET` 的源站检查（读到真实的 `cf-cache-status`）：有需求再做。
