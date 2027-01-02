# 0027 R2 驱动、本地 S3 模拟服务、R2 凭证与测试连接

- 状态：已采纳（2026-12-10）
- 涉及：规范第 5 章（存储驱动、接入 R2、缓存与收录）、第 9 章（备份中的 `ENCRYPTION_KEY`）、第 12 章（媒体与存储）；
  M3 第 1 项（[0026](0026-m3-order.md)）

> **2027-01-01 补记**：公开域名的 `X-Robots-Tag` 改为按“允许搜索引擎索引”的开关判断：打开时带 `noindex` 才警告，关闭时不带才警告（[0086](0086-list-paging-and-media-indexing.md)）。测试结果的时间也不再按站点时区，改为按查看者的时区（[0084](0084-time-zones.md)）。

## 背景

M3 的其余各项（镜像、分发源、源站检查、异地备份）都要先能访问 R2。第 5 章写明：`r2` 驱动走 S3 兼容接口，凭证加密
入库，“测试连接”写入、读取、删除测试对象并经公开域名访问。开发与 CI 不能依赖真实的 Cloudflare 账号，所以要有一个
本地 S3 模拟服务。所有者 2026-12-10 对五个问题都选了推荐项（规范主本 rev 207 已写入第 3、4、5 条）：

1. 签名用 `aws4fetch`，XML 由驱动自己解析（0026“工具与依赖”）。
2. 模拟服务用 Versity Gateway（versitygw）。
3. 填 Account ID，管辖区可选默认、欧盟或 FedRAMP；端点由这两项算出。开发与测试可用环境变量覆盖端点，后台不提供。
4. 公开域名的响应不带 `X-Robots-Tag: noindex` 时只警告，不算失败。
5. 凭证可以先保存、再测试；当前这套凭证测试通过（含只有警告）后才能启用镜像（第 3 项）。

## 决策

### 驱动接口（`packages/storage`）

- `ObjectInfo` 可带 `contentType`、`cacheControl`、`sha256`；`put` 的选项加上 `cacheControl`、`size`（流必填）与
  `sha256`（给出时与实际内容比对）。
- 新增可选的 `setHeaders(key, headers)`：只改对象的响应头，不重传内容（第 3 项改缓存时长后重写 R2 对象用）。本地驱动
  没有它：本地源按请求设置响应头。
- 失败时抛 `StorageError`，带 `code`（R2 的错误码如 `AccessDenied`、`NoSuchBucket`、`SignatureDoesNotMatch`，或
  `network`、`timeout`、`http_<状态码>`）与 `status`。
- 本地与 R2 共用一套驱动测试（`conformance.ts`）：读写、区间读取、流式写入、覆盖、删除（含不存在的）、按前缀列出、
  公开 URL、非法 key。

### R2 驱动

- 用 `aws4fetch` 的 `AwsV4Signer` 签名，请求自己发：超时（默认 30 秒，上传每 MB 加 1 秒）、重试（5xx、429 与网络
  错误最多再试 2 次，退避 200 ms × 2ⁿ 加抖动）、错误转换。`AwsClient.fetch` 不处理网络错误，也不能设超时，所以不用。
- 端点 `https://<Account ID>.r2.cloudflarestorage.com`，欧盟与 FedRAMP 为 `https://<Account ID>.eu.…`、`.fedramp.…`；
  区域 `auto`；路径式地址 `/<bucket>/<key>`，key 逐段编码。Account ID 必须是 32 位十六进制，bucket 名按 R2 的规则
  检查，所以拼不出别的主机。
- 字节内容的 `x-amz-content-sha256` 是实际的 SHA-256，由 R2 校验；同一个值另存为 `x-amz-meta-sha256`，供第 4 项的
  全量校验比对。流式内容用 `UNSIGNED-PAYLOAD` 加 `Content-Length`，不重试（流读过一次就没了）。不做分片上传：单个
  文件的上传上限最多 1024 MB，R2 单次 PUT 可到 5 GB。
- `setHeaders` 用 CopyObject 复制到自身并 `x-amz-metadata-directive: REPLACE`；200 响应体里的 `<Error>` 也算失败。
- 列表用 ListObjectsV2（每页 1000 个，带续传标记）。XML 只取平铺的元素，用 `indexOf` 扫描，不在输入上跑会回溯的
  正则；实体解码同样线性。

### 本地 S3 模拟服务

- Versity Gateway v1.12.0（Apache-2.0，Alpine 镜像），posix 后端。v1.11.0 有三条中等级别的安全公告，v1.12.0 已修复。
  只在开发与 CI 中运行，不进 CMS 镜像。
- 开发：`deploy/dev/compose.yaml` 的 `s3` 服务（`127.0.0.1:7070`，卷 `s3data`，开发用的固定密钥）；
  `pnpm --filter @bluepax/storage dev:bucket` 建公开可读的桶 `bluepax-dev`。Dependabot 的 docker-compose 更新覆盖
  这个标签。
- 与 R2 的差别已在测试中处理：建桶必须带 `LocationConstraint` `auto`；公开域名用“允许匿名 `s3:GetObject`”的桶策略
  模拟（`@bluepax/storage/testing` 的 `createTestBucket`），模拟服务不带 `X-Robots-Tag`，所以测试连接在这里总是
  “通过（有警告）”。
