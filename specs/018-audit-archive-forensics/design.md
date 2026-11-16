---
status: approved (autonomous, 2026-11-14)
spec: 018-audit-archive-forensics
adrs: [ADR-0023, ADR-0016, ADR-0006, ADR-0022]
---

# 审计签名检查点、WORM 归档、审计取证包与会话保留期 设计

## 现状盘点

| 对象 | 现有实现 | 本规格的用法 |
|---|---|---|
| 审计哈希链 | ADR-0016。迁移 `packages/db/migrations/0006_audit.sql`：触发器在租户咨询锁下分配序号、`clock_timestamp()`、v1 哈希；拒绝改删；RLS；应用角色只有 select / insert。`packages/core/src/audit.ts`：`auditHash`、`verifyAuditChain`、`canonicalJson`、`auditOrAlert`。规格 005 设计中的已知答案向量 | 检查点记录链头；增量校验与取证包复用 v1 输入格式 |
| 链校验工具 | `pnpm audit:verify`（`packages/db/src/audit-cli.ts`，`PgAuditReader` 一次读出全部行） | 增加 `--deep`；读取改为按序号区间分批 |
| 控制台审计 | `ConsoleService.searchAudit` / `verifyAudit`（`packages/core/src/console.ts`：全量复算、同租户并发合并、超时）；`apps/workbench/src/console/AuditPage.tsx`；OpenAPI `searchAudit`、`verifyAudit`；权限 `audit.read` = 审计员或平台管理员（`packages/core/src/authz.ts`）；管理员与审计员互斥只在应用层（`packages/core/src/tenancy.ts`） | 增量校验、归档状态、取证包导出；互斥加数据库约束 |
| 会话事件 | `session_events`（迁移 0003）：复合主键 `(session_id, seq)`、`payload jsonb`（0004 改标 L3）、无触发器、应用角色 select / insert（含 `created_at`）。`PgEventStore.append` 以单条自动提交语句 `max(seq)+1` 插入，同一会话由 `EventLog` 串行 | 每期摘要；保留期删除；守护触发器、`created_at` 列级授权、序号检查与 `(tenant_id, created_at)` 索引 |
| 会话关联表 | `approvals`（外键到 `sessions`，L3 自由文本）、`tool_writes`（外键到 `approvals`，L3）、`kernel_credentials`（外键到 `sessions`，NOT VALID）；规格 017 迁移 0015 的 `break_glass`（复合外键到 `sessions`，L3 理由与审查说明）；`entity_handles` 按租户、不按会话 | 清理时删除前四者；句柄映射不动 |
| 会话到期与清扫 | `sessions.expires_at`（凭据最长 7 天）。`SessionService.sweep`（`packages/core/src/sessions.ts`，`ops_sessions_to_close`，每 60 秒）只关闭会话。`closed_at` 由 `PgSessionStore.setStatus` 在关闭时写入（应用角色有该列 update 权限），中断时不写 | 保留期从 `closed_at` 起算，改由触发器独占写入 |
| 数据库角色 | `deploy/compose/postgres/init/01-roles.sh` 只建 `guling_app`；server、data-plane、模型网关共用（R18） | 新增 `guling_archiver` |
| 对象存储 | compose `seaweedfs`（原 `chrislusf/seaweedfs:3.99`，T001 后改为 4.53，见修订记录；`server -s3`，172.30.10.72，接 app 网络，无加固）。`tools/stack/src/env.ts` 生成 `s3.json`（只有一个 Admin 身份）。dev-ports 转发宿主 `127.0.0.1:${S3_PORT}`。尚无应用使用 | 移到 internal 网络 `archive`；归档桶（对象锁）；archiver 专用身份 |
| OpenBao | compose `openbao`（2.4.4，`-dev`，根令牌），尚无应用使用 | 本步不用；4.3a（规格 019）接管：Transit 签名、`guling_archiver` 改为 OpenBao 静态角色并立即轮换口令 |
| 签名 | `packages/crypto/src/service-token.ts` `Ed25519TokenSigner`：`fromPem` 校验密钥对一致、算法由校验方固定、`kid`。`pnpm stack:up` 生成一次 server 与 data-plane 的 Ed25519 PEM 到 `.generated/secrets` | 新的检查点签名类沿用同样的加载与校验做法 |
| 网络检查 | `tools/stack/src/network-checks.ts`：`INTERNAL_NETWORKS`、`SERVICE_NETWORKS`、`DEV_PORTS_TARGETS`、逐容器外网探测（规格 015） | 加入 `archive` 网络、archiver，dev-ports 的 S3 目标改到 archive 网络地址 |
| 定时任务 | server 内 `setInterval` 清扫器（会话、待办、写操作），`unref`，停止时清除 | 不用于签名（见 ADR-0023 调度） |

## 方案

### 总体流程（archiver 一轮）

1. 探针（结果缓存 1 小时）。失败：本轮跳过归档与清理（检查点照常签名入库）。
2. 逐租户（互不影响）。整轮持有会话级咨询锁 `pg_try_advisory_lock(hashtextextended('archiver:' || tenant_id, 0))`（archiver 专用连接，处理完即释放），取不到即跳过该租户：
   1. 读最新检查点 `C`，重算 `sha256(C.body)`、验签；读取上次以来的新确认，有则记 `level: alert` 的 `audit.break-acked`。
   2. 增量校验（规格 AC2）。
   3. 生成缺失的检查点。截止时间 `T` 取数据库 `now()` 超过 10 分钟的每个 UTC 零点，或 `--cutoff now`。每个 `T`：
      1. 只读事务内短暂取得 `audit:` 咨询锁读取链头，并校验截止边界；
      2. 算会话摘要（含会话异常）；
      3. 写规范文本并签名；
      4. 在一个事务内插入检查点与叶子。
   4. 按序号归档尚无完整回执的检查点（PUT 前 HEAD——键已存在时按"采纳规则"处理、PUT、PUT 后 HEAD、回执），写入尚未归档的公钥对象。
   5. 对账（LIST 对象与版本，保留期已过的对象允许缺失，已确认的归档不一致所列键与版本除外）与新归档检查点的叶子比对。
   6. 状态健康（最新检查点无未处置断点，探针、对账、叶子比对通过）时执行保留期清理：先重算会话段与叶子，以及截止时间落在 `[会话创建 − 1 小时, closed_at + 1 天]` 内的每个检查点的根与叶子数，再调用 `purge_session`。有未处置断点时不清理（拿不准就不删），滞后由函数拒绝。
3. 写心跳文件；清除保留期已过的探针版本。

### 领域（`packages/core/src/archive/`）

- **`checkpoint.ts`（纯函数，无 I/O）**：
  - 函数：`sessionEventHash(tenantId, row)`、`segmentHash(rowHashes)`、`leafHash(...)`、`eventsRoot(leaves)`（按 UTF-8 字节序排序）、`checkpointBody(fields) → string`（`canonicalJson`）。
  - `parseCheckpointBody(text)`：严格校验字段与类型，未知字段即拒绝，并要求 `canonicalJson(JSON.parse(text)) === text`。
  - `breaksAfter(previous, detected, acks)`：计算本期 `status` / `breaks`。
  - 常量：`'guling-sessev-v1'`、`'guling-sessev-leaf-v1'`、`'guling-sessev-root-v1'`、`kind: 'guling-audit-checkpoint'`、`v: 1`。
  - 已知答案向量（合成数据）在 `packages/core/test/archive-kat.ts`。校验工具测试读取 `tools/forensics/test/kat.json`，测试断言两者相同。
- **端口**：
  - `CheckpointSigner { kid; alg: 'Ed25519'; sign(bytes): Buffer }`
  - `CheckpointKeys { verify(kid, bytes, sig): boolean; fingerprints(): { kid, fingerprint }[] }`
  - `CheckpointStore`：
    - 读取：`latest(tenantId)`、`list(tenantId, before, limit)`、`range(tenantId, from, to)`、`leavesOf(tenantId, checkpointSeq)`、`segmentsOf(tenantId, sessionId)`、`watermarks(tenantId, sessionIds)`；
    - 写入：`insert(tenantId, checkpoint, leaves)`；
    - 归档：`unarchived(tenantId)`、`addReceipt(...)`、`receipts(tenantId, checkpointSeq)`、`latestReceipt(tenantId)`；
    - 确认：`acksSince(tenantId, checkpointSeq)`。
  - `AuditRangeReader`：`rowAt(tenantId, seq)`、`rows(tenantId, afterSeq, throughSeq, batch)`（异步迭代）、`headAtCutoff(tenantId, cutoff)`（取咨询锁）
  - `SessionEventSource`：`candidates(tenantId, since, cutoff)`、`rows(tenantId, sessionId, afterSeq, cutoff)`、`all(tenantId, sessionId)`
  - `ArchiveStore`：`probe()`、`head(key)`、`put(key, bytes, retainUntil)`、`list(prefix)`、`listVersions(prefix)`、`get(key, versionId?)`、`deleteVersion(key, versionId)`（只用于探针与过期探针清理）
  - `RetentionStore`：`candidates(tenantId, limit)`、`purge(tenantId, sessionId, maxLagDays)`
  - `TenantDirectory`：沿用现有端口
- **`ArchiveService`**：
  - `runOnce({ cutoffNow?: boolean })`：按上面的流程执行，返回各租户的结果摘要（供 CLI 输出与测试）。
  - 告警经注入的 `log`。
  - 断链状态以检查点中的 `breaks` 持久化（签名并归档），重启后从最新检查点继续。
- **`ForensicService`**：`export(principal, request) → { bytes, sha256, counts }`：
  1. `authorize(p, 'audit.export')`；
  2. 限流与并发闸门；
  3. 在一个 `REPEATABLE READ READ ONLY` 事务中读取并组装 NDJSON（端口 `ForensicReader.inSnapshot(tenantId, fn)`）；累计字节超过 64 MiB 即中止，413；
  4. 加密（端口 `PackageSealer`）；
  5. `inTenant` 中写 `audit.forensic-exported`；
  6. 返回。

  审计记录的是"已生成并交付的包的哈希"。
- **`ConsoleService`**：
  - `verifyAudit(p, mode)`：增量 / 全量；两种模式都在链为空或第一条不是 `tenant.created` 或 `tenant.bootstrapped` 时给出"链首可能被截断"提示（`pnpm audit:verify` 同样）；
  - `archiveStatus(p, before?)`；
  - `getRetention` / `setRetention`：走 `set_tenant_session_retention`，审计在函数内写。
- **授权**：
  - 新增动作 `audit.export`：`auditor` 且非 `tenant_admin` 且非 `platformAdmin`；
  - 新增 `tenant.retention.read`（租户管理员或审计员）、`tenant.retention.write`（租户管理员）。

