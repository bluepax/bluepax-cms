# 0029 媒体镜像到 R2

- 状态：已采纳（2026-12-10）
- 涉及：规范第 5 章（模式、写入、接入 R2、存储状态、缓存与收录）、第 6 章（健康检查）、第 9 章（SVG 净化、
  后台任务）、第 12 章（媒体与存储）；M3 第 3 项（[0026](0026-m3-order.md)）；接着 [0027](0027-r2-driver-and-connection.md)
  的驱动与凭证、[0028](0028-image-jobs.md) 的任务化管线；系统状态的规则照 [0025](0025-management-api-and-system-status.md)

## 背景

第 5 章的“模式”有“仅本地”“本地 + R2 镜像”“R2 为分发源”三种。第 1 项接入了 R2 驱动与凭证（0027），第 2 项把
衍生图交给 worker（0028）；本项让文件真正到 R2 上：启用与停用、新文件与衍生图的同步、替换与删除、已有文件的
回填、R2 不可用时的处理、缓存时长改动后的元数据、SVG 在 R2 域名上的安全，以及“存储状态”与系统状态里的“存储
同步”。第 4 项“R2 为分发源”以本项的“回填完成”为前提。

所有者 2026-12-10 对四个问题都选了推荐项（规范主本 rev 210 已写入）：

1. **SVG**：上传时的净化再去掉外部引用；R2 上的 SVG 一律带 `Content-Disposition: attachment`；部署文档给出可选的
   Cloudflare CSP 规则。否决只靠 Cloudflare 规则（漏配就能在 R2 域名上执行）和不传 SVG（第 4 项切换分发源后 SVG
   就没有来源）。
2. **镜像开启时改凭证**：Account ID、管辖区、Bucket 不能改，凭证不能移除（要先停用）；Access Key、Secret 与公开
   域名可以改，改后同步暂停，直到新的一版通过测试。换 Bucket 后再启用就全部重新上传，旧 Bucket 留给所有者处理。
3. **失败**：退避重试约 3 小时后记为失败；失败项每天自动再试一次（本地文件缺失、校验不一致这类重试无用的除外），
   另有手动“重试失败项”。
4. **系统状态的“存储同步”**：阈值与原因码见下文。

## 决策

### 模式与开关

- 实例配置 `storage.mode` 增加 `mirror`（本地 + R2）。导出照实写出；用导出的配置初始化新实例时一律从 `local`
  开始（第 2 章第 5 步：R2 在后台接入，凭证不在配置里）。
- 设置行 `storage.mirror` 记录镜像的目标（Account ID、管辖区、Bucket）、启用时间 `enabledAt`、回填完成时间
  `backfillCompletedAt` 与最近一次重试失败项的时间 `retriedAt`。“已启用”＝`mode` 为 `mirror` 且有这一行。
- 启用（`media.mirror_enable`）：要求当前 R2 设置的这一版测试没有失败（0027 的 `tested`），否则 400
  `mirror_untested`。与上次是同一个 Bucket 时保留已有记录，只把未完成的重新交给队列；换了 Bucket 时删除全部 R2
  记录与待删除记录，从头上传。每次启用都重新计算回填。
- 停用（`media.mirror_disable`）：`mode` 改回 `local`。R2 上的文件与记录都不动，正在运行的任务做完为止。
- 启用、停用、保存与移除 R2 设置都持有 `storage.r2` 的咨询锁，彼此串行。镜像开启时：移除 R2 设置、改 Account
  ID / 管辖区 / Bucket 都返回 400 `mirror_enabled`；改 Access Key ID、Secret、公开域名照常保存，新的一版未通过测试
  前同步“暂停”。

### 数据

media 迁移 0002：

- `media_objects` 新增 `queued_at`（交给队列的时间）与 `cache_control`（对象在 R2 上带的 `Cache-Control`），并加上
  `status in ('pending', 'synced', 'failed')` 的约束。本地文件写好才有本地行（0028），每个本地对象在 R2 上有一行
  “孪生”记录：`pending` 等待上传，`synced` 已在 R2 上，`failed` 重试用尽。`attempts` 与 `last_error` 记录尝试次数
  与原因码（存储错误码，或 `missing_local`、`checksum_mismatch`、`size_mismatch`、`error`）。
