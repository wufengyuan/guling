---
spec: 018-audit-archive-forensics
---

# 任务

前置：规格 017（步骤 4.2，迁移 `0015_grants_break_glass.sql`、`0016_session_access_sweep.sql`）已合入。本步骤是 4.3a（规格 019）的硬前置。

- [x] T001 对象锁实测（先于一切实现）。在本地对 SeaweedFS 3.99 运行设计中的完整探针：
  - 对象锁配置与版本控制；COMPLIANCE 写入与保留头；
  - 按版本删除被拒、删除尝试后按 `versionId` 读取不变；缩短保留期被拒；删桶被拒；
  - Admin 身份正向对照。

  同时确认 `x-amz-checksum-sha256`、`If-None-Match: *`、`ListObjectVersions`、`PutObjectRetention` 的支持，`allowDeleteBucketNotEmpty` 的参数名，`weed server` 实际监听的端口，以及 `cap_drop: [ALL]` / 只读根文件系统下能否运行。3.99 不通过则试锁定的 4.x 标签；**都不通过则停止，先修订 ADR-0023（候选：锁定版本的 MinIO）**。结果写入设计修订记录与进展日志（REQ-AUD-003；验证：手工脚本输出）
- [x] T002 迁移 `0017_audit_archive.sql`：
  - 角色 `guling_archiver` 与授权；四张新表（触发器、提交时根校验、事务级标记 `guling.checkpoint` 检查、顺序回执、按 `kind` 的确认表、`force row level security`）；`append_only_guard()`；
  - `tenants` 三列；`members` 管理员与审计员互斥约束；`audit_events` 会话筛选索引（2.10 推迟项）；
  - `sessions.closed_at` 触发器与撤销列权限；`session_events` 先撤销表级 insert 再列级授权、`created_at` 与序号触发器、守护触发器、索引；
  - `set_tenant_session_retention`、`sessions_to_purge`、`purge_session`（函数内审计、按 `tenant_id` 过滤、紧急访问条件）；
  - L0–L3 注释。

  另外：迁移不设置任何口令；`pnpm stack:up` 在 `guling_archiver` 尚无口令时以客户端计算的 SCRAM 校验值设置一次（`role-password.test.ts`：明文不出现在语句日志；重跑 `stack:up` 与迁移不改变校验值）；`PgSessionStore.setStatus` 去掉 `closed_at`；调整直接删除会话数据的测试辅助。然后 `pnpm db:docs`。隔离测试先行：`archive.isolation.test.ts`、`archiver-role.isolation.test.ts`、`purge.isolation.test.ts`、`audit-ack.isolation.test.ts`（REQ-AUD-003、REQ-SES-009、NFR-SEC-005；验证：`pnpm test:isolation`、`pnpm docs:check`）
- [x] T003 OpenAPI：`getAuditArchive`、`verifyAudit`（请求体与响应扩展）、`exportForensicPackage`（仅审计范围；口令错误不回显）、`getTenantRetention` / `setTenantRetention`、错误码登记；然后 `pnpm gen:contracts`（REQ-AUD-002/003、REQ-SES-009；验证：`pnpm gen:contracts:check`、`pnpm lint:api`）
- [x] T004 core 纯函数与已知答案向量（测试先行）：`packages/core/src/archive/checkpoint.ts`（行哈希、段哈希、叶子、字节序根、规范文本与严格解析、断点计算）；`packages/core/test/archive-kat.ts` 与 `tools/forensics/test/kat.json`（合成数据）（REQ-AUD-003；验证：`pnpm test`）
- [x] T005 crypto（测试先行）：`Ed25519CheckpointSigner`、`CheckpointKeyring`（`kid`、指纹、重复 `kid`、禁止的服务令牌公钥）、`sealPackage`（固定 scrypt 参数 + AES-256-GCM）；`checkpoint-signer.test.ts`、`package-seal.test.ts`（REQ-AUD-003；验证：`pnpm test`）
- [x] T006 core `ArchiveService` 与端口（测试先行，用假存储、假 S3、假时钟）：
  - 按租户会话级咨询锁；补齐、截止边界、增量校验、`broken` 检查点、累计 `history`、三种确认（含新确认告警）、水位、`session-stale` / `session-gap` 及其每期重复；
  - 确定性分部分归档、PUT 前 HEAD 与采纳规则、PUT 后 HEAD、对账（版本检查、过期对象容许缺失、已确认的归档不一致）、重发键、叶子比对、公钥对象、过期探针清理；
  - 健康判定、清理前重算会话段与窗口内检查点的根、`chain-broken`、告警。

  测试：`archive-checkpoint.test.ts`、`archive-retention.test.ts`（REQ-AUD-003、REQ-SES-009、NFR-SEC-005；验证：`pnpm test`）