### 加密与签名（`packages/crypto`）

- **`checkpoint-signer.ts`**：
  - `Ed25519CheckpointSigner.fromPem(privatePem, publicBundle, forbidden)`：
    - 私钥须为 Ed25519，且其公钥在公钥包中；
    - 公钥不得等于 `forbidden` 中的服务令牌公钥（server、data-plane），否则抛错。
  - `sign(bytes)` 使用 `crypto.sign(null, …)`。
  - `CheckpointKeyring.fromPemBundle(text, forbidden)`：解析一个或多个 SPKI PEM，拒绝非 Ed25519、重复 `kid`、禁止的公钥；按 `kid` 验证。
  - 指纹 = SHA-256(SPKI DER) 十六进制，`kid` = 前 16 个字符。
- **`package-seal.ts`**：`sealPackage(plaintext, password) → Buffer`。
  - scrypt：N = 32768、r = 8、p = 1、`maxmem` 64 MiB，派生 32 字节密钥。
  - 16 字节随机盐、12 字节随机 IV。
  - AES-256-GCM，附加数据为头行字节。
  - `openPackage` 只用于测试，工具有自己的副本。

### 数据库适配器（`packages/db/src/archive.ts`）

- **连接**：archiver 使用新的 `Database` 实例，连接 `database_url_archiver`，仍经 `withTenant` 设置 `app.tenant_id`（`guling_archiver` 不能绕过 RLS）。
- **`PgCheckpointStore`、`PgAuditRangeReader`**：
  - 区间读取每批 5000 行；
  - 时间以 `((extract(epoch from created_at) * 1000000)::bigint)::text` 取微秒，与 `PgAuditReader` 一致；
  - `headAtCutoff` 在只读事务内 `pg_advisory_xact_lock(hashtextextended('audit:' || tenant_id, 0))` 后查询，随即提交释放。
- **`PgSessionEventSource`**：
  - 候选会话：`select distinct session_id from session_events where created_at >= $since - interval '1 hour' and created_at < $cutoff`（用新索引）。
  - 行：`select seq::text, <微秒>, type, payload::text from session_events where session_id = $1 and seq > $2 and created_at < $3 order by seq`。
  - 另外检测 `seq > 水位` 但 `created_at < $since - 1 hour` 的行，记 `session-stale`。
- **`PgRetentionStore`**：候选 `select * from sessions_to_purge($1)`；清理 `select * from purge_session($1, $2)`。
- **`PgForensicReader`**（server，`guling_app`）：`begin isolation level repeatable read read only` 后读取检查点与审计行。

### S3 适配器（`apps/server/src/archive/s3.ts`）

- **请求**：只实现所需请求：
  - `PutObject`：对象锁模式与保留截止时间、`x-amz-checksum-sha256`，T001 证实时加 `If-None-Match: *`；
  - `HeadObject`、`GetObject`（带 `versionId`）、`ListObjectsV2`、`ListObjectVersions`；
  - `DeleteObject`（带 `versionId`，只用于探针与过期探针清理）、`PutObjectRetention`（只用于探针的缩短尝试）；
  - `GetObjectLockConfiguration`、`GetBucketVersioning`、`DeleteBucket`（只用于探针，须被拒）。
- **传输**：路径式寻址；`fetch` 10 秒超时、`redirect: 'error'`；响应体上限 1 MiB（列表分页、探针与错误体）。
- **AWS SigV4**：用 `node:crypto` 实现（约百行）。PUT 一律带载荷哈希，不用 `UNSIGNED-PAYLOAD`。以 AWS S3 文档中的签名示例为测试向量。不引入 `@aws-sdk/client-s3`。
- **错误**：只记状态码与 S3 错误码，不记响应体中的其他内容。
- **对象生成**：archiver 按部分生成——遍历审计行，每累计到 16 MiB 即封一个部分并 PUT，内存只保留当前部分。

### archiver 入口（`apps/server/src/archiver-main.ts`，组合根）

- 读取配置（zod，见下表），组装 `ArchiveService` 与适配器。
- **默认常驻**：启动即跑一轮，此后每 `ARCHIVE_INTERVAL_MINUTES` 一轮（上一轮未结束不叠加）。
- **`--once [--cutoff now]`**：跑一轮后退出。退出码：0 无告警；1 有告警。
- `SIGTERM` 时等待当前租户完成后退出。
- 不监听任何端口。

| 配置 | 说明 |
|---|---|
| `DATABASE_URL_ARCHIVER_FILE` | `guling_archiver` 连接串（只接受文件） |
| `AUDIT_SIGNING_KEY_FILE` | 审计签名私钥（只接受文件） |
| `AUDIT_PUBLIC_KEYS_FILE` | 审计公钥包（含当前与历史公钥） |
| `SERVER_PUBLIC_KEY_FILE`、`DATA_PLANE_PUBLIC_KEY_FILE` | 服务令牌公钥，只用于"审计密钥不得与之相同"的检查 |
| `ARCHIVE_S3_ENDPOINT` | 如 `http://172.30.50.10:8333`。`http://` 需 `GULING_ALLOW_INSECURE_S3=1` 显式确认（与 `GULING_ALLOW_INSECURE_COOKIE` 相同规则，值不为 1 即拒绝启动） |
| `ARCHIVE_S3_REGION` | 默认 `us-east-1` |
| `ARCHIVE_S3_BUCKET` | 默认 `guling-audit-archive` |
| `ARCHIVE_S3_ACCESS_KEY` / `ARCHIVE_S3_SECRET_KEY_FILE` | archiver 专用身份；密钥只接受文件 |
| `AUDIT_ARCHIVE_RETENTION_DAYS` | 对象锁保留天数，默认 186，小于 186 拒绝启动 |
| `AUDIT_ARCHIVE_MAX_LAG_DAYS` | 默认 3（1–30），传给 `purge_session`（函数内再取不超过 30） |
| `ARCHIVE_INTERVAL_MINUTES` | 默认 60（5–1440） |
| `ARCHIVE_HEARTBEAT_FILE` | 默认 `/tmp/guling-archiver-heartbeat` |

server 新增 `AUDIT_PUBLIC_KEYS_FILE`（必填，新 secret `audit_public_keys`）与 `AUDIT_ARCHIVE_MAX_LAG_DAYS`。server 不持有签名私钥、S3 凭据与 `guling_archiver` 连接串。

### 断点确认命令（`packages/db/src/audit-ack-cli.ts`，`pnpm audit:ack`）

- **连接**：只用所有者连接（`DATABASE_URL_OWNER_FILE` 或本地 `.env` 的所有者口令）。`audit_break_acks` 只有所有者可插入。
- **参数**：`--tenant`、`--code`（`^[a-z][a-z0-9-]{2,40}$`，如 `restored-from-backup`、`false-positive`）、`--ticket`（`^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$`），以及三选一的对象：
  - `--checkpoint <序号>`：断点类（`kind = 'chain'`），被确认的 `broken` 检查点；命令读取当前链头作为重新锚定点。
  - `--session <会话标识>`：会话异常类（`kind = 'session'`）；该会话水位重置为其当前最大序号（之后从此继续出段）。
  - `--archive <检查点序号>`：归档不一致类（`kind = 'archive'`）；记录所见的键与版本，archiver 随后以重发键 `<seq>-<part>-r<确认序号>.ndjson` 写入重新生成的字节，对账接受该确认所列的键与版本。
- **处理**：在一个事务内写入一行确认（规范文本与哈希），并插入审计行 `audit.break-acked`（`actor = 'system'`，类别、对象、原因码、工单号、确认哈希），经审计触发器成链。下一检查点在 `acks` 中带上它，`history` 累加。
- **输出**：提示"异常检查点仍在 WORM 中，跨越断点的取证包校验仍返回非零"。

### 检查点格式（规范文本示例，合成数据）

```json
{"acks":[],"audit":{"alg":"sha256","head":"<64 hex>","seq":42},"breaks":[],"createdAt":"2026-11-15T00:10:03.120Z","cutoff":"2026-11-15T00:00:00.000Z","history":{"acks":0,"breaks":0,"lastAckCheckpoint":null},"kind":"guling-audit-checkpoint","prevHash":"<64 hex>","seq":7,"sessionEvents":{"alg":"sha256","anomalies":[],"leaves":3,"root":"<64 hex>","rows":118},"sig":{"alg":"Ed25519","kid":"<16 hex>"},"status":"ok","tenantId":"00000000-0000-4000-8000-000000000001","v":1}
```

- `breaks[]`：`{ detectedAt, auditSeq, reason }`；
- `acks[]`：`{ ackId, kind, checkpointSeq?, sessionId?, rebaseSeq?, rebaseHead?, watermark?, hash }`；
- `anomalies[]`：`{ sessionId, reason, seq }`；未处置的会话异常每期重复列出；
- `history`：累计 `{ breaks, acks, lastAckCheckpoint }`，由上一检查点的值加本期新增得出，archiver 与校验工具都按此规则复核。

签名为 64 字节 Ed25519 签名的 base64url（86 个字符）。

### 归档对象（`audit/v1/<tenantId>/<seq:010>-<part:03>.ndjson`）

一行一条记录：

1. 每部分首行为定宽的 `{"t":"archive-part","checkpointSeq":"<10 位>","part":"<3 位>","parts":"<3 位>"}`，第 0 部分随后为 `checkpoint`；
2. `leaves`（该期全部叶子，字节序升序，每条 `leaves` 记录至多 3000 个叶子）；
3. 若干 `audit`（`(上一 audit.seq, audit.seq]`，按序号升序）。

**确定性切分规则**：
- 记录的字节只取自数据库行：检查点的 `body` 与 `signature`、按 `leaf collate "C"` 排序的叶子、按 `seq` 排序的审计行字段。每条记录以 `canonicalJson` 序列化加 `\n`，不含归档时间、主机名等运行时值。
- 切分分两遍：
  1. 第一遍只计算每条记录的字节长度，按顺序装入部分，下一条放不下（部分字节数将超过 16 × 2^20 减首行长度）时开始新部分，从而得到部分数；
  2. 第二遍逐部分生成字节并 PUT。
- 单条记录不会超过上限（审计行 ≤ 8 KiB，叶子记录 ≤ 700 KiB）。
- 同一检查点任何时候重新生成都得到逐字节相同的部分，这是"采纳"与"不一致"判断的基础。

**采纳规则**（PUT 前 HEAD 发现键已存在）：
- 恰有一个版本，且 `x-amz-checksum-sha256`、锁模式 COMPLIANCE、保留截止时间都与本次重新生成的部分及预期一致：视为上次 PUT 后崩溃，补写回执；
- 其他情况一律 `audit.archive-mismatch`，该租户停止归档与清理，直至归档类确认。

