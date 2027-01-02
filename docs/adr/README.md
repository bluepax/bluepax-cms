# 架构决策记录（ADR）

记录实现过程中对[设计规范](../spec/README.md)的解释、补充或偏离，以及背后的原因。
规范仍是唯一实现依据：一条决策若改变了规范要求的行为，先改规范，再在这里记录原因。

0001–0052 写于规范重排（[0053](0053-spec-regrouped-and-docs.md)）之前，里面的章节号是旧的，新旧对照见规范末尾的附录。

格式：每条一个文件 `NNNN-标题.md`，包含「状态 / 背景 / 决策 / 影响」。状态为「已采纳」「已替代（见 NNNN）」或「已废弃」。

| 编号                                                  | 标题                                                                         | 状态              |
| ----------------------------------------------------- | ---------------------------------------------------------------------------- | ----------------- |
| [0001](0001-npm-packages-on-github-packages.md)       | npm 包发布到 GitHub Packages                                                 | 已替代（见 0017） |
| [0002](0002-migration-sets-and-startup-lock.md)       | 按模块分开的迁移集与启动锁                                                   | 已采纳            |
| [0003](0003-license-gate-scope.md)                    | 许可证检查：生产依赖与开发依赖分开要求                                       | 已采纳            |
| [0004](0004-toolchain-versions.md)                    | 工具链版本：不追最新、遵守最小发布时长                                       | 已采纳            |
| [0005](0005-runtime-only-database-url.md)             | `DATABASE_URL` 只在运行时必填                                                | 已采纳            |
| [0006](0006-instance-config-and-setup.md)             | 实例配置文件与初始化向导                                                     | 已采纳            |
| [0007](0007-site-settings.md)                         | site 模块：设置的存放与实例配置的扩展                                        | 已采纳            |
| [0008](0008-media-local-storage.md)                   | media 模块（仅本地存储）：对象、衍生图、引用与站点图片                       | 已采纳            |
| [0009](0009-pages-block-pages.md)                     | pages 模块：区块页的存储、区块定义、状态、首页与保留 slug                    | 已采纳            |
| [0010](0010-posts-categories-tags-authors.md)         | posts 模块：文章、分类、标签与作者                                           | 已采纳            |
| [0011](0011-route-templates.md)                       | 路由模板：配置、校验、地址生成与路径解析                                     | 已采纳            |
| [0012](0012-delivery-preview-api.md)                  | Delivery / Preview API：端点、Token、限速、seo 与预览                        | 已采纳            |
| [0013](0013-cms-client-and-cms-blocks-packages.md)    | `@bluepax/cms-client` 与 `@bluepax/cms-blocks`：契约、客户端与发布           | 已采纳            |
| [0014](0014-minimal-site-example.md)                  | `examples/minimal-site`：只依赖 SDK 的最小 SvelteKit 前台                    | 已采纳            |
| [0015](0015-image-compose-and-startup.md)             | 镜像、compose 快速启动、启动顺序与镜像发布                                   | 已采纳            |
| [0016](0016-m1-acceptance-e2e-and-contract-tests.md)  | M1 验收：按里程碑划分验收项、契约测试、E2E 测试与仓库历史                    | 已采纳            |
| [0017](0017-npm-packages-on-npmjs.md)                 | npm 包改发 npmjs：受信任发布、来源证明与首次发布                             | 已采纳            |
| [0018](0018-m2-order.md)                              | M2 的实施顺序                                                                | 已采纳            |
| [0019](0019-jobs-and-daily-backups.md)                | 后台任务（`packages/jobs` 与 pg-boss）与每日备份                             | 已采纳            |
| [0020](0020-working-copies-revisions-rollback.md)     | 工作副本、版本快照与回滚                                                     | 已采纳            |
| [0021](0021-scheduled-publishing.md)                  | 定时发布                                                                     | 已采纳            |
| [0022](0022-webhooks.md)                              | Webhook：事件、受影响路径、outbox 投递、重试与接收端校验                     | 已采纳            |
| [0023](0023-seo.md)                                   | seo：重定向表、自动 301 / 410、SEO 数据与 404 日志                           | 已采纳            |
| [0024](0024-site-search.md)                           | 站内搜索：检索列、归一化、`GET /search` 与 SDK                               | 已采纳            |
| [0025](0025-management-api-and-system-status.md)      | Management API：Management Token、`system/status` 与后台的系统状态           | 已采纳            |
| [0026](0026-m3-order.md)                              | M3 的实施顺序                                                                | 已采纳            |
| [0027](0027-r2-driver-and-connection.md)              | R2 驱动、本地 S3 模拟服务、R2 凭证与测试连接                                 | 已采纳            |
| [0028](0028-image-jobs.md)                            | 衍生图改由 worker 生成                                                       | 已采纳            |
| [0029](0029-r2-mirror.md)                             | 媒体镜像到 R2                                                                | 已采纳            |
| [0030](0030-media-origin.md)                          | 分发源切换与全量校验                                                         | 已采纳            |
| [0031](0031-origin-check.md)                          | 前台源站检查                                                                 | 已采纳            |
| [0032](0032-offsite-backup.md)                        | 每日备份总开关、加密异地备份与恢复                                           | 已采纳            |
| [0033](0033-m3-acceptance-on-real-r2.md)              | 在真实 R2 上验收 M3 时的修正                                                 | 已采纳            |
| [0034](0034-m4-order.md)                              | M4 的实施顺序                                                                | 已采纳            |
| [0035](0035-module-switches-and-tracking.md)          | 模块开关与 tracking 模块                                                     | 已采纳            |
| [0036](0036-regions-and-service-network.md)           | 区域与分部、服务网络区块                                                     | 已采纳            |
| [0037](0037-catalog-data-and-admin.md)                | catalog 模块：数据与后台编辑；可用区块的设置                                 | 已采纳            |
| [0038](0038-catalog-review-fixes.md)                  | catalog 审查后的修复：发布与品类语言、隐藏的规格值、请求里读设置             | 已采纳            |
| [0039](0039-catalog-delivery.md)                      | catalog 对外交付（第一段）：地址、301 / 410、目录接口、型号匹配与 SDK        | 已采纳            |
| [0040](0040-catalog-embeds.md)                        | catalog 对外交付（第二段）：区块 7 / 8、选型条、卡片、关联目录项与引用保护   | 已采纳            |
| [0041](0041-catalog-delivery-review-fixes.md)         | catalog 交付审查后的修复：下线期间的地址、停用期间的改动、型号搜索的查询     | 已采纳            |
| [0042](0042-review-leftovers.md)                      | 审查遗留：关闭期间的作者页地址、后台请求里的空字符                           | 已采纳            |
| [0043](0043-mail.md)                                  | 邮件：发信、发信记录、测试邮件与邮件重置密码                                 | 已采纳            |
| [0044](0044-inquiries.md)                             | 询盘：表单定义、提交接口、防护与后台处理                                     | 已采纳            |
| [0045](0045-inquiry-routing-and-form.md)              | 询盘：归属规则、邮件通知与前台表单                                           | 已采纳            |
| [0046](0046-mail-and-inquiries-review-fixes.md)       | 邮件与询盘审查后的修复：救回误拦的询盘、重发全部失败的邮件、重复提交         | 已采纳            |
| [0047](0047-inquiry-mail-addresses-only.md)           | 询盘通知只发给填写的邮箱                                                     | 已采纳            |
| [0048](0048-inquiry-webhooks.md)                      | 询盘推送：通用 JSON 与四种群机器人模板                                       | 已采纳            |
| [0049](0049-management-content.md)                    | Management API：读内容、管理端搜索与读询盘                                   | 已采纳            |
| [0050](0050-dashboard.md)                             | 仪表盘：后台首页的卡片与提醒                                                 | 已采纳            |
| [0051](0051-m4-acceptance.md)                         | M4 总验收：发现、修正与留到 1.0 之后的事                                     | 已采纳            |
| [0052](0052-client-address-and-cloudflare.md)         | 访客地址：自动识别 Cloudflare、官方地址段、GTM 提示与 Turnstile 语言         | 已采纳            |
| [0053](0053-spec-regrouped-and-docs.md)               | 设计规范重排为四部分 29 章，以及面向读者的文档                               | 已采纳            |
| [0054](0054-v1-1-order.md)                            | 1.1 的实施顺序                                                               | 已采纳            |
| [0055](0055-insights-base.md)                         | 看板的骨架：模块、升级后默认关闭、自绘图表与技术健康                         | 已采纳            |
| [0056](0056-content-scan.md)                          | 内容扫描：内容体检与内容就绪度                                               | 已采纳            |
| [0057](0057-crawlers-and-redirect-hits.md)            | 爬虫列表、AI 爬虫访问与 301 命中                                             | 已采纳            |
| [0058](0058-google-credentials-and-search-console.md) | Google 凭证与 Search Console：搜索表现、机会词、收录状态                     | 已采纳            |
| [0059](0059-ga4-traffic-and-ai-referrals.md)          | Google Analytics 4：流量与转化、AI 引荐流量                                  | 已采纳            |
| [0060](0060-citation-monitoring.md)                   | 引用监测：问题库、四个监测引擎、频率与月度费用上限                           | 已采纳            |
| [0061](0061-insights-cards-and-docs.md)               | 仪表盘上的看板卡片、配置导出里的看板与 1.1 的文档收尾                        | 已采纳            |
| [0062](0062-v1-1-review-fixes.md)                     | 1.1 独立审查的修复                                                           | 已采纳            |
| [0063](0063-deepseek-engine.md)                       | 引用监测的第五个引擎：DeepSeek                                               | 已采纳            |
| [0064](0064-google-account-authorization.md)          | Google 数据源改用 Google 账号授权（OAuth 2.0）                               | 已采纳            |
| [0065](0065-v1-1-real-acceptance.md)                  | 1.1 在真实服务上的验收：三处修正与没有验的                                   | 已采纳            |
| [0066](0066-v1-1-docs-audit.md)                       | 1.1.0 发布前的文档总核对                                                     | 已采纳            |
| [0067](0067-admin-toasts.md)                          | 后台操作结果改用悬浮提示                                                     | 已采纳            |
| [0068](0068-docker-only-deployment.md)                | 只支持 Docker 容器部署：网关容器与共用网络                                   | 已采纳            |
| [0069](0069-list-pages.md)                            | “全部文章”与“全部分类”两种列表页地址                                         | 已采纳            |
| [0070](0070-admin-redesign.md)                        | 后台界面重做：样式、确认框与动效                                             | 已采纳            |
| [0071](0071-v1-2-0-release.md)                        | 1.2.0 的版本号、发布前的文档核对，`ai` 顺延到 1.3                            | 已采纳            |
| [0072](0072-ci-skips-document-pushes.md)              | 只改文档的推送不运行 CI；E2E 的 Webhook 收尾                                 | 已采纳            |
| [0073](0073-v1-3-order.md)                            | 1.3 的实施顺序                                                               | 已采纳            |
| [0074](0074-ai-providers.md)                          | `ai` 模块骨架与 AI 供应商                                                    | 已采纳            |
| [0075](0075-ai-facts-and-prompts.md)                  | 品牌事实库与提示词模板                                                       | 已采纳            |
| [0076](0076-ai-writing.md)                            | AI 写作                                                                      | 已采纳            |
| [0077](0077-ai-fact-check.md)                         | AI 草稿的事实注入与核实提示                                                  | 已采纳            |
| [0078](0078-ai-translation.md)                        | AI 翻译：文章、页面与目录项                                                  | 已采纳            |
| [0079](0079-ai-dashboard-topics.md)                   | 看板联动：机会词与未被提及的监测问题转为选题                                 | 已采纳            |
| [0080](0080-ai-translation-names.md)                  | AI 翻译：名称与说明（只填表单）                                              | 已采纳            |
| [0081](0081-v1-3-review-fixes.md)                     | 1.3 独立审查的修复                                                           | 已采纳            |
| [0082](0082-v1-3-real-acceptance.md)                  | 1.3 在真实供应商上的验收：一处修正、所有者的两项决定与没有验的               | 已采纳            |
| [0083](0083-v1-3-docs-audit.md)                       | 1.3.0 发布前的文档总核对                                                     | 已采纳            |
| [0084](0084-time-zones.md)                            | 时间一律 UTC，显示跟着看的人：取消站点时区                                   | 已采纳            |
| [0085](0085-more-built-in-crawlers.md)                | 内置爬虫从 20 个增加到 42 个                                                 | 已采纳            |
| [0086](0086-list-paging-and-media-indexing.md)        | 列表第 N 页指向自己；媒体文件跟随收录开关                                    | 已采纳            |
| [0087](0087-back-links.md)                            | 返回链接回到来路页面                                                         | 已采纳            |
| [0088](0088-drop-no-internal-links.md)                | 内容体检去掉“没有站内链接”一类                                               | 已采纳            |
| [0089](0089-docs-audit-after-1-4-2.md)                | 1.4.2 之后的文档总核对：日志不带请求 ID，骨架屏待做                          | 已采纳            |
| [0090](0090-issues-20-27.md)                          | 修复 GitHub 20–27 号问题：模块关闭时到点的定时发布记为失败，没改的时间不移动 | 已采纳            |