- [x] T007 db 适配器：`PgCheckpointStore`、`PgAuditRangeReader`（分批、`audit:` 咨询锁）、`PgSessionEventSource`、`PgRetentionStore`、`PgForensicReader`（`REPEATABLE READ READ ONLY`）；`pnpm audit:verify --deep`；增量与全量校验的截断提示（2.8 推迟项）；`pnpm audit:ack`（所有者连接，`--checkpoint` / `--session` / `--archive`，同事务写 `audit.break-acked`）。测试 `audit-cli.isolation.test.ts`，以及微秒与 `payload::text` 一致性（REQ-AUD-002/003；验证：`pnpm test:isolation`）
- [x] T008 server：
  - S3 适配器（SigV4、`redirect: 'error'`、对象锁头、校验和、列表与版本、探针）：`archive-s3.test.ts`，含分部分大小测试；
  - `archiver-main.ts`（配置、`guling_archiver` 连接、常驻与 `--once [--cutoff now]`、心跳、`SIGTERM`）：`archiver-config.test.ts`；
  - server 配置 `AUDIT_PUBLIC_KEYS_FILE`（与 server / data-plane 服务令牌公钥相同、重复 `kid` 则拒绝启动）：`config.test.ts`

  （REQ-AUD-003；验证：`pnpm test`）
- [x] T009 core / server（测试先行）：
  - `ForensicService`（`audit.export` 授权、限流与并发闸门、快照读取、64 MiB 上限、先审计后交付、包哈希、只含审计行）；
  - `ConsoleService.verifyAudit` 增量 / 全量与 `archiveStatus`（含待生效缩短）；
  - 保留期配置；路由；
  - 测试 `audit-archive.isolation.test.ts`、`forensic-export.isolation.test.ts`、`retention.isolation.test.ts`

  （REQ-AUD-002/003、REQ-SES-009；验证：`pnpm test`、`pnpm test:isolation`）
- [x] T010 校验工具 `tools/forensics/src/verify.ts`（测试先行）：
  - 单文件、只引用 `node:` 模块、Node ≥ 24；退出码 0 / 1 / 2 / 3 / 4（边界证据单独报告，4 只对应真实未签名尾部）；总是打印 `history`，跨越 `broken` 检查点即使已确认也返回 1；
  - `--trust`、`--archive-dir`、`--json`；健壮性上限与规范正文检查；
  - dependency-cruiser 规则。

  测试：`tools/forensics/test/verify.test.ts`（含复制到临时目录单独运行），`apps/server/test/forensic-roundtrip.isolation.test.ts`（表所有者篡改后定位；截断检查点表只有配合归档目录才失败）（REQ-AUD-003、NFR-SEC-005；验证：`pnpm test`、`pnpm test:isolation`、`pnpm lint`）
- [x] T011 工作台：
  - 审计页"归档"区域（状态、断点、检查点列表、公钥指纹、待生效缩短）；
  - 取证包导出对话框（浏览器生成口令、只显示一次、案件编号提示、下载）；
  - 租户管理员的保留期设置（默认"不清理"、首次设置与缩短提示 7 天冷静期与法务前置）；
  - 组件测试：`AuditPage.test.tsx`、`ForensicExportDialog.test.tsx` 与保留期设置的测试

  （REQ-AUD-003、REQ-SES-009；验证：`pnpm test`）
- [x] T012 部署：
  - internal 网络 `archive`；seaweedfs 移出 app 并加固，版本与参数按 T001；
  - compose `archiver`（server 镜像、app .25 / archive .20、无监听、加固、心跳健康检查、secrets）；dev-ports 接 `archive` 并改 S3 目标；server 新 secret `audit_public_keys`；（migrate 不新增 secret）；
  - `tools/stack` 生成审计密钥对（不覆盖）、`guling_archiver` 口令（尚无口令时设置一次，无 `.env` 键）与连接串、archiver S3 身份，创建对象锁归档桶，打印指纹；
  - 冒烟 `archiveProbeCheck`（含 Admin 正向对照）、`archiveCheck`、`seaweedPortsCheck`、`forensicCheck`（失败不跳过）；
  - 更新 `SERVICE_NETWORKS`、`INTERNAL_NETWORKS`、外网探测与日志扫描密钥集合；
  - `network-checks.test.ts`、`env.test.ts`

  （REQ-AUD-003；验证：`pnpm stack:up && pnpm stack:smoke`）
- [x] T013 文档同步：设计"需要同步的文档"全部条目，含 R14 / R15 / R18 改写与新风险、术语表、ADR-0006 与 ADR-0016 补充、路线图 4.3 / 4.6 推迟项（不改状态）、运维告警与处置、指纹与法务确认登记。然后运行 `pnpm check`、`pnpm test:isolation`、`pnpm stack:up && pnpm stack:smoke`，并手工以工具校验导出包与归档目录。之后做安全审查（审计、密钥、数据删除、网络、取证包）；更新 ADR-0023 状态；路线图 4.5 与进展日志由协调方更新；提交