- 公钥对象为 `audit/v1/keys/<kid>.pem`。
- 对象内容最高 L2（审计载荷），不含会话事件内容。
- 规格 015 冒烟中下载对象时按 `<seq>-<part>.<versionId>.ndjson` 命名，供 `--archive-dir` 识别版本。

### 审计取证包（`.glpkg`）

- 首行明文头（见规格 AC9），其后为密文与标签。
- 明文 NDJSON 记录：

| `t` | 字段 | 说明 |
|---|---|---|
| `manifest` | `format: "guling-forensic-v1"`、`tenantId`、`tenantCode`、`scope: "audit"`、`fromCheckpoint`、`toCheckpoint`、`includeUnsignedTail`、`caseRef`、`exportedBy`（成员标识）、`exportedAt`、`counts`、`algorithms`、`instructions` | 必须为第一条。`instructions` 为中文校验说明与工具用法，写明指纹须取自合规登记 |
| `key` | `kid`、`alg`、`spki`（base64 DER） | 包内检查点用到的全部公钥，`kid` 不得重复 |
| `checkpoint` | `body`（规范文本原样）、`signature` | 按序号升序 |
| `audit` | `seq`、`atMicros`、`type`、`actor`、`target`、`payload`、`alg`、`prevHash`、`hash` | 按序号升序 |
| `boundary` | 同 `audit` | 可无；见下 |
| `end` | `records`（不含自身的记录数） | 必须为最后一条 |

- **区间**：
  - `fromCheckpoint = k > 0` 时，含检查点 `k..m` 与审计行 `(C_k.audit.seq, C_m.audit.seq]`；
  - `k = 0` 时从序号 1、创世哈希起；
  - 不带未签名尾部时，另以 `boundary` 记录（字段同 `audit`）附上 `C_m.audit.seq + 1` 那一行（若存在），作为边界证据：校验其 `prevHash` 等于 `C_m.audit.head`、`atMicros >= C_m.cutoff`，单独报告，不算未签名尾部。
- **未签名尾部**：`includeUnsignedTail` 时附上 `C_m.audit.seq` 之后、读取快照时刻之前的行（第一行同时充当边界证据）。只有存在这类行时退出码才为 4。
- **会话范围**：格式预留 `segment`、`leaves`、`event` 记录类型（会话范围推迟）；本版本工具遇到它们即格式错误（退出码 2）。

### 校验工具（`tools/forensics/src/verify.ts`）

- **自包含**：单文件，只引用 `node:crypto`、`node:fs`、`node:util`（`parseArgs`）。dependency-cruiser 新规则禁止 `tools/forensics/src` 引用任何非 `node:` 模块；测试另以子进程在临时目录中单独复制该文件运行。启动时检查 `process.versions.node` 主版本 ≥ 24。
- **步骤**：
  1. 读头。字段与固定参数逐一比对（N、r、p 不等于固定值即退出码 2），以 `maxmem` 调用 scrypt，解密（失败 → 2）。
  2. 逐行解析：单行 ≤ 1 MiB、记录数 ≤ 500 万。第一条为 `manifest`、最后一条为 `end` 且记录数一致；未知类型或字段 → 2。
  3. 公钥：拒绝重复 `kid`，计算指纹。检查点的 `kid` 必须对应一把指纹在 `--trust` 中的公钥（否则 → 3）。
  4. 检查点：
     - `canonicalJson(JSON.parse(body)) === body`；
     - 签名；
     - `tenantId` 与清单一致、序号连续、`prevHash = sha256(上一 body)`、截止时间递增；
     - 区间内任一检查点为 `status: broken` → 1，无论之后是否被确认；
     - `history` 按规则累加（不符 → 1）。
  5. 审计行：按规格 AC9 复算，含截止边界（不一致 → 1，报告第一处）。
  6. `--archive-dir`：按序号与部分号分组，同一序号多于一个不同正文 → 1；包内每个检查点正文与归档逐字节相同（不同 → 1）；列出归档中比包更新的检查点。
  7. 输出摘要：
     - 通过的检查点区间与截止时间、审计行条数；
     - 迟签检查点（`createdAt − cutoff` > 26 小时）；
     - 截止时间间隔 > 26 小时的提示；
     - 未签名尾部条数与边界证据结果；
     - 累计历史 `history` 与包内全部确认（总是打印，非零值醒目标出）；
     - 是否与归档比对。

     退出码见规格 AC9。
- **发布**：工具文件随版本发布，其 SHA-256 写入发布说明与运维文档，鉴定方可核对。

### 会话保留期与清理

- **配置**：`GET` / `PUT /api/admin/tenant/retention`。`set_tenant_session_retention(p_days, p_actor)` 以 `for no key update` 锁租户行（与 `set_tenant_egress` 相同，避免与审计外键检查死锁，见迁移 0013），函数内插入审计行（经现有审计触发器成链）。
- **清理**：`ArchiveService` 在租户健康时调用 `RetentionStore.candidates`。对每个候选，先以 `SessionEventSource.all` 与 `CheckpointStore.segmentsOf` 重算：段从 0 连续衔接、每段叶子与数据库一致、末段 `to` 等于最大序号。之后调用 `purge`。
- **函数返回**：`outcome` 为 `purged` 或原因码（`not-found` / `not-ended` / `not-expired` / `retention-off` / `cooling` / `pending` / `review-pending` / `not-covered` / `not-archived` / `lagging` / `chain-broken`）。`closed_at` 为 null 的历史中断会话（迁移前已中断）永远不是候选，不回填。非 `purged` 只计数，每轮汇总记一条日志；`pending`、`review-pending`、`not-covered` 连续 7 天时告警 `session.purge-stalled`。
- **审计**：`session.purged` 在 `purge_session` 内写入，与删除同事务；函数异常即整体回滚，记 `session.purge-failed`。

### 部署

- **网络**：
  - 新增 `archive`：`internal: true`，`172.30.50.0/24`，`ip_range: 172.30.50.128/25`；
  - seaweedfs 改为只接 `archive`（.10）；archiver 接 `app`（.25）与 `archive`（.20）；dev-ports 增加 `archive`（.80）。
  - `DEV_PORTS_TARGETS` 中 S3 目标改为 `172.30.50.10:8333`。
- **compose `archiver`**：`image: guling-server:dev`，`command: ["node", "apps/server/src/archiver-main.ts"]`，`read_only`，`tmpfs: /tmp`，`cap_drop: [ALL]`，`no-new-privileges`，`mem_limit: 256m`。
- **SeaweedFS**：
  - 版本：`chrislusf/seaweedfs:4.53`（按摘要锁定；T001 实测 3.99 不合格、4.53 通过，见修订记录）。
  - 启动参数加 `-s3.allowDeleteBucketNotEmpty=false`（以所选版本的实际参数名为准）。
  - 加 `cap_drop: [ALL]`（按 T001 结果补回必需能力并记录）、`no-new-privileges`，能做到时用只读根文件系统。
  - T001 同时确认 `x-amz-checksum-sha256`、`If-None-Match`、`ListObjectVersions`、`PutObjectRetention` 的支持情况。
- **数据库角色**：
  - 迁移以 `do` 块幂等创建 `guling_archiver`（`nologin`、`nosuperuser`、`nocreatedb`、`nocreaterole`、`nobypassrls`）并授权。迁移不设置、也不改写任何口令（迁移命令不读取口令文件）。
  - 口令只设置一次：`pnpm stack:up` 在迁移完成后，若 `guling_archiver` 尚无口令（`pg_authid.rolpassword is null`），随机生成口令，只写入 secret 文件 `database_url_archiver`（不写 `.env`），在客户端计算 SCRAM-SHA-256 校验值（`SCRAM-SHA-256$4096:<盐>$<StoredKey>:<ServerKey>`），以所有者连接执行一次 `alter role guling_archiver login password '<校验值>'`。之后任何命令都不改写它：口令明文不发给数据库、不进日志与 `pg_stat_statements`，也不写入迁移文件。
  - 步骤 4.3a（规格 019）接管：`guling_archiver` 成为 OpenBao 静态角色，配置时立即轮换（禁止 `skip_import_rotation`），此后 `database_url_archiver` 文件退役。
- **`tools/stack`**：
  - 生成 `audit_signing_key` / `audit_public_keys`：不存在才生成，永不覆盖；私钥文件即唯一副本，运维文档提示备份。
  - `guling_archiver` 口令与 `database_url_archiver` 按上一节只生成、设置一次（无 `.env` 键）。
  - `s3.json` 增加身份 `guling-archiver`（`Read:guling-audit-archive`、`Write:guling-audit-archive`、`List:guling-audit-archive`），密钥写入 `.env` 的 `ARCHIVE_S3_SECRET_KEY` 与 secrets 文件。
  - `up` 后经 dev-ports 以 Admin 身份创建归档桶：`x-amz-bucket-object-lock-enabled: true`、版本控制、默认保留 COMPLIANCE 1 天（本地；生产由运维按 ≥ 186 天配置）。
  - 打印审计公钥指纹。
- **冒烟**：
  - 新增 `archiveProbeCheck`、`archiveCheck`、`seaweedPortsCheck`、`forensicCheck`；
  - `SERVICE_NETWORKS` 加入 archiver（`app`、`archive`），seaweedfs 改为 `archive`，dev-ports 加 `archive`；`INTERNAL_NETWORKS` 加入 `archive`；
  - 外网探测覆盖 archiver 与 seaweedfs；
  - dev-ports 只用于本地（运维文档写明，生产拓扑不含它）。
  - `seaweedPortsCheck` 的端口清单：master 9333 / 19333、volume 8080 / 18080、filer 8888 / 18888、metrics（若开启），以 T001 中 `weed server` 实际监听的端口为准，由 `ss -lnt` 枚举后全部探测。

### 已交付的推迟项

- 2.10 推迟：`searchAudit` 会话筛选的索引（迁移 0017，见"既有表的改动"）。
- 2.8 推迟：空链 / 首条不是 `tenant.created` 或 `tenant.bootstrapped` 的截断提示，在增量与全量校验（控制台与 `pnpm audit:verify`）中都给出。检查点的链头锚定已覆盖大部分截断情形，该提示补充覆盖首个检查点之前的部分。

## 接口改动

OpenAPI `docs/04-api/openapi/internal.yaml`（`x-req` 标注），之后 `pnpm gen:contracts`：