- 新表 `media_deletions`（驱动、键、`pending` / `failed`、`queued_at`、`attempts`、`last_error`），(驱动, 键) 唯一。
- 触发器 `media_objects_mirror_deleted`：删除非本地的对象行时，在同一个事务里写入（或重置）一条待删除记录。替换、
  删除与媒体的级联删除都经过它，所以 R2 不可用时删除也不会丢，任何代码路径都不会漏。

### 交给队列

worker 每 2 秒运行一次中转（与 image、webhook 相同），只在镜像启用且未暂停时工作：

1. 为还没有 R2 孪生行的本地对象补上 `pending` 行（按创建时间，每轮最多 500 行；正在被删除的媒体用
   `for key share … skip locked` 跳过）。新上传、替换后的新文件、worker 生成的衍生图与回填都走这一步。
2. 找出 `Cache-Control` 与当前缓存天数不符的 `synced` 行（改了缓存时长之后），交给队列。
3. 回填没有完成时检查一次进度，完成就记下 `backfillCompletedAt`（只记一次）。
4. 把 `pending` 的孪生行与待删除记录交给队列（每轮各最多 100 行，`for no key update skip locked`），记下
   `queued_at`。

第 1、2 步要扫全部行，一轮什么都没找到后隔 10 秒再扫；第 4 步每轮都做。交给队列超过 6 小时仍没有结果的行（任务
丢了，例如过期后的最后一次重试）再交一次。

新队列 `mirror`：

- 任务只带对象键，`singletonKey` 也是它；策略 `stately`：同一个键最多一个等待、一个运行，上传与删除同一个键不会
  同时进行。任务运行时读当时的记录，所以被合并的请求不会漏。
- 重试 8 次，间隔从 60 秒起指数增长、最多 1 小时（合计约 3 小时）；单个任务 30 分钟过期（1 GB 视频按驱动的
  30 秒 + 每 MB 1 秒不到 18 分钟）；完成的任务保留 7 天。每个 worker 同时运行 4 个（等网络，不占 CPU）。

### 任务

任务开始时镜像已停用或暂停：把这个键的 `queued_at` 清空后结束，恢复后由中转重新交出。否则按记录处理：

- 有孪生行：先删掉同一个键的待删除记录（同一个文件删除后又上传了，上传优先）。
  - `pending`：从本地读文件上传。32 MB 以内整个读入，先核对 SHA-256，再以签名的内容上传（驱动可以重试）；更大的
    以流上传，边传边算 SHA-256，传完核对，不一致就删除 R2 上的对象；再用 `stat` 核对大小。成功后记为 `synced`，
    写入 `cache_control`。本地文件已经不在：记录也不在了（期间被替换或删除）就结束，否则记为 `missing_local`。
  - `synced` 但 `cache_control` 与当前设置不同：`setHeaders`（0027 的 CopyObject）重写响应头；对象在 R2 上不见了
    （404，例如被人在控制台删掉）就把行改回 `pending` 重新上传。
- 没有孪生行、有待删除记录：删除 R2 上的对象，再删掉记录。

响应头：`Content-Type`、`Cache-Control`（`public, max-age=<缓存天数 × 86400>, immutable`）、`x-amz-meta-sha256`；
SVG 另加 `Content-Disposition: attachment`。

失败：`missing_local` 与 `checksum_mismatch` 不重试，直接记为 `failed`。其他错误记下原因码并抛出，由 pg-boss
重试；最后一次仍失败时记为 `failed`（系统状态的失败任务也会看到）。原因只存原因码，详细信息在服务器日志里。

### 重试失败项

- 后台“重试失败项”（`media.mirror_retry`）：所有失败的孪生行与待删除记录改回 `pending`、清零尝试次数。
- 每日清理任务（04:30 UTC）里自动做一次，但跳过 `missing_local` 与 `checksum_mismatch`。
- 两者都记下 `retriedAt`。

### 回填

“回填完成”＝启用镜像那一刻已有、现在仍在的每个本地对象都有 `synced` 的 R2 孪生行。记录为
`backfillCompletedAt`，只写一次；停用后再启用、换 Bucket 都重新开始。进度（总数、已同步数）显示在“存储状态”与
系统状态里。有对象失败时回填不会完成，失败项要先处理（重试，或删除坏掉的媒体）。

### SVG