- CI：`test` 与 `e2e` 两个任务加一个服务容器（`--tmpfs /data`，`nc` 健康检查）与 `TEST_S3_ENDPOINT`，不新增或改名
  任务。设了 `TEST_S3_ENDPOINT` 才跑用到模拟服务的测试，每个测试自己建桶、用完删除。
- CMS 进程设了 `BLUEPAX_R2_ENDPOINT` 时，R2 请求发往这个地址，公开域名也允许 http 与内网地址；后台显示“开发模式”
  提示。生产环境不得设置（部署文档与 `.env.example` 已写明）。

### 凭证存放

- 设置行 `storage.r2`，不属于实例配置的任何一节，不会被导出或导入。Account ID、管辖区、bucket 与公开域名明文保存；
  Access Key ID 与 Secret 用 `ENCRYPTION_KEY` 加密（AES-256-GCM，与 TOTP、SMTP 密码相同）。
- Secret 保存后不再显示，留空表示不变（第一次必填）。任何一项的值变化都生成新的 `revision`；值没变的保存不写库、
  不记审计。保存时取咨询锁，两个管理员同时保存不会混出一套。
- 公开域名：https，不带用户名、查询与片段，可带路径（模拟服务的桶在 `/<bucket>` 下），末尾的 `/` 去掉。
- 现在随时可以移除（删除这一行并审计）；第 3 项起，镜像开启时拒绝移除。

### 测试连接

- 用已保存的设置，依次：写入 `_bluepax/connection-test/<uuid>.txt`（`text/plain`、`Cache-Control: no-store`，这个
  key 不可能是媒体对象的 key）、读回比对、经公开域名 GET 并比对内容、删除。每步最多 10 秒、不重试；写入失败时其余
  三步记为跳过；写入成功后无论中间结果如何都尝试删除。
- 经公开域名的请求与 Webhook 用同一套地址检查（`security/outbound.ts`，基于 `webhooks/target.ts`）：只允许
  http(s)，主机解析出的每个地址都必须是公网地址，连接只用检查过的地址（防 DNS 重绑定），不跟随重定向，响应只读到
  测试内容长度加 1 KB。这个辅助函数第 5 项的源站检查也会用。
- 响应不是 200 或内容不同为失败（如 `http_404`、`mismatch`、`dns_failed`、`address_not_allowed`）；`X-Robots-Tag`
  不含 `noindex` 为警告 `no_robots_header`，界面说明要在 Cloudflare 加响应头转换规则并指向部署文档。
- 总结果为 `passed`、`warning` 或 `failed`，连同所测的 `revision` 存为 `lastTest`；测试期间设置被改了就不写回。
  `tested`（`lastTest` 是当前 revision 且没有失败）是第 3 项启用镜像的前提。

### 权限、审计与界面

- 只有 `media.storage`（默认只有管理员）：“存储设置”页的加载与 `r2Save`、`r2Test`、`r2Remove` 三个表单动作，未登录
  跳转登录、编辑 403。
- 审计：`media.r2_update`（改了哪些字段及前后值；Access Key ID 与 Secret 只记 `changed` / `kept`）、
  `media.r2_test`（总结果与各步）、`media.r2_remove`。
- “存储设置”页新增“Cloudflare R2”卡片：状态（未接入 / 已保存未测试 / 设置已改需重新测试 / 测试通过 / 有警告 /
  失败）、测试连接与上次结果（按站点时区显示时间，每步的结果与原因）、设置表单与移除按钮。中英文文案齐全。

## 延后

- 启用 / 停用镜像、同步、回填、存储状态、移除时检查镜像：第 3 项。已完成，见 [0029](0029-r2-mirror.md)（镜像开启时
  还不能改 Account ID、管辖区与 Bucket）。
- 用真实的 R2 核对路径式地址、`x-amz-meta-*`、CopyObject 改元数据与响应头转换规则：第 7 项（M3 验收；已核对，见 [ADR 0033](0033-m3-acceptance-on-real-r2.md)）。Cloudflare
  文档确认了区域 `auto`、欧盟端点与 CopyObject 的 `x-amz-metadata-directive`，其余以真实账号为准；读不到
  `x-amz-meta-sha256` 时驱动照常工作。
- 异地备份用独立的私有 bucket（可能另有一套 Token）：第 6 项。已完成，见 [0032](0032-offsite-backup.md)：单独一套
  凭证与测试连接，不能与媒体桶相同，驱动的公开域名改为可选。
- R2 以外的 S3 兼容服务：不内置（0026）。

## 影响

- 新依赖 `aws4fetch` 1.0.20（MIT，零依赖，无安全公告），只在 `@bluepax/storage`。
- 新环境变量 `BLUEPAX_R2_ENDPOINT`（仅开发与测试）；`.env.example` 默认指向模拟服务。
- 部署文档（中英文）新增“Cloudflare R2”一节：建桶、绑定自定义域名、响应头规则、只限本桶的 API Token、在后台填写
  与测试。