- **新增 `getAuditArchive`**：`GET /api/admin/audit/archive`，查询参数 `before`、`limit`；`x-req: [REQ-AUD-003, REQ-AUD-002]`。
- **修改 `verifyAudit`**：可选请求体 `{ mode }`；响应 `AuditVerification` 增加 `checkpoint`、`unsignedRows`，`reason` 枚举增加 `checkpoint-signature`、`checkpoint-link`、`checkpoint-anchor`、`checkpoint-broken`。
- **新增 `exportForensicPackage`**：`POST /api/admin/audit/forensic-packages`；`x-req: [REQ-AUD-003]`。
  - 请求体见规格 AC8（`additionalProperties: false`）。`password` 的 schema 错误由路由级错误处理改写为固定提示，不回显值。
  - 响应：
    - 200 `application/octet-stream`（头 `X-Guling-Package-Sha256`）；
    - 400、401、403、413（`package-too-large`）、429（含 `export-in-progress`）、503。
- **新增 `getTenantRetention` / `setTenantRetention`**：`/api/admin/tenant/retention`；`x-req: [REQ-SES-009]`；`TenantRetention` schema（`sessionRetentionDays` 可空、`pending`、`purgeNotBefore`）；PUT 含 503（审计失败）。
- **对外错误码登记**：`package-too-large`、`export-in-progress`。
- **请求日志**：`/api/admin/audit/forensic-packages` 不记请求体（全局本就不记请求体，以测试断言口令不出现在日志中）。

## 数据改动

迁移 `0017_audit_archive.sql`（在步骤 4.2 的 `0015_grants_break_glass.sql`、`0016_session_access_sweep.sql` 之后；4.2 已合入），之后 `pnpm db:docs`。每张新表都 `enable row level security` 与 `force row level security`，策略同其他业务表（`tenant_isolation`）。

### 角色与授权

- 幂等创建 `guling_archiver`。
- `grant connect`；对 `tenants`、`audit_events`、`session_events`、`sessions` 有 select。
- 对 `audit_checkpoints`、`audit_checkpoint_leaves`、`audit_archive_receipts` 有 select、insert；对 `audit_break_acks` 有 select。
- 执行 `purge_session`、`sessions_to_purge`。
- `guling_app` 对四张新表只有 select，对 `purge_session`、`sessions_to_purge` 无执行权限。
- `audit_break_acks` 只有所有者可插入。

### `audit_checkpoints`

| 列 | 定义 | 数据级别 | 加密 |
|---|---|---|---|
| `tenant_id` | `uuid not null references tenants (id)` | L1 | 否 |
| `seq` | `bigint not null check (seq > 0)`，租户内连续 | L1 | 否 |
| `cutoff` | `timestamptz not null` | L1 | 否 |
| `status` | `text not null check (status in ('ok', 'broken'))` | L1 | 否 |
| `audit_seq` | `bigint not null check (audit_seq >= 0)` | L1 | 否 |
| `audit_head` | `text`，64 位十六进制 | L1 | 否 |
| `events_root` | `text`，64 位十六进制 | L1 | 否 |
| `events_leaves` | `integer not null check (>= 0)` | L1 | 否 |
| `events_rows` | `bigint not null check (>= 0)` | L1 | 否 |
| `anomalies` | `integer not null check (>= 0)`（会话异常数） | L1 | 否 |
| `prev_hash` | `text`，64 位十六进制 | L1 | 否 |
| `body` | `text`，≤ 65536 字节、无换行，规范 JSON（签名对象） | L1 | 否 |
| `hash` | `text`，64 位十六进制，`sha256(body)` | L1 | 否 |
| `kid` | `text`，16 位十六进制 | L1 | 否 |
| `signature` | `text`，base64url，86 字符 | L1 | 否 |
| `created_at` | `timestamptz not null`，触发器强制 `now()` | L1 | 否 |

- **键**：主键 `(tenant_id, seq)`，唯一 `(tenant_id, cutoff)`。
- **`BEFORE INSERT` 触发器**：在租户级咨询锁（`'checkpoint:' || tenant_id`）下检查：
  - `seq` 为上一条加 1；
  - `prev_hash` 等于上一条的 `hash`（首条为 64 个 0）；
  - `cutoff` 大于上一条，且 `cutoff <= now() + interval '5 minutes'`；
  - `audit_seq` 不小于上一条；
  - `hash = encode(sha256(convert_to(body, 'UTF8')), 'hex')`；
  - `created_at := now()`；
  - 设置事务级标记 `guling.checkpoint`（见叶子表）。
- **一致性**：冗余列与 `body` 的一致性由读取方（server、archiver、工具）校验，不一致即视为篡改；数据库不解析签名。
- **可延迟约束触发器**（提交时）：本检查点的叶子数，以及按 `leaf collate "C"` 升序拼接后的根，等于 `events_leaves` / `events_root`。
- **只追加**：拒绝 UPDATE / DELETE / TRUNCATE（通用函数 `append_only_guard()`，报错带表名）。

### `audit_checkpoint_leaves`

| 列 | 定义 | 数据级别 | 加密 |
|---|---|---|---|
| `tenant_id` | `uuid not null` | L1 | 否 |
| `checkpoint_seq` | `bigint not null` | L1 | 否 |
| `session_id` | `uuid not null`（无外键：会话可被清理，叶子保留） | L1 | 否 |
| `from_seq` | `bigint not null check (from_seq >= 0)`（不含） | L1 | 否 |
| `to_seq` | `bigint not null check (to_seq > from_seq)`（含） | L1 | 否 |
| `segment_hash` | `text`，64 位十六进制 | L1 | 否 |
| `leaf` | `text`，64 位十六进制 | L1 | 否 |
| `created_at` | `timestamptz not null`，触发器强制 `now()` | L1 | 否 |

- **键与索引**：主键 `(tenant_id, checkpoint_seq, session_id)`；外键 `(tenant_id, checkpoint_seq)` → `audit_checkpoints (tenant_id, seq)`；索引 `(tenant_id, session_id, to_seq desc)`。
- **`BEFORE INSERT` 触发器**：
  - `created_at := now()`；
  - 只能为本事务内插入的检查点添加叶子：检查点的 `BEFORE INSERT` 触发器执行 `set_config('guling.checkpoint', tenant_id || ':' || seq, true)`（事务级），叶子触发器要求 `current_setting('guling.checkpoint', true) = tenant_id || ':' || checkpoint_seq`。与 `xmin` 不同，该标记在环境事务的保存点（ADR-0016 每次加入调用一个保存点）内同样有效；
  - `from_seq` 等于该会话已有叶子的最大 `to_seq`（无则 0）。
- 只追加。

### `audit_archive_receipts`

| 列 | 定义 | 数据级别 | 加密 |
|---|---|---|---|
| `tenant_id` | `uuid not null` | L1 | 否 |
| `checkpoint_seq` | `bigint not null` | L1 | 否 |
| `part` | `smallint not null check (part between 0 and 999)` | L1 | 否 |
| `parts` | `smallint not null check (parts between 1 and 1000)` | L1 | 否 |
| `object_key` | `text`，≤ 200 | L1 | 否 |
| `version_id` | `text`，≤ 1024 | L1 | 否 |
| `etag` | `text`，≤ 200 | L1 | 否 |
| `checksum_sha256` | `text`，该部分内容的 SHA-256（base64） | L1 | 否 |
| `retain_until` | `timestamptz not null` | L1 | 否 |
| `archived_at` | `timestamptz not null`，触发器强制 `now()` | L1 | 否 |

- 主键 `(tenant_id, checkpoint_seq, part)`，外键到检查点。
- 触发器要求：前一检查点的全部部分已有回执；本检查点各部分按顺序写入。
- 只追加。

### `audit_break_acks`

| 列 | 定义 | 数据级别 | 加密 |
|---|---|---|---|
| `tenant_id` | `uuid not null references tenants (id)` | L1 | 否 |
| `id` | `uuid not null default gen_random_uuid()` | L1 | 否 |
| `kind` | `text not null check (kind in ('chain', 'session', 'archive'))` | L1 | 否 |
| `checkpoint_seq` | `bigint`（`chain`：被确认的 `broken` 检查点；`archive`：不一致的检查点） | L1 | 否 |
| `session_id` | `uuid`（`session`：被确认的会话） | L1 | 否 |
| `watermark` | `bigint`（`session`：重置后的水位） | L1 | 否 |
| `objects` | `jsonb`（`archive`：所见的键与版本列表，≤ 16 KiB） | L1 | 否 |
| `code` | `text`，`^[a-z][a-z0-9-]{2,40}$` | L1 | 否 |
| `ticket` | `text`，`^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$` | L1 | 否 |
| `rebase_seq` | `bigint`（`chain`） | L1 | 否 |
| `rebase_head` | `text`，64 位十六进制（`chain`） | L1 | 否 |
| `body` | `text`，规范 JSON | L1 | 否 |
| `hash` | `text`，`sha256(body)` | L1 | 否 |
| `created_at` | `timestamptz not null default now()` | L1 | 否 |

主键 `(tenant_id, id)`。按 `kind` 的字段必填约束；`chain` 的检查点须为 `broken`（触发器检查）。只追加；只有所有者可插入；`guling_app` 与 `guling_archiver` 只读。

### 既有表的改动

- **`tenants`** 增加列：

  | 列 | 定义 | 数据级别 | 加密 |
  |---|---|---|---|
  | `session_retention_days` | `integer check (session_retention_days is null or session_retention_days between 186 and 3650)`，默认 null（永不清理） | L1 | 否 |
  | `session_pending_retention_days` | `integer`（待生效的缩短值，冷静期结束后生效；为空表示无） | L1 | 否 |
  | `session_purge_not_before` | `timestamptz`（冷静期截止） | L1 | 否 |

  应用角色对三列无 update 权限，只经 `set_tenant_session_retention` 写入。生效值由 `purge_session` 与 `sessions_to_purge` 计算：冷静期已过且有待生效值时取待生效值。不另起作业去改列。
- **`audit_events`**：为 `searchAudit` 的会话筛选增加索引 `(tenant_id, target)` 与表达式索引 `(tenant_id, ((payload::jsonb -> 'after' ->> 'sessionId')))`，使 `target = $1 or … = $1` 走位图或（2.10 推迟到 4.5 的项）。
- **`members`**：增加约束 `members_admin_auditor_exclusive check (not ('tenant_admin' = any(tenant_roles) and 'auditor' = any(tenant_roles)))`。迁移前先查询违反行，存在即迁移失败并提示。
- **`sessions`**：
  - 撤销 `guling_app` 对 `closed_at` 的 update 权限；
  - 新增 `BEFORE UPDATE` 触发器 `sessions_closed_at`：旧状态不在 `closed` / `interrupted` 且新状态在其中时 `new.closed_at := now()`，否则 `new.closed_at := old.closed_at`；
  - `BEFORE INSERT` 时强制 `closed_at := null`。
  - 应用中写 `closed_at` 的语句（`PgSessionStore.setStatus`）同步去掉该列。