- 上传时的净化（DOMPurify 的 SVG 配置之外）再去掉：除 `#id` 与内嵌位图（`data:image/png|jpeg|gif|webp|avif`）以外
  的 `href` / `xlink:href` / `src`；会从外部加载内容的 CSS（`@import`、指向 `#id` 与 `data:` 以外的 `url()`、
  `image-set()` / `image()` / `src()`、任何转义），出现在 `<style>` 里就清空这个元素，出现在属性里就去掉这个属性；
  把引用改成外部地址的 `<animate>` / `<set>`。
- R2 上的 SVG 带 `Content-Disposition: attachment`：直接打开 R2 地址时下载，不在 R2 域名下执行。`<img>` 引用不受
  影响（以图片方式渲染的 SVG 本来就不执行脚本、不加载外部资源）。
- 部署文档给出可选的 Cloudflare 响应头转换规则：路径以 `.svg` 结尾时设置与本地文件路由相同的 CSP。
- 已经上传的 SVG 不重新净化（改了内容就改了键）；它们在 R2 上同样带 `attachment`。

### 存储状态（后台）

“媒体库 → 存储设置”（仅管理员）：

- “存储状态”卡片：模式（仅本地 / 本地 + R2 镜像 / R2 镜像已暂停）、本地与 R2 的文件数和占用空间、待同步数、
  失败数、回填进度条与完成时间、最近一次上传时间，以及最近的 20 个失败项（媒体链接或被删除的键、原因、尝试次数、
  时间）与“重试失败项”。有待同步的工作或回填未完成时每 3 秒重新载入页面数据。
- “Cloudflare R2”卡片里的“镜像到 R2”：状态、启用 / 停用、暂停说明；开启时 Account ID、管辖区、Bucket 只读，
  不显示“移除”。

### 系统状态：`storageSync`

`GET /api/manage/v1/system/status` 与“关于”页新增一项 `storageSync`（v1 只增字段；与其他检查一样用驼峰键名，
原因码用下划线）：

| 情形                                 | 状态   | 原因码         |
| ------------------------------------ | ------ | -------------- |
| 未启用镜像                           | `ok`   | `not_enabled`  |
| 回填未完成                           | `ok`   | `backfilling`  |
| 镜像开启但当前设置未通过测试         | `warn` | `paused`       |
| 有失败的对象或删除                   | `warn` | `sync_failed`  |
| 有待同步的工作，超过 30 分钟没有进展 | `warn` | `sync_stalled` |
| 同上，超过 6 小时                    | `fail` | `sync_stalled` |

“进展”从以下时间里最晚的一个算起：最近一次成功上传、最早一条待同步工作出现、启用、重试失败项、当前设置通过测试。
暂停时不判断停滞。与 0025 中备份的 `never_succeeded` 一样，`ok` 时也可以带说明性的原因码。数值：`mode`、
`paused`、`pending`、`failed`、`oldestPendingAt`、`lastSyncedAt`、`backfill`（`total`、`synced`、`completedAt`；
未启用时为 `null`）。

## 延后

- 第 4 项：R2 为分发源（Delivery 返回 R2 地址、回退）、全量校验与从 R2 取回。已完成，见 [0030](0030-media-origin.md)。
- 第 7 项：真实 R2 上的验收，包括 R2 域名的 `X-Robots-Tag`（M1 验收第 20b 条）与可选的 SVG CSP 规则（已验收，见 [ADR 0033](0033-m3-acceptance-on-real-r2.md)）。
- 清理旧 Bucket、对比 R2 上的孤立对象：不做，旧 Bucket 留给所有者。
- 后台按单个媒体重试、失败项分页：有需求时再做。

## 影响

- media 迁移 0002（两列、一张表、一个触发器；共用开发库也会执行）。
- 新队列 `mirror`，worker 的清理任务多一步；没有新的环境变量。
- 实例配置 `storage.mode` 可为 `mirror`；`@bluepax/cms-client/manage` 新增 `StorageSyncCheck`。
- 存储驱动的 `PutOptions` / `ObjectHeaders` 新增 `contentDisposition`（R2 保存，本地驱动忽略）。
- 新审计动作 `media.mirror_enable`、`media.mirror_disable`、`media.mirror_retry`；新错误码 `mirror_enabled`、
  `mirror_untested`。
- 中英文部署文档的“Cloudflare R2”一节增加“镜像”；示例配置注明 `storage.mode`。
- 没有新依赖，没有新的 CI 任务。