- **`session_events`**：
  - 授权先 `revoke insert on session_events from guling_app`，再 `grant insert (tenant_id, session_id, seq, type, payload)`（不含 `created_at`；表级 insert 不撤销则列级授权无效）；
  - 新增索引 `(tenant_id, created_at)`；
  - 新增 `BEFORE INSERT` 触发器：`created_at := now()`；`seq` 须等于 `coalesce(max(seq), 0) + 1`（同一会话，按主键索引查询）；
  - 新增守护触发器 `session_events_guard`：拒绝 UPDATE、TRUNCATE；DELETE 只在 `current_setting('guling.purging_session', true) = old.session_id::text` 时放行。该设置只由 `purge_session` 以 `set_config(…, true)`（事务级）设置。
  - 实现时须同步调整测试与工具中直接删除会话数据的清理代码（改用 `purge_session`，或在测试辅助中以所有者禁用触发器）。

### 函数

模板沿用 0002：`security definer`、`set search_path = pg_catalog, public, pg_temp`、对象带 schema、`revoke execute … from public`。

- **`set_tenant_session_retention(p_days integer, p_actor uuid) returns table (before integer, pending integer, purge_not_before timestamptz)`**（授权 `guling_app`）：
  - 租户取自 `app.tenant_id`，缺失即报错；校验范围；`p_actor` 须为本租户的租户管理员（纵深防御）。
  - 当前生效值为 null 而设为天数，或新值小于生效值：写入待生效值，冷静期设为 `greatest(coalesce(现有冷静期, '-infinity'), now() + interval '7 days')`。
  - 新值为 null 或大于等于生效值：立即写入生效值，清除待生效值（冷静期不变）。
  - 函数内插入审计行 `tenant.retention-changed`（`actor = p_actor`，前后天数、待生效值、冷静期截止）。
- **`sessions_to_purge(p_limit integer) returns table (id uuid)`**（授权 `guling_archiver`）：当前租户、生效保留期非 null、已结束、`closed_at` 早于保留期、冷静期已过；按 `closed_at` 升序，至多 `least(p_limit, 500)`。
- **`purge_session(p_session uuid, p_max_lag_days integer) returns table (outcome text, events bigint, max_seq bigint, approvals bigint, tool_writes bigint, break_glass bigint, checkpoint_seq bigint)`**（授权 `guling_archiver`）：
  - 租户取自 `app.tenant_id`，缺失即报错；
  - `for update` 锁会话行后复核规格 AC11 全部条件；
  - 满足时设置事务级 `guling.purging_session`，依次 `delete … where tenant_id = 当前租户 and …` 删除 `tool_writes`、`approvals`、`break_glass`、`kernel_credentials`、`session_events`、`sessions`；
  - 函数内插入审计行 `session.purged`（`actor = 'system'`）。任一语句失败即整个函数（及调用事务）回滚。

## 安全与隐私影响

- **租户隔离**：
  - 新表全部带 `tenant_id`、启用并强制 RLS；`guling_archiver` 不能绕过 RLS，逐租户设置上下文；
  - 检查点、叶子、取证包、归档对象均按租户；
  - `purge_session`、`sessions_to_purge`、`set_tenant_session_retention` 只作用于 `app.tenant_id`，每条删除显式按 `tenant_id` 过滤。
- **数据库权限**：
  - 检查点写入与清理只属于 `guling_archiver`；
  - server / data-plane 被攻破（`guling_app`）既插入不了检查点，也调用不了清理；
  - `closed_at`、`session_events.created_at` 与序号由数据库决定，应用无法倒填或"洗白"。
- **令牌与密钥**：
  - 审计签名私钥只挂载给 archiver，只接受文件；server 只有公钥；
  - 两端都拒绝与服务令牌公钥相同的审计公钥；
  - archiver 的 S3 身份限定到归档桶、没有 Admin；
  - 私钥、数据库口令、S3 密钥、取证包口令在日志、响应与审计中出现 0 次（测试断言、冒烟日志扫描）。
- **网络**：
  - SeaweedFS 只在 internal 网络 `archive` 上，app 网络上的 server、data-plane、模型网关接触不到它；
  - 非 S3 端口（filer、master、volume 等可绕过对象锁的侧门）从每个对端都不可达（冒烟）；
  - archiver 无监听、无外网出口。
- **PEP / 出域**：不涉及工具总线与模型请求；不新增出域通道（不做外部锚定）。
- **审计**：
  - 新增事件 `tenant.retention-changed`、`session.purged`（均在 definer 函数内写入，调用方无法跳过）与 `audit.forensic-exported`（先审计后交付，含包哈希），失败即拒绝或回滚。
  - 断链被签进检查点并归档，而不是停签或洗白。
- **取证包内容与导出控制**：
  - 本步只有审计范围：审计行为 L2（成员标识、对象标识、变更摘要；实体只以句柄出现，不做解析），不含会话事件与消息正文。
  - 只有不兼任租户管理员、不是平台管理员的本租户审计员能导出；数据库约束保证管理员与审计员互斥。
  - `caseRef` 受格式约束，界面提示不得填写个人信息。
  - R15 仍在：租户管理员可新建并控制一名审计员（傀儡审计员）。本步包内只有 L2，影响有限；会话范围推迟到有双人控制且一并处理 R15 时再做。
- **静态加密**：
  - 取证包整体以 AES-256-GCM 加密，口令由浏览器生成（130 位熵）、只显示一次，服务端不保存、错误不回显；
  - 包在服务端只存在于内存，不落盘；包离开系统后的保管由审计员负责（运维文档写明：口令与包分开传递）；
  - 归档对象最高 L2、未加密，依赖生产数据盘加密（4.3 评估）。
- **敏感数据**：
  - 测试、冒烟与已知答案向量只用合成数据；
  - `session.purged` 审计不含标题与内容；
  - 归档对象不含会话事件内容，故 WORM 不阻碍保留期清理与删除权。
- **会话清理的破坏性**：
  - 默认永不清理；首次设置与缩短都有 7 天冷静期，待生效的缩短对审计员可见；
  - 只经 `guling_archiver` 的 definer 函数，逐条件复核（含紧急访问、滞后）；
  - 清理前重算段与叶子；没有截止时间不早于结束时间的已归档覆盖检查点就不删；
  - 启用前须取得法务确认（阻断项）。
- **剩余风险**（写入 11 风险）：
  - 最近检查点之后的窗口（R14 缩小为此项）；
  - 宿主 root 可读签名私钥（4.3 前）、可绕过 SeaweedFS 锁与拨动时钟（新风险，生产建议外部对象锁存储或离线锚定）；
  - 截断检查点表只能借归档副本发现；
  - 断点确认由所有者登记（异常检查点仍在 WORM 中）；
  - 只改写已覆盖会话事件的篡改要到 `--deep` 或清理前重算时才发现；
  - 内核侧会话副本在实例停止前仍在（新风险，以 4.6 池回收约束实例存活时间低于最短保留期）；
  - 无诉讼保全；`entity_handles` 映射（L3 原值密文）永久保留（R19 (d)，5.3）；
  - R15 傀儡审计员（见上）；
  - `set_tenant_session_retention` 的操作者由 server 传入：函数只能检查其为本租户的租户管理员，无法证明请求确实来自该成员（server 被攻破时可冒名修改保留期，但冷静期、审计与审计员可见的待生效值仍在）。

## 被否决的更简单方案

见 ADR-0023：全平台一个根、逐行签名、会话事件进审计链、逐行哈希列、Merkle 树、复用服务令牌密钥、HMAC、沿用 `guling_app` 到 4.3、只存数据库不做外部副本、本地追加写文件、外部锚定、server 内定时器、宿主 crontab、pg_cron、断链即停签、归档失败即拒绝业务、数据库导出、多文件归档格式、不加密、本步提供会话范围导出、默认 180 天立即生效、只删事件、分区删除、软删除、审计按保留期删除。另：

- **`@aws-sdk/client-s3`**：依赖树大，只用到少数请求；SigV4 以 AWS 文档示例为测试向量自写。
- **服务端生成并返回口令**：口令出现在响应里；改为浏览器生成、随请求提交。
- **包暂存服务端、分两步下载**：服务端只读根文件系统，暂存即落盘；改为一次请求、内存生成并返回。
- **叶子表与检查点合并为 JSON 列**：覆盖水位查询需要展开全部历史检查点。保留独立表，以事务级标记触发器与提交时的根校验防止事后添加叶子。
- **按日历日切分会话事件**：迟到提交的行会漏签；改用每会话序号水位，并以数据库独占的 `created_at` 与段时间规则防止洗白。
- **单个归档对象装下整期内容**：大租户的单期审计行可能超出 archiver 内存上限；改为 16 MiB 分部分。

## 偏离

- 会话范围的取证包推迟（规格"不做"），4.5 完成标准以审计范围的取证包满足。
- NFR-CMP-002 的"保留期可配"以归档对象锁保留天数满足；数据库内审计记录本步永久保留。
- 会话保留期默认不清理（REQ-SES-009 要求"按租户配置"，未配置即不清理）。
- 原计划 4.3 的"专用最小授权数据库角色"中，archiver 这一个提前到本步。

## 待决问题与阻断项

- **阻断项**：任一租户启用会话清理前，须取得法务对保留期的书面确认（病历类数据的法定保存期限是否适用于古灵会话）。
- 会话范围导出的双人控制细节与 R15 的处理（后续步骤）。
- 4.10 的执行者子会话（ADR-0012）上线时，须重新审视 `purge_session`：父子会话的清理顺序与覆盖条件。
- 4.3 对 `session_events.payload` 列级加密后，行哈希改为对存储的密文计算（版本 `guling-sessev-v2`），还是对明文计算，在 4.3 设计中决定。
- 8.2 openGauss 适配：须确认其 jsonb 文本输出与 PostgreSQL 逐字节相同，否则行哈希不可复现（届时以版本字段区分）。
- ~~SeaweedFS 3.99 是否通过探针未核实~~：T001 已决——3.99 不合格，锁定 4.53（见修订记录）。

## 需要同步的文档

- **arc42**：
  - 05（构件：archiver、ArchiveService、ForensicService、校验工具、对象存储用途）；
  - 06（运行时视图：每轮检查点与归档、断点与确认、取证包导出、会话清理）；
  - 07（7.1 网络表加 `archive` 与 archiver、seaweedfs 改网络；compose 说明；SeaweedFS 版本与参数；归档桶）；
  - 08（8.7 审计：检查点、增量校验、断点、保留期、取证包；8.4 数据保留）；
  - 11（风险）：
    - R14 改写为剩余窗口；
    - R15 加入傀儡审计员对取证与将来双人控制的影响；
    - R18 注明 archiver 已有专用角色；
    - 新增：宿主 root 与 SeaweedFS 侧门、检查点表截断依赖归档副本、内核侧会话副本（以 4.6 运行时池回收约束实例存活时间低于最短保留期）、无诉讼保全。
- **术语表**（`docs/01-requirements/glossary.md`）：检查点、断点确认、取证包、归档对象、会话保留期 / 冷静期。
- **ADR-0006**：补充说明 ADR-0023 增加第四类独立进程（archiver）。
- **ADR-0016**：补充说明 R14 主要部分由 ADR-0023 消除，剩余窗口。
- **路线图**（不改状态）：
  - 4.3 的推迟项：Transit 签名、SM2 / SM3、payload 加密后的行哈希版本、archiver 数据库口令交由 OpenBao 静态角色轮换；
  - 4.6：archiver 的 CronJob 形态、运行时池回收约束实例存活时间低于最短会话保留期。
- **数据库**：`docs/05-database/design.md` 迁移表、角色清单（`guling_archiver`）、保留期说明；`pnpm db:docs` 生成的数据字典。
- **PRD**：
  - `PRD-approval-audit.md`：REQ-AUD-001 注（会话事件由签名摘要覆盖已交付）、REQ-AUD-002 注（增量校验已交付）、REQ-AUD-003 注（本步为审计范围）；
  - `PRD-session.md`：REQ-SES-009 注（默认不清理、范围、冷静期、保留期从关闭或首次中断时起算、保留与删除的内容、法务前置）。
- **NFR**：NFR-SEC-005 测量方法写明校验工具；NFR-CMP-002 注。
- **运维文档**（`docs/07-operations/README.md`）：
  - archiver 配置、数据库角色与密钥（生成、备份、指纹登记到合规登记、轮换）；
  - 归档桶创建（对象锁、版本控制、保留期 ≥ 186 天、COMPLIANCE）与生产存储建议；
  - 告警清单与 `audit.chain-broken` 处置、`pnpm audit:ack`；
  - 取证包导出与校验（工具用法、指纹取自合规登记、口令与包分开传递、工具哈希、`--archive-dir`）；
  - `pnpm audit:verify --deep`；`pnpm audit:ack` 三种确认（断点、会话异常、归档不一致）与其可见性；离线锚定建议；
  - dev-ports 只用于本地开发，不进入生产拓扑；
  - 启用会话清理的法务前置。
- **合规**（`docs/08-compliance/README.md`）：审计签名公钥指纹登记、保留期法务确认作为证据项。
- **规格 015**：服务网络清单与 internal 网络列表。
- **`docker-compose.yml`**：头部注释与固定地址注释（archiver .25 / archive .20、seaweedfs archive .10、dev-ports archive .80）。
- **规格 017**：注明 `break_glass` 由 `purge_session` 清理（审查结束后）。
- ADR-0023 状态；路线图 4.5 状态与进展日志（由协调方更新）。

## 验收标准 → 测试

用例名以 `REQ-AUD-003` / `REQ-SES-009` / `REQ-AUD-002` / `NFR-SEC-005` / `NFR-CMP-002` 开头。

| AC | 测试 |
|---|---|
| AC1、AC3 | `packages/core/test/archive-checkpoint.test.ts`：<br>- 规范文本与字段；<br>- 已知答案向量（行哈希、叶子、根、空根、字节序排序、大写会话标识被规范为小写）；<br>- 补齐顺序与空日；<br>- 即时检查点截止时间递增；<br>- 截止边界（最后一行早于截止、下一行不早于截止）；<br>- 水位：迟到提交的行进入下一期、不重复；<br>- `session-stale`、`session-gap` 只记入该会话异常且该会话不出叶子；<br>- 异常超过 500 项转 `broken`；<br>- 幂等（假存储模拟唯一冲突）；<br>- 未处置的会话异常每期重复、`--session` 确认后水位重置并在 `acks` 中出现；<br>- `history` 累加 |
| AC1、AC3（数据库） | `packages/db/test/archive.isolation.test.ts`：<br>- 检查点触发器：序号、`prev_hash`、截止时间递增、未来截止被拒、`hash`、`created_at` 被强制；<br>- 叶子只能为本事务插入的检查点添加（事务级标记），并经 `Transactor.inTenant`（保存点内）插入检查点与叶子成功、另一事务追加叶子被拒；`from_seq` 衔接；<br>- `audit_events` 会话筛选索引被 `searchAudit` 查询使用（`explain`）；<br>- 提交时根校验（`collate "C"`）；<br>- 四张表拒绝改删与 TRUNCATE、全部 `force row level security`、他租户 0 行；<br>- `session_events.created_at` 不可由应用写入、被强制为 `now()`；`seq` 不是最大加 1 即被拒；<br>- 微秒时间与 `payload::text` 取值与 core 计算一致 |
| AC2 | `archive-checkpoint.test.ts`：<br>- 链头被改、签名被改、`body` 与 `hash` 不符、`prevHash` 断开、新行复算不符时，生成 `broken` 检查点并归档、告警 `audit.chain-broken`，其他租户照常；<br>- 此后每期带断点；<br>- 确认后恢复 `ok` 并以新链头为起点；`history` 保留断点与确认计数；<br>- 发现新确认时记 `level: alert`。<br>`packages/db/test/audit-ack.isolation.test.ts`：<br>- 只有所有者可插入确认；`chain` 只能指向 `broken` 检查点；按 `kind` 的必填约束；格式约束；<br>- 三种确认都同事务写入 `audit.break-acked`，审计失败则确认回滚。<br>`audit-cli.isolation.test.ts`：空链与首条非 `tenant.created` 或 `tenant.bootstrapped` 的截断提示 |
| AC4 | `packages/db/test/archiver-role.isolation.test.ts`：<br>- `guling_app` 插入三张表、执行 `purge_session` / `sessions_to_purge` 一律被拒；<br>- `guling_archiver` 不能绕过 RLS、无 delete 权限。<br>`packages/crypto/test/checkpoint-signer.test.ts`：非 Ed25519、私钥与公钥包不配对、重复 `kid`、禁止的服务令牌公钥、`kid` 与指纹。<br>`apps/server/test/config.test.ts`、`apps/server/test/archiver-config.test.ts`：<br>- 文件形式、缺失拒绝启动；<br>- 审计公钥与 server / data-plane 服务令牌公钥相同则拒绝；<br>- `http://` 需显式确认；<br>- 保留天数下限 186；滞后上限 30 |
| AC5 | `apps/server/test/archive-s3.test.ts`：<br>- SigV4 以 AWS 文档示例为向量；`redirect: 'error'`；<br>- 进程内假 S3 断言对象锁头、校验和、对象键与分部分（单期 40 MiB 审计行时内存峰值不超过 2 个部分，大小测试）；<br>- PUT 前键已存在即停止且不覆盖；<br>- PUT 后 HEAD 模式或保留截止不符不写回执；<br>- 探针各项任一失败即不归档不清理；<br>- 对账：最大序号、校验和、`versionId`、下一键存在、多版本任一不符即告警并停止清理；<br>- 叶子比对不符告警；<br>- 公钥对象按未归档的 `kid` 写入；<br>- 过期探针版本清除；<br>- 两个 `runOnce` 并发（咨询锁）只产生一个版本；<br>- PUT 后崩溃（无回执）重跑时采纳；键存在但版本多于一个、校验和或保留截止不符时为不一致；<br>- 确定性：同一检查点两次生成的部分逐字节相同；<br>- 保留期已过的对象缺失不算不一致；<br>- 归档类确认后以重发键写入并恢复，原版本仍被报告。<br>冒烟 `archiveProbeCheck`、`archiveCheck`（真实 SeaweedFS，含 Admin 正向对照） |
| AC6 | `archive-checkpoint.test.ts`：<br>- 签名、归档失败告警并重试；<br>- 滞后超过阈值时告警；<br>- 审计写入与会话不受影响；<br>- 日志中不含行内容与密钥 |
| AC7 | `apps/server/test/audit-archive.isolation.test.ts`：<br>- `getAuditArchive` 权限（审计员、平台管理员 200，租户管理员 403）；<br>- 待生效的保留期缩短对审计员可见；<br>- 增量校验的各原因码（含 `checkpoint-broken`、`body` 与 `hash` 不符）；<br>- `full` 模式；`unsignedRows`。<br>`packages/db/test/audit-cli.isolation.test.ts`：`--deep` 发现改写的已覆盖会话事件、无 `session.purged` 的整会话删除、事后添加的叶子（所有者禁用触发器后）、根与叶子数不符、段时间越界、检查点签名不符。<br>`apps/workbench/test/console/AuditPage.test.tsx`：归档区域、断点、指纹显示、待生效缩短 |
| AC8 | `apps/server/test/forensic-export.isolation.test.ts`（真实数据库）：<br>- 只有审计员可导出（租户管理员、平台管理员、成员 403）；<br>- 数据库拒绝同时持有 `tenant_admin` 与 `auditor`；<br>- 区间倒置 400；超限 413；限流与并发 429；<br>- 审计失败 503 且不返回包；<br>- 审计含包哈希且与响应头、文件一致；<br>- 导出期间并发写入不影响包的一致性（`REPEATABLE READ`）；<br>- 口令不出现在日志、审计与错误响应中；<br>- 包中不含会话事件与句柄解析结果。<br>`apps/workbench/test/console/ForensicExportDialog.test.tsx`：口令由 `crypto.getRandomValues` 生成、只显示一次、格式 |
| AC9 | `tools/forensics/test/verify.test.ts`：<br>- 已知答案向量与 core 一致；<br>- 合法包且无尾部退出码 0（边界证据行不导致 4），含真实未签名尾部退出码 4；边界证据 `prevHash` 或时间不符退出码 1；<br>- `history` 总是打印、非零标出；确认后的 `broken` 检查点仍使跨越它的区间返回 1；<br>- 以下情况分别得到对应退出码与定位：篡改任一审计行 / 检查点正文、删中间检查点、截断文件、错口令、未信任指纹、换公钥重签、`end` 记录数不符、重复 `kid`、非规范正文、改动 scrypt 参数、超长行、未知记录类型、会话范围记录类型、跨越 `broken` 检查点、截止边界不符；<br>- 迟签检查点被标注；<br>- `--archive-dir`：正文逐字节不同、同一序号多个正文、归档中有更新的检查点；不给该参数时的提示；<br>- 把工具文件单独复制到临时目录以子进程运行；Node 版本检查。<br>端到端：`apps/server/test/forensic-roundtrip.isolation.test.ts` 以表所有者改写 / 删除 / 截断已覆盖的审计行，工具定位到对应检查点；截断检查点表时只有配合 `--archive-dir` 才失败（NFR-SEC-005） |
| AC10 | `apps/server/test/retention.isolation.test.ts`：<br>- 权限；默认 null；范围 186–3650；<br>- 首次设置视同缩短、缩短设冷静期、延长与改回 null 立即生效且不改冷静期；<br>- 审计 `tenant.retention-changed` 由函数写入；审计失败 503 不生效；<br>- 应用角色不能直接更新三列 |
| AC11 | `packages/db/test/purge.isolation.test.ts`：<br>- `purge_session` 逐条件拒绝：未结束、未到期、保留期为 null、冷静期、待办、`unknown` 写操作、进行中的紧急访问、待审查的紧急访问（`review-pending`）、未覆盖、覆盖检查点截止早于 `closed_at`、覆盖检查点未全部归档、滞后（含 `p_max_lag_days` 大于 30 时按 30 计）、最新检查点为 `broken`（`chain-broken`）、他租户、无租户上下文；<br>- `closed_at` 为 null 的历史中断会话不是候选；<br>- 审查完成的紧急访问随会话删除；<br>- 删除的表与条数；`session.purged` 由函数写入，审计失败整体回滚；<br>- 保留审计、检查点、叶子、句柄映射；<br>- 倒填 `closed_at` 被拒，首次进入 `interrupted` 后关闭不改变 `closed_at`；<br>- `session_events` 直接 UPDATE / DELETE / TRUNCATE 被触发器拒绝（含所有者）；<br>- 应用角色与 archiver 角色无 delete 权限。<br>`packages/core/test/archive-retention.test.ts`：<br>- 存在未处置断点、探针、对账或叶子比对失败时不调用清理；<br>- 清理前重算段与叶子、或窗口内检查点的根不符即 `session.purge-mismatch`；<br>- 每轮上限 |
| AC12 | 冒烟 `archiveProbeCheck`、`archiveCheck`、`seaweedPortsCheck`、`forensicCheck`（锁未生效时失败，不跳过）；`tools/stack/test/network-checks.test.ts`（`SERVICE_NETWORKS`、`INTERNAL_NETWORKS` 含 `archive`）；外网探测含 archiver 与 seaweedfs；日志扫描密钥集合；`tools/stack/test/env.test.ts`（审计密钥不覆盖、S3 身份限定到归档桶、`database_url_archiver`）；`packages/db/test/role-password.test.ts`（SCRAM 校验值格式与可登录，明文不出现在执行的 SQL 中） |

## 验证方式

- `pnpm check`（含新的依赖规则：`tools/forensics/src` 只能引用 `node:` 模块）。
- `pnpm test:isolation`（新增隔离测试；规格涉及审计、权限与数据删除）。
- `pnpm stack:up && pnpm stack:smoke`（新增 4 项冒烟，网络拓扑改变）。
- 手工：以 `stack:up` 打印、并登记到合规登记的指纹运行 `node tools/forensics/src/verify.ts`，校验控制台导出的包；下载归档桶对象（含版本）后以 `--archive-dir` 交叉校验；结果记入进展日志。
- 内核适配层未改动，不需要 `pnpm test:contract`。

## 修订记录

- 2026-11-14（安全审查不通过：5 高 5 中；文档审查不批准：15 条。方向认可，以下全部采纳）：
  - **角色**：本步即新增 `guling_archiver`（独立连接串），检查点三表的插入、`purge_session` 与候选函数只授予它，`guling_app` 只读。`closed_at` 由触发器独占写入，覆盖检查点截止时间须不早于 `closed_at`。清理与保留期函数在函数内写审计。滞后检查移入 `purge_session`（上限 30 天）。
  - **取证包**：会话范围移出 4.5，后续以双人控制提供，记录 R15 傀儡审计员问题。`audit.export` 排除租户管理员与平台管理员。数据库约束保证管理员与审计员互斥。
  - **网络**：SeaweedFS 移到专用 internal 网络 `archive` 并加固，冒烟探测全部非 S3 端口，同步规格 015 网络检查。
  - **防回滚与一号两签**：PUT 前 HEAD（可选 `If-None-Match: *`）、LIST 对账（最大序号、校验和、`versionId`、下一键不存在）、对象版本检查；校验工具 `--archive-dir` 逐字节比对。改写 ADR 后果：截断检查点表依赖归档副本发现。
  - **防叶子洗白**：`--deep` 重算全部根与叶子数并比对归档叶子；archiver 归档后比对一次叶子；`session-stale`；段时间规则；`session_events.created_at` 列级授权与强制 `now()`、序号检查。
  - **断链**：签名并归档 `broken` 异常检查点、继续签名；`session-gap` 限于会话并写入检查点；检查点触发器拒绝未来截止并强制 `created_at`；所有者专用的 `pnpm audit:ack` 与只追加的确认表。
  - **对象锁保证**：PUT 后 HEAD 核对模式与保留截止；探针增加缩短保留期、版本控制、删桶、保留头、删除尝试后按版本读取；冒烟以 Admin 正向对照；清除过期探针版本；T001 确认校验和支持；无可用 SeaweedFS 版本即先修订 ADR（候选 MinIO），冒烟失败不跳过。
  - **校验工具**：退出码 0 需至少一个受信任检查点且无未签名部分，新增 4；迟签标注；截止边界；固定 scrypt 参数与 `maxmem`、重复 `kid`、规范正文、行与记录上限；Node ≥ 24；指纹取自合规登记。
  - **清理安全**：清理前重算段与叶子；导出在 `REPEATABLE READ READ ONLY` 事务中读取；删除显式按 `tenant_id` 过滤；归档对象分部分并有大小测试。
  - **保留期**：可空，默认永不清理；首次设置视同缩短；范围 186–3650；法务确认为阻断项；待生效缩短对审计员可见；剩余风险加入无诉讼保全与句柄映射永久保留。
  - **依赖**：依赖规格 017 的 `break_glass`（迁移 0015，复合外键到 `sessions`），清理在进行中或待审查（`review-pending`）时拒绝，审查完成后随会话删除；本迁移排在 0015 之后；4.10 执行者子会话须重新审视 `purge_session`。
  - **细节**：读链头时短暂取 `audit:` 咨询锁；"截止 + 10 分钟"由数据库 `now()` 判定；叶子触发器强制 `created_at` 并检查 `xmin`；server 重算 `sha256(body)`；叶子按字节序（`collate "C"`）；会话标识小写；`event.payload` 为 `payload::text` 原文；openGauss jsonb 文本一致性（8.2）；审计密钥不得等于 server / data-plane 服务令牌密钥；包内只有句柄、从不解析；口令校验错误不回显；S3 请求 `redirect: 'error'`；每张新表写明 `force row level security`；为每个未归档的 `kid` 写公钥对象；server 新 secret `audit_public_keys`。
  - **文档同步**：ADR-0006 补充第四类进程；路线图 4.3 / 4.6 推迟项；术语表；arc42 7.1；内核侧会话副本风险条目。
- 2026-11-14（复审附条件通过，条件全部采纳，规格与设计批准）：
  - archiver 按租户持会话级咨询锁、归档字节确定性切分、崩溃后采纳、归档不一致以所有者确认退出（两版本都留在 WORM）、对账容许保留期已过的对象缺失；
  - 检查点携带签名的累计 `history`，`audit:ack` 同事务写 `audit.break-acked`、archiver 见新确认即告警，跨越 `broken` 检查点即使已确认也返回 1；
  - 清理前重算窗口内检查点的根；边界证据单独报告、退出码 4 只对应真实未签名尾部；角色口令用 SCRAM 校验值；dev-ports 只用于本地；保留期从首次中断起算；
  - 叶子触发器改用事务级标记（保存点安全）；`audit:ack --session` 处置会话异常；
  - 交付 2.8 / 2.10 推迟项（会话筛选索引、截断提示）；
  - migrate 取得 `ARCHIVER_DB_PASSWORD_FILE`；先撤销表级 insert 再列级授权；保留期操作者由调用方传入记为剩余风险；`purge_session` 拒绝 `chain-broken`；历史中断会话不是候选；186 天为产品选择。
- 2026-11-14（T001 实测）：`chrislusf/seaweedfs:3.99` 不合格（默认可删除已加锁的桶；忽略 `If-None-Match: *`；不校验 `x-amz-checksum-sha256`）；`chrislusf/seaweedfs:4.53`（`sha256:ccad23e18639c8b98cee17e7100b95830a06077b56d8e5b006d6dcf8ec5e94a0`）11 项全部通过（含加固后与重启后复测），ADR-0023 不需修订，MinIO 未启用。部署：
  - 启动参数 `server -dir=/data -s3 -s3.config=… -s3.allowDeleteBucketNotEmpty=false -s3.autoCreateBucket=false -s3.iam=false -s3.port.iceberg=0 -s3.port.lance=0 -ip=127.0.0.1 -ip.bind=127.0.0.1 -s3.ip.bind=0.0.0.0`；
  - `user: "1000:1000"`、`cap_drop: [ALL]`、`no-new-privileges`、只读根文件系统 + tmpfs `/tmp`，不需补回能力；`seaweed` 卷须重建（原卷属主为 root）。
  - 18333（S3 gRPC IAM 缓存端口）无法关闭、与 8333 同绑定：`seaweedPortsCheck` 把它列为例外，由仅含 archiver（与 dev-ports）的 internal `archive` 网络约束；gRPC mTLS（`security.toml`）未验证，列入 4.3。
  - 就绪：日志"S3 API Server started"早于对象锁就绪（重启后首个加锁 PUT 曾返回 500）——健康检查与 archiver 以真实 S3 请求（带重试）判断就绪，不用 `nc -z`。
  - archiver 身份除 Read / Write / List 外需要 `PutObjectRetention`、`GetObjectRetention`、`GetBucketObjectLockConfiguration`；即使如此仍不能缩短保留期、删除版本、删除桶或暂停版本控制（实测）。
- 2026-11-15（步骤 4.3 文档审查的连带修订）：
  - 迁移改名 `0017_audit_archive.sql`（4.2 已占用 0015、0016）；规格 019 的迁移为 `0018_service_roles.sql`。
  - 去掉迁移时的 `alter role guling_archiver … password`、secret `archiver_db_password` / `ARCHIVER_DB_PASSWORD_FILE` 与 `.env` 键 `PG_ARCHIVER_PASSWORD`。4.3a 之前，口令只在首次由 `pnpm stack:up` 以客户端计算的 SCRAM 校验值设置一次、此后不改写；4.3a 以 OpenBao 静态角色接管并立即轮换。
  - 去掉"动态凭据"措辞（4.3a 采用静态角色口令轮换，ADR-0024）。
  - SeaweedFS 版本统一为 4.53。
  - 本规格（步骤 4.5）是步骤 4.3a 的硬前置。
- 2026-11-15：明文闸门（4.3b 审查第 3 条，按安全审查默认拒绝）——`session_events.payload` 明文列存在时 archiver 拒绝启动（`level: fatal`、`archive.backfill-pending`），除非显式设置非生产确认 `GULING_ALLOW_PLAINTEXT_ARCHIVE=1`；该变量只在 `NODE_ENV` 明确为 `development` 或 `test` 时生效（未设置或其他取值按生产处理，拒绝启动；规格 020 安全审查），取值不是 1 也拒绝启动；本地 compose 的 archiver 同时设置 `NODE_ENV=development` 与该变量（带注释）。测试：`apps/server/test/archiver-config.test.ts`。
- 2026-11-15（实现中的偏离）：
  - **确认序号与重发**：`audit_break_acks` 增加触发器分配的租户内序号 `seq`（从 1 连续），归档重发键为 `<seq>-<part>-r<确认序号>.ndjson`；`audit_archive_receipts` 增加 `attempt`（0 为首次归档，否则为归档类确认的序号），主键为 `(tenant_id, checkpoint_seq, part, attempt)`。
  - **`pnpm audit:ack --archive`** 另需 `--objects-file`（JSON 数组 `[{ key, versionId }]`，取自 `audit.archive-mismatch` 告警）：所有者命令不持有 S3 凭据，不能自己列出版本。
  - **`--session` 确认**只接受最新检查点列为异常的会话；有会话类确认的会话永不清理（清理前检查计为 `acknowledged`）——取更严格的读法。
  - **会话异常上限**为每个检查点 500 项（不是 1000）：1000 项放不进 64 KiB 规范文本；超过 500 即 `broken`（`too-many-anomalies`）。
  - **`leaves` 归档记录**每条至多 3000 个叶子（不是 10000），使单条记录 ≤ 约 700 KiB。
  - **对账**：经 ListObjectVersions 核对每个有回执对象的 `versionId` 与 ETag；SHA-256 校验和（HEAD）只核对最新检查点的各部分。
  - **会话筛选索引**：jsonb 运算符不是 leakproof，在 RLS 下不能成为索引条件；改为 leakproof 包装函数 `audit_payload_session(payload)` 上的表达式索引，筛选成为 `audit_events_target` 与 `audit_events_session` 的 BitmapOr（无超级用户时函数不带 leakproof 创建，索引仍在、计划较粗）。
  - **archiver 进程**：命令为 `node src/archiver-main.ts`（镜像工作目录 `apps/server`），另有 `--probe`（只跑 WORM 探针，供冒烟）；`pnpm stack:up` 分两阶段：先启动除 archiver 外的服务，再设置 `guling_archiver` 口令（客户端 SCRAM 校验值，只在该角色尚无口令时）并创建归档桶，最后启动 archiver。SeaweedFS 数据卷改名 `seaweed-archive`（以 1000:1000 运行，需要新卷）。
  - **明文闸门**：见上一条修订记录（同日）。
  - **截断提示的链首**：除 `tenant.created` 外也接受 `tenant.bootstrapped`（由 bootstrap 命令写入，规格 005）为合法的第一条，二者都不提示"链首可能被截断"。
  - **清理覆盖条件**：要求最新的完整归档检查点序号 ≥ "覆盖叶子之后、截止时间 ≥ `closed_at` 的第一个检查点"（归档按序进行，已归档检查点构成前缀）。
- 2026-11-15（代码安全审查修复）：
  - M1：叶子触发器的期望起点改为 `greatest(该会话叶子的最大 to_seq, 该会话 session 类确认的水位)`，与 archiver 的水位规则一致（`audit:ack --session` 之后的新事件不再使检查点事务永久回滚）；假存储同样执行该规则，隔离测试覆盖"异常 → 确认 → 新事件 → 下一检查点成功、叶子从水位起"。
  - L1：compose 的 archiver 不再写死放行：`NODE_ENV: ${ARCHIVER_NODE_ENV:-production}`、`GULING_ALLOW_PLAINTEXT_ARCHIVE: ${GULING_ALLOW_PLAINTEXT_ARCHIVE:-}`（默认拒绝）；本地 `pnpm stack:up` 把 `ARCHIVER_NODE_ENV=development` 与 `GULING_ALLOW_PLAINTEXT_ARCHIVE=1` 写入 `.env`（已有 `.env` 缺少时补上，显式取值保留）。
  - L2：`guling_archiver` 对 `tenants` 只有 `(id, code)`、对 `sessions` 只有 `(id, tenant_id, created_at, closed_at)` 的列级 select；`audit_events`、`session_events` 仍为整表读取（哈希需要全部列）。
  - L3：明文闸门经 `pg_catalog`（`pg_attribute` / `pg_class`）判断 `session_events.payload` 是否存在，不用 `information_schema`（后者对无权限的列不可见）。
  - L4：server 未配置审计公钥时只有 `NODE_ENV=test` 使用临时密钥，其他环境拒绝启动。
  - L5：校验工具对没有任何检查点的包返回 1（没有已签名的锚点），不再返回 4；规格 AC9 退出码 1 的说明同步。
  - R1（复审）：`purge_session` 在覆盖检查之前，若该会话有 `kind = 'session'` 的确认即返回 `acknowledged`、不删除（叶子从确认水位续出后，最大 `to_seq` 可能覆盖到最大序号，而水位之前的行从未签名）；`PurgeOutcome` 增加 `acknowledged`。
- 2026-11-15 规格 019（步骤 4.3a）接管：
  - 检查点签名改为 Transit `guling-audit-checkpoint`（`CheckpointSignerPort` 增加可选的 `prepare()`，`sign` 可异步；签名前固定版本、`kid` 计算不变，返回值先验证）；公钥集合 = Transit 各版本 + `platform/archiver/legacy-audit-keys`；Transit 新版本须重启 archiver 与 server 才进入公钥集合（`secrets:rotate audit-checkpoint` 自动重启）。
  - archiver 不再挂载任何文件：`DATABASE_URL`（无口令）+ 静态角色 `guling-archiver`；S3 密钥与服务令牌公钥来自 `platform/archiver/*`；`pnpm stack:up` 不再设置 archiver 口令（创建静态角色时立即轮换，4.5 的口令即失效）。
  - SeaweedFS 增加 gRPC mTLS（`pki-seaweed/`）与 volume / filer JWT。
- 2026-11-15（规格 020，步骤 4.3b，明文闸门之外的修订）：
  - **AC3 行哈希 v2**：`sessionEventHash(tenantId, sessionId, row)` 按行选择版本——密文行为 `guling-sessev-v2`，输入 `["guling-sessev-v2", tenantId, sessionId, seq, atMicros, type, base64(payload_enc)]`（RFC 4648 标准字母表、带填充、无换行，SQL 中去掉 `encode` 的换行）；明文行仍为 `guling-sessev-v1`。archiver 对 `session_events` 改为列级只读（含 `payload_enc`），`tenant_data_keys` 列级只读且不含 `wrapped`（迁移 0019）。
  - **检查点 `v: 2`**：`keys`（版本号大于此前已记录最大版本的全部 DEK 行，首个 v2 检查点记录全部；每项 `{ alg, kcv, purpose, version }`）与必填的 `resolved`；只核对 `created_at < cutoff` 的 DEK 行。
  - **DEK 断点**：`dek-mismatch` / `dek-missing` / `dek-gap` / `dek-unaudited`，按 `(purpose, version, reason)` 去重；以"恢复"或所有者的 `dek` 类确认（`audit_break_acks.kind = 'dek'`，`pnpm audit:ack --dek <columns|handles>:<版本>`）解决，计入 `history`。
  - **`v` 单调**：`audit_checkpoints` 的触发器拒绝在 v2 之后插入 v1。
  - **校验工具**（`tools/forensics`）：接受 v1 与 v2、`v` 不回退、`keys` 严格解析与按系列衔接、DEK 断点的 `resolved` 与 `history` 规则；报告增加 `failures`。已知答案向量增加 v2 一组（`packages/core/test/archive-kat.ts` 与 `tools/forensics/test/kat.json`），由 `packages/core/test/archive-checkpoint.test.ts` 与 `tools/forensics/test/verify.test.ts` 检查。
  - **非生产的会话确认**：已被 v1 叶子覆盖、随后在非生产回填的行不会重新出段，`audit:ack --session` 无法按原文确认；这些会话在 `--deep` 与清理前重算中报告差异、永不清理（本地建议 `stack:reset`）。
- 2026-11-15 注记（规格 032 草稿，ADR-0037）：下线并擦除的租户在保留期满后由 archiver 清除——检查点表增加 `final`（签名的规范文本随之增加该字段，检查点格式版本递增，校验工具同步）；archiver 先为该租户签发并归档最终检查点，再调用所有者授予 `guling_archiver` 的受控函数 `purge_erased_tenant`（前置在函数内核对，事务级标记下放行该租户的 `audit_events`、叶子、确认、会话与会话事件的删除）；`audit:verify --deep` 与取证工具对有最终检查点的租户报告"已封存并清除"；归档对象在对象锁到期后由 archiver 删除（archiver 的 S3 身份增加归档桶的 `DeleteObject` / `DeleteObjectVersion`）。本规格"保留不删"与"审计记录本身的保留期删除"两处以此为例外，实现随 5.3。
- 2026-11-16 注记（规格 035，步骤 6.1，ADR-0040 对 ADR-0023 的修订）：评测会话（`sessions.eval_run_id` 非空）与普通会话同样只由 `purge_session` 在保留期满且已被检查点覆盖后清理，不新增清理路径、不改条件；`feedback.session_id` 以 `on delete cascade` 随会话删除，`eval_case_results.session_id` 以 `on delete set null` 解除引用，`sessions.eval_run_id → eval_runs` 为 `restrict`（运行与评测集只能先归档，无会话引用后由 server 作业删除）。评测会话的工具审计载荷带 `evalRunId`。
- 2026-11-16 注记（规格 035，安全复审修订）：`sessions_to_purge` 重建——评测会话（`eval_run_id` 非空）按 `least(EVAL_SESSION_RETENTION_DAYS（archiver 配置，默认 30，范围 1–186）, 租户保留期)` 入选，租户保留期为"永不"时只看前者；所属运行 `erasure_pending_at` 非空的评测会话不看保留期。`purge_session` 本身的条件（已归档检查点覆盖、归档滞后）不变。
