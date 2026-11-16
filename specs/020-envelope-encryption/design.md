---
status: approved (autonomous, 2026-11-15)
spec: 020-envelope-encryption
adrs: [ADR-0025, ADR-0024, ADR-0023, ADR-0019, ADR-0016, ADR-0026]
---

# 列级信封加密：租户 DEK、句柄专用密钥层级、回填、`guling-sessev-v2` 与检查点 `v: 2`、指令哈希改租户 HMAC 设计

硬前置：

- 步骤 4.3a（规格 019，迁移 `0018_service_roles.sql`）已合入；
- 步骤 4.5（规格 018，迁移 `0017_audit_archive.sql`，含临时闸门 `GULING_ALLOW_PLAINTEXT_ARCHIVE`）已合入。

本规格迁移为 `0019_envelope_encryption.sql` 与 `0020_drop_plaintext.sql`。

## 现状盘点

| 对象 | 现有实现（4.3a 合入后） | 本规格的用法 |
|---|---|---|
| R12 明文列 | `sessions.title`（`length ≤ 200`）、`session_events.payload`（jsonb，无长度约束）、`approvals.title / question / options / answer`（0005）、`tool_writes.args / result`（0009）、`space_grants.reason`、`break_glass.reason / review_note`（0015） | 每列增加 `<列>_enc bytea`；0019 收回明文写权限；回填；0020 删除明文列 |
| 句柄映射 | `entity_handles.sealed`（0011，方案 1：`format(1) ‖ nonce(12) ‖ tag(16) ‖ ct`，开销 29 字节，约束 30–1100 字节；主密钥 HKDF 派生的 AES-256-GCM 密钥）；`HandleKeyring`（`packages/crypto/src/handles.ts`）同时负责 HMAC 句柄与加解密 | 增加 `sealed_enc`（句柄 DEK 系列）；主进程的 `HandleKeyring` 只保留 HMAC；旧方案解密移入一次性子命令 |
| 主键生成 | `sessions.id`、`space_grants.id`、`break_glass.id` 有 `default gen_random_uuid()`。`sessions` 已由应用生成；`space_grants`、`break_glass` 依赖默认值（`packages/db/src/access.ts` 的 `insert … returning id`）；`approvals.id` 无默认值 | 三处去掉默认值，应用生成 v4 uuid |
| 可变列的写入 | `PgSessionStore.setTitle`：`where title is null`。审批处理：`where status = 'pending'`。`PgToolWriteStore.transition`：`result = coalesce($4, result)`，只在 `executing → executed / failed` 时给出。`PgBreakGlassStore.review`：`where review_status = 'pending'` | 每条路径改为"明文与密文都为空"才写，见"可变列只写一次" |
| 会话事件序号 | `PgEventStore.append` 以 `insert … select coalesce(max(seq), 0) + 1` 在数据库内分配；`EventLog` 按会话串行；0017 的 `session_events_stamp` 校验 `seq = max + 1`；`session_events_guard` 拒绝 UPDATE | 应用分配序号、加密后显式插入，冲突时重试 |
| 指令审计 | `InstructionService.put`：`after = { sha256, bytes }`（无密钥哈希） | Transit HMAC |
| OpenBao | 规格 019：Transit `guling-tenant-<id>` 已为每个租户创建；server 在 `transit/keys/+` 上只有 `create`；data-plane 无 Transit 权限 | 增加句柄 KEK `guling-handles-<id>` 与各项操作的策略 |
| 数据库角色 | 规格 019 的五个角色与列级授权矩阵；`pg_hba` 按地址 | 授权矩阵按密文列修订；一次性 `guling_backfill`（窗口外 `NOLOGIN`） |
| 会话事件摘要 | 规格 018：`guling-sessev-v1`；检查点 `v: 1`；校验工具严格解析；archiver 的明文闸门 `GULING_ALLOW_PLAINTEXT_ARCHIVE`（4.5 临时） | v2 行哈希、检查点 v2、DEK 核对；4.3b 把闸门改为"0020 之前一律严格" |
| 迁移工具 | `packages/db/src/migrate.ts`：一个事务内执行全部待执行迁移 | 增加 `--to <版本>` |

## 方案

### 加密列清单

- **明文上限**按字节计：数据库字符数上限 × 4（UTF-8 最坏情况）；JSON 列按序列化后的最坏情况。
- **密文列约束**：`octet_length(<列>_enc) between 34 and 50 + <明文上限>`。34 为 `alg 1` 的固定开销，50 为 `alg 2` 的固定开销，4.3c 不需要改约束。

| 表.列 | 编码 | 明文上限（字节） | 密钥范围 | 行键 | 写入者 | 读取者 | 可变 |
|---|---|---|---|---|---|---|---|
| `sessions.title` | 文本 | 800 | 会话（`sessions.id`） | `<id>` | server | server | 只写一次 |
| `session_events.payload` | JSON | 新写入 1,048,576；约束 16,777,216（容纳存量） | 会话（`session_id`） | `<session_id>:<seq>` | server | server（archiver 只读密文字节，不解密） | 否 |
| `approvals.title` | 文本 | 800 | 会话（`session_id`） | `<id>` | server（`ask_user` 与写操作申请经 data-plane 转调） | server | 否 |
| `approvals.question` | 文本 | 8,000 | 会话 | `<id>` | server | server | 否 |
| `approvals.options` | JSON | 4,864 | 会话 | `<id>` | server | server | 否 |
| `approvals.answer` | 文本 | 8,000 | 会话 | `<id>` | server | server | 只写一次 |
| `tool_writes.args` | JSON | 65,536 | 会话（**已存储的** `approvals.session_id`） | `<approval_id>` | data-plane | data-plane（执行）、server（审批界面） | 否 |
| `tool_writes.result` | 文本 | 8,000 | 会话（同上） | `<approval_id>` | data-plane | server（显示）、data-plane | 只写一次 |
| `space_grants.reason` | 文本 | 2,000 | 租户 | `<id>` | server | server | 否 |
| `break_glass.reason` | 文本 | 2,000 | 会话（`session_id`） | `<id>` | server | server | 否 |
| `break_glass.review_note` | 文本 | 2,000 | 会话 | `<id>` | server | server | 只写一次 |
| `entity_handles.sealed` | 原值的 UTF-8 字节 | 1,071 | **句柄 DEK 系列** | `<handle>:<namespace>` | data-plane | data-plane | 否 |

- **`approvals.options` 的上限**：至多 8 项，每项 ≤ 100 个 UTF-16 单元。JSON 转义最坏 6 字节 / 单元，加引号、逗号（存量 jsonb 文本形式为 `", "`）与括号共 4,832，取 4,864。
- **`entity_handles.sealed` 的上限**：方案 1 密文上限 1,100 字节减去开销 29（格式 1 + nonce 12 + tag 16）。
- **会话事件载荷上限**（L9）：以 `JSON.stringify(payload)` 的 UTF-8 字节数计。超过 1 MiB 时，载荷改为 `{"truncated":true,"bytes":<原字节数>,"prefix":"<序列化 JSON 的前 65,536 字节，按码点边界截断>"}`。
  - 工具相关事件（`tool.*`）记 `level: alert` 的 `session.event-truncated`，其他事件记警告；日志只含会话标识、事件类型与字节数。
  - T001 先测存量最大值；存量超过 16 MiB 的行，回填工具停止并报告。
- **列注册表**：`packages/core/src/envelope/columns.ts` 的 `ENCRYPTED_COLUMNS` 是上表的唯一来源，包括表、列、编码、上限、密钥范围、DEK 系列与行键构造。仓储、回填与测试都从它取值；测试断言它与 R12 清单及迁移中的约束一致。

### 密文格式、派生与附加数据（`packages/crypto/src/column-cipher.ts`，纯函数，只用 `node:crypto`）

- **格式**：`ver(1) ‖ alg(1) ‖ dekVersion(u32 大端) ‖ nonce(12) ‖ ct ‖ tag`。
  - `ver = 1`；`alg = 1`：AES-256-GCM，tag 16 字节。
  - `alg = 2` 的解析与开销预留，`open` 遇到即抛 `unsupported-alg`（4.3c 实现）。
- **派生**（L2）：DEK 从不直接用于加密或 MAC。
  - 一律 `HKDF-SHA256(IKM = DEK, salt = 32 个零字节, info, L = 32)`：

    | 用途 | `info` |
    |---|---|
    | KCV | `"guling-dek-v1/kcv"` |
    | 按租户的列 | `"guling-col-v1/tenant"` |
    | 按会话的列 | `"guling-col-v1/session/" + <小写会话 id>` |
    | 句柄映射 | `"guling-handles-v1/seal"` |

  - 派生密钥以 `KeyObject` 保存，按 `(租户, purpose, DEK 版本, info)` 缓存（LRU 50,000 项，随 DEK 缓存项一起失效）。
  - KCV 是完整的 32 字节，检查点中为 64 位小写十六进制（M9）。
- **附加数据**：`header(6) ‖ F("guling-col-v1") ‖ F(租户 id) ‖ F(表名) ‖ F(列名) ‖ F(行键)`，其中 `F(s) = u16 大端字节长度 ‖ UTF-8(s)`。
  - 列名用逻辑名（`payload`，不是 `payload_enc`）。
  - 规范形式：
    - 租户 id 与 uuid 行键为小写带连字符；
    - `seq` 为不带前导零的十进制；
    - 复合行键以 `:` 连接（`handle` 的格式不含 `:`，`<handle>:<namespace>` 按第一个 `:` 无歧义）。
- **接口**：
  - `sealColumn(key: KeyObject, { alg, dekVersion, tenantId, table, column, rowKey }, plaintext) → Buffer`；
  - `parseColumnHeader(bytes)`；
  - `openColumn(key, 绑定字段, bytes) → Buffer`；
  - `deriveKey(dek, info)`；
  - `keyCheckValue(dek)`。
- **已知答案向量**：固定 DEK、nonce 与合成绑定字段，覆盖四种派生、KCV 与密文；写在 `packages/crypto/test/column-cipher-kat.ts`，派生定稿后冻结（修改即测试失败）。
- **密钥承诺**：AES-GCM 不承诺密钥。存储格式保持 `ver = 1`。会话范围取证包要交出会话密钥，因此须等到有密钥承诺的 `ver = 2` 才能发布（规格 AC12；`ver = 2` 的设计随该取证包）。

### DEK 系列与密钥环（`packages/core/src/envelope/`）

- **两个系列**（`tenant_data_keys.purpose`）：

  | 系列 | KEK | 创建者（`datakey`） | 解包者（`decrypt`） | 用于 |
  |---|---|---|---|---|
  | `columns` | `guling-tenant-<id>` | server | server、data-plane、回填身份 | R12 的 11 列 |
  | `handles` | `guling-handles-<id>` | data-plane | data-plane（含其回填子命令） | `entity_handles.sealed` |

  server 对 `handles` 系列的行在数据库中不可见（限制性 RLS 策略），在 OpenBao 中不能解包（策略），因此读不到真实标识（H1）。
- **端口**：
  - `DekStore`：
    - `state(tenantId, purpose) → { tenantStatus, current | null }`，`current` 含 `version`、`alg`、`kekVersion`、`reserved`、`notAfter`；
    - `get(tenantId, purpose, version) → DekRow | undefined`；
    - `insert(tenantId, row)`：单独提交的事务中调用 `dek_insert`（函数自身写审计，N1）；
    - `reserve(tenantId, purpose, version, count) → bigint | null`：独立短事务；
    - `markVerified(tenantId, purpose, version, kekVersion)`。
  - `DekWrapper`（每个系列一个实例；4.3c 的密码机 / 软件 SM4 KEK 实现同一端口）：
    - `generate(tenantId) → { plaintext, wrapped, kekVersion }`；
    - `unwrap(tenantId, wrapped) → KeyObject`；
    - `minDecryptionVersion(tenantId)`；
    - `hmac(tenantId, bytes) → { mac, kekVersion }`（只在 `columns` 系列，server）。
- **`TenantKeyring`**（每进程每系列一个实例；构造参数 `canCreate`、`checkTenantStatus`）：
  - **`prepare(tenantId, n) → Lease`**（M5）：
    - 在业务事务**之前**调用；
    - 确保当前版本已解包、可用于加密（未退役、本地时间早于 `notAfter`、`kekVersion` 不低于 KEK 最低版本），并从本进程持有的额度块中划出 `n` 次；
    - 块不足时调用 `reserve`，块大小为 `max(4,096, n)`。
  - **`seal(lease, columnRef, rowKey, sessionId | null, value) → Buffer`**：
    - 同步，没有 I/O；每次先检查 `notAfter`（docs 7）；
    - 租约用尽即抛 `QuotaExceeded`。
    - 仓储捕获后回滚事务，在事务外以更大的 `n` 重新 `prepare`，再执行一次。
  - **`open(tenantId, columnRef, rowKey, sessionId | null, bytes) → value`**：
    - 按密文头的 `dekVersion` 取该系列的 DEK，缓存未命中时解包；
    - 依次校验长度、`ver`、`alg` 受支持且等于 DEK 行、KCV、GCM。
  - **`evictTenant(tenantId)`**。
- **DEK 缓存**：
  - 键 `(租户, purpose, 版本, sha256(wrapped))`，值为 `KeyObject` 与 KCV 校验结果；
  - 1 小时；每进程至多 10,000 项（LRU）。
- **刷新**：每租户每系列每 60 秒以 `DekStore.state` 与 `minDecryptionVersion` 刷新一次。
  - 租户非 `active`（且 `checkTenantStatus`）→ `evictTenant` 并拒绝；
  - 发现更高版本 → 改用，作废旧版本剩余额度；
  - 执行租户停用的 server 进程立即 `evictTenant`。
- **`reserve` 返回空**（docs 7、L1）：
  - 立即刷新 `state`，以最新的当前版本重试一次；
  - 当前版本已退役（他处已创建新版本）只刷新、不创建；
  - 刷新后仍没有可用版本：可创建的进程创建（见下），否则拒绝。
- **创建**（server：`columns`；data-plane：`handles`）：
  1. `DekWrapper.generate`；明文须恰为 32 字节，`kekVersion` 须等于 `wrapped` 前缀 `vault:v<N>:` 中的 `N`，否则视为错误（L10）；
  2. 派生 KCV；
  3. `DekStore.insert` → `select dek_insert(purpose, 版本, alg, wrapped, kekVersion, kcv)`：版本号 = **本次观察到的**当前最大版本 + 1（L1）；函数内 `insert … on conflict do nothing`，插入成功时**由函数自身**在同一事务写审计 `crypto.dek-created`（`actor = 'system'`，`{ purpose, version, alg, kekVersion, kcv }`）。服务角色对 `tenant_data_keys` 没有直接 INSERT，也不能自行写入 `crypto.*` 审计事件（0019 的审计守护），因此 `dek-unaudited` 能区分"经函数创建"与"绕过函数插入"（N1）；
  4. 读回；不是自己写入的即丢弃自己的明文（`KeyObject` 不再引用）。
- **维护任务**（server 的 `ColumnDekMaintainer`、data-plane 的 `HandleDekMaintainer`）：
  - **运行时机**：启动时（报告健康之前）与每 10 分钟；对每个租户运行，含已停用租户（回填需要它们的当前版本）。
  - **提前创建**：没有版本、`reserved ≥ 858,993,459`（0.8 × 2^30）、或已启用满 80 天 → 创建下一版本。
  - **KEK 最低版本**：当前版本的 `kekVersion` 低于 KEK 最低版本 → 创建下一版本（M4）。
  - **核验**：对 `verified_kek_version` 小于 `kek_version` 的行解包、核对 KCV，一致即 `markVerified`；不一致告警 `crypto.integrity-failed`（M10）。
  - **告警**：同租户同系列 24 小时内新建超过 3 个版本 → `crypto.dek-churn`（L1）；单个租户失败 → `crypto.dek-create-failed`，不影响其他租户与启动。
  - **窗口外的回填身份**（只在 server，M3）：检查可登录的 `guling_backfill` 是否存在于已声明的窗口之外（`crypto_backfill_window`），是即告警 `crypto.backfill-identity-outside-window`。
- **租户创建**（docs 建议）：
  - server 在规格 019 的 KEK 创建步骤之后，创建 `guling-handles-<id>` 与列 DEK 版本 1，并经 data-plane 内部接口 `POST /internal/tenants/{tenantId}/handle-keys` 请 data-plane 创建句柄 DEK 版本 1。
  - 两个 DEK 创建失败只告警（租户照常创建），由维护任务补建；KEK 创建失败按规格 019 拒绝创建租户。
- **无可用版本**：
  - server 写列：同步创建一次后重试，失败 503；
  - data-plane 写 `tool_writes`：拒绝（`crypto-unavailable`，告警 `crypto.dek-unavailable`）；
  - data-plane 写句柄映射：同步创建句柄 DEK 一次后重试。
- **KEK 名称**：`DekWrapper` 的实现以系列前缀加 `tenantId` 构造；`tenantId` 先以 uuid 规范格式校验，只来自已认证的上下文。
- **明文 DEK**：Transit 返回的 base64 解码后立即 `createSecretKey`，原 `Buffer` 以 `fill(0)` 清零。JavaScript 不保证没有其他副本，如实记录为剩余风险。

### Transit 实现（`packages/secrets/src/transit-data-keys.ts`）

- **`generate`**：`POST transit/datakey/plaintext/<KEK>`，`bits = 256`；校验见 L10。
- **`unwrap`**：`POST transit/decrypt/<KEK>`；明文须为 32 字节。
- **`minDecryptionVersion`**：`GET transit/keys/<KEK>`（只读元数据，aes 密钥不返回密钥材料）。
- **`hmac`**：`POST transit/hmac/guling-tenant-<id>/sha2-256`；返回 `vault:v<N>:<base64>`，拆为 `kekVersion` 与 `mac`。
- **错误归类**：
  - 403 / 400 → `crypto-unavailable`（不重试）；
  - 超时、5xx、网络错误 → `crypto-unavailable`（该次失败；健康探测由规格 019 负责）。
- **文件后端**（宿主机开发与单元测试，规格 019 AC13 的同一条件）：每租户每系列一个本地 AES-256 KEK 文件，格式与 Transit 相同；生产拒绝。

### OpenBao 策略增量（`deploy/compose/openbao/policies/*.hcl`）

- **guling-server**：
  - `transit/datakey/plaintext/guling-tenant-*`、`transit/decrypt/guling-tenant-*`、`transit/hmac/guling-tenant-*`：`["update"]`；
  - 保留规格 019 的 `transit/keys/+`，能力改为 `["update", "read"]`（带规格 019 的 `allowed_parameters` / `denied_parameters`），用于创建 `guling-tenant-<id>` 与 `guling-handles-<id>` 并读取租户 KEK 的元数据（T001 修订，见下）；
  - **不得**为 server 加任何 `transit/keys/guling-*-*` 前缀通配：T001 实测（O7a）同一策略中更具体的通配优先、能力不合并，`transit/keys/guling-tenant-*` 会遮住 `transit/keys/+` 的创建；而带 `update` 的前缀通配又会匹配 `…/rotate`、`…/config`、`…/trim`，压过公共拒绝片段中的 `transit/keys/+/rotate` 等拒绝（O7b：轮换被放行）。`+` 只匹配一个路径段，到不了这些子路径（规格 019 已实测）；
  - **没有**任何 `guling-handles-*` 的 `decrypt` / `datakey` / `hmac`。
- **guling-data-plane**：
  - `transit/decrypt/guling-tenant-*`：`["update"]`；
  - `transit/datakey/plaintext/guling-handles-*`、`transit/decrypt/guling-handles-*`：`["update"]`；
  - `transit/keys/guling-tenant-*`、`transit/keys/guling-handles-*`：`["read"]`。
- **guling-ops**：`transit/rewrap/guling-tenant-*`、`transit/rewrap/guling-handles-*`：`["update"]`。
- **guling-backfill**（只在窗口内存在）：
  - `transit/decrypt/guling-tenant-*`：`["update"]`；
  - `transit/keys/guling-tenant-*`：`["read"]`；
  - `database/static-creds/guling-backfill`：`["read"]`；
  - 公共拒绝片段同四个服务策略；
  - 没有句柄主密钥，没有 `guling-handles-*`（M2）。
- **规格 019 引导第 13 步**为每个已有租户另建 `guling-handles-<id>`（aes256-gcm96，`exportable=false`，`deletion_allowed=false`）。
- **不授予任何服务**：`transit/encrypt/*`、`transit/rewrap/*`、`transit/datakey/wrapped/*`。

### 行键与写入路径

- **主键**：迁移 0019 `alter table sessions / space_grants / break_glass alter column id drop default`。`PgSpaceGrantStore.insert`、`PgBreakGlassStore.insert` 改为接收应用生成的 `id`。
- **会话事件**（`EventLog` 与 `PgEventStore`）：
  1. `EventLog` 按会话缓存上一个序号，首次追加时取 `coalesce(max(seq), 0)`；
  2. `seq = 上一个 + 1`；`prepare(租户, 1)` 后 `seal(…, "<会话>:<seq>", 会话, payload)`；
  3. `insert into session_events (tenant_id, session_id, seq, type, payload_enc) values (…)`（单语句自动提交）；
  4. 主键冲突（`23505`）或 0017 触发器拒绝（`P0001`）→ 重读最大值，从第 2 步重来（新 nonce），至多 3 次；
  5. 订阅者收到内存中的明文事件对象，不需要再解密。
- **会话的入口检查与中断**（M6）：
  - `SessionService.create` 与接受消息（`send`）之前调用 `keyring.prepare(租户, 64)`，失败即 503 `crypto-unavailable`，不启动会话、不把消息交给内核。
  - 一轮中事件追加最终失败（加密或写入）时：
    1. 取消该轮（内核 `cancel`）；
    2. 会话置为 `interrupted`，原因 `crypto-unavailable`；
    3. 向客户端推送错误事件，记 `session.event-lost`（`level: alert`，会话、序号、事件类型）。

    该事件不进入古灵的事件日志，但不会被静默丢弃；会话按 2.12 的恢复路径可继续。
- **其他列**：仓储在 SQL 之外加解密。
  - 写入前在事务外 `prepare(租户, n)`，`n` 为本次事务的加密次数（各仓储方法固定）；
  - 事务内 `seal`；
  - 读取后 `open`。
- **`tool_writes` 的会话**（L5）：
  - data-plane 写 `args` / `result` 前，以 `select session_id from approvals where tenant_id = $1 and id = $2` 取得已存储的会话，与工具上下文的会话不同即拒绝（`crypto-integrity`，告警）；
  - server 读取时以同一列为子密钥来源（现有查询已连接 `approvals`）。
- **可变列只写一次**（M7）：

  | 列 | 写入路径 | 新的 `WHERE` / 写法 |
  |---|---|---|
  | `sessions.title` | `PgSessionStore.setTitle` | `where id = $1 and title is null and title_enc is null` |
  | `approvals.answer` | 待办处理 | 原条件 + `and answer is null and answer_enc is null` |
  | `tool_writes.result` | `PgToolWriteStore.transition` | `result_enc = case when result is null and result_enc is null and $4 is not null then $4 else result_enc end`（替代 `coalesce($4, result)`） |
  | `break_glass.review_note` | `PgBreakGlassStore.review` | 原条件 + `and review_note is null and review_note_enc is null` |

  - 存量行的可变列若已有明文，应用不写入（保留明文等待回填），因此"明文与密文至多一个非空"永远成立。
  - 每条路径有测试；另测每个服务角色写入非空明文值被拒（权限）。

### 回填窗口内的读取（`legacy` 模式）

- **模式检测**：`Database` 启动时查询 `information_schema.columns`。`session_events.payload` 存在即为 `legacy` 模式（日志 `crypto.legacy-plaintext`，警告），否则为 `sealed` 模式。
- **`legacy` 模式的读取**：
  - 查询同时选出明文列与密文列；
  - 密文列非空则解密，**解密失败即错误，绝不改读明文列**（L14）；
  - 密文列为空时取明文列。
- **写入**：两种模式相同，只写密文列。
- **句柄映射**：data-plane 主进程遇到 `sealed_enc` 为空的行拒绝解析（`handle-unavailable`），见"句柄映射"。
- **0020 与运行中的进程**：0020 必须在 server、data-plane 停止后执行；之后以 `sealed` 模式启动。

### 失败即拒绝

| 情况 | server | data-plane | 告警 |
|---|---|---|---|
| Transit 拒绝 / 不可达，缓存未命中 | 读取 503 `crypto-unavailable`；写入不执行（503）；新建会话与发消息 503；本轮事件失败即中断本轮 | 工具调用拒绝（`crypto-unavailable`） | `crypto.unavailable`（限流） |
| 无可用 DEK 版本 | 同步创建一次，失败 503 | `tool_writes` 拒绝；句柄同步创建一次 | `crypto.dek-unavailable` |
| 认证失败、KCV 不符、`alg` 不符或不受支持、长度不足、`tool_writes` 会话不符、句柄 HMAC 不符 | 500 `crypto-integrity` | 工具调用拒绝 | `crypto.integrity-failed`（`level: alert`，租户、表、列、行键、原因码） |
| 租户非 `active` | 拒绝（既有的租户状态检查先于此） | 拒绝 | — |
| 审计写入失败 | 该次操作回滚 | 同左 | 既有 `audit.write-failed` |
| OpenBao 封存 / 令牌吊销 / 不可达超过上限 | 进程退出（规格 019 AC10），缓存清空 | 同左 | 规格 019 |

列表接口中任一行解密失败即整个请求失败，不返回部分结果、不以占位符替代。

### 回填

- **组件**：
  - `packages/core/src/envelope/backfill.ts`：`BackfillService`，端口为 `BackfillSource`、`TenantKeyring`；
  - `packages/db/src/backfill.ts`：`PgBackfillSource`；
  - **业务列**：入口 `apps/server/src/backfill-main.ts`，以 `guling_backfill` 与 AppRole `guling-backfill` 运行于 compose 服务 `backfill`；
    - profile `backfill`，镜像 `guling-server:dev`，app 网络固定地址 172.30.10.16（T001 核对未占用）；
    - `read_only`、`tmpfs: /tmp`、`cap_drop: [ALL]`、`no-new-privileges`；
    - 只挂载 `backfill_approle_role_id`、`backfill_approle_secret_id`（0400）、`openbao_ca`。
  - **句柄映射**：data-plane 容器内的一次性子命令（M2），见"句柄映射"。
- **身份的生命周期**（`pnpm crypto:backfill`，`tools/stack/src/crypto-cli.ts`，M3）：
  - **`prepare --until <时间>`**（本地以根令牌自动执行；生产在仪式中以根令牌与离线所有者凭据执行，运维文档给出命令清单）：
    1. 所有者连接：`ops_backfill_window('open', 截止时间 ≤ 24 小时后, 工单号)`（每个租户写审计）；`alter role guling_backfill login`；
    2. `pg_hba` 增加 `host guling guling_backfill 172.30.10.16/32 scram-sha-256` 并 `pg_reload_conf()`；
    3. OpenBao：
       - 写 `guling-backfill` 策略；
       - AppRole：`token_no_default_policy`；`secret_id_bound_cidrs` / `token_bound_cidrs` 为 172.30.10.16/32；`secret_id_ttl = 24h`、`secret_id_num_uses = 3`、`token_ttl = 1h`、`token_max_ttl = 24h`；
       - 数据库引擎 `allowed_roles` 加入 `guling_backfill`，创建静态角色（立即轮换）；
       - 写 `role_id` / `secret_id` 文件（0400）。
    4. 任一步失败：删除已写文件、按访问器销毁 `secret_id`、撤销已做的步骤，退出非零。
  - **`prepare --extend`**：每次把截止时间延长 24 小时并签发新 `secret_id`，累计不超过窗口开启后 7 天（`crypto_backfill_window` 的上限）。到达上限即不能再延长：身份随 `secret_id` 与令牌到期失效，须 `finish`（或在仍有剩余行时 `abort`：执行 `finish` 的撤销步骤但不要求计数为 0）后以新的 `prepare` 开启新窗口。
  - **窗口的审计**：开启、延长、关闭由所有者函数 `ops_backfill_window(p_action, p_until, p_ticket)` 执行，它更新窗口表，并为每个租户写审计 `crypto.backfill-window`（动作、截止时间、工单号）。
  - **`run`**：`docker compose --profile backfill run --rm backfill`；失败时同样删除引导文件并销毁 `secret_id`。
  - **`status [--pending]`**：所有者连接经 `ops_crypto_plaintext_counts()` 打印剩余明文行数；`--pending` 经 `ops_crypto_pending_counts()` 按租户列出未结束的待办（`pending`）与写操作（`awaiting` / `approved` / `executing`）的**计数**，不含内容。这是生产运维在 `prepare` 之前使用的"待处理项查询"。
  - **`finish`**：剩余为 0 时执行，否则拒绝：
    1. 数据库引擎 `allowed_roles` 移除 `guling_backfill`，删除静态角色；
    2. 删除 AppRole 与策略；
    3. 删除引导文件；
    4. `alter role guling_backfill nologin`；
    5. 删除 `pg_hba` 中该行并重载；
    6. `ops_backfill_window('close', …)`（每个租户写审计）。
  - **窗口外检查**：冒烟 `backfillIdentityCheck`（本地根令牌）断言窗口外不存在 AppRole `guling-backfill`、可登录的 `guling_backfill` 与 `pg_hba` 中的该行；server 维护任务对后两者告警。
- **流程**（每个租户，含已停用租户；回填进程的密钥环以 `checkTenantStatus: false` 构造，只核对 KCV）：
  1. 对每个表按主键键集分页，每批 ≤ 500 行明文非空的行。
  2. 本批先 `prepare(租户, 行数)`（L13：须得到当前、未退役版本的额度，否则报告 `backfill.dek-unavailable` 并跳过该租户）。
  3. 对每行：
     - **期望值哈希**：由数据库返回 `sha256(convert_to(<列>::text, 'UTF8'))`，避免编码差异；
     - **加密**：jsonb 列以数据库返回的 `<列>::text` 的 UTF-8 字节为明文；
     - **写前自检**：立即解密并与原文逐字节比对，不符即中止整个回填（`backfill.self-check-failed`）。
  4. 一个事务内对本批每行调用 `backfill_<表>_<列>`，同事务调用 `backfill_audit(…)` 写 `data.reencrypted`（`actor = 'system'`，`{ table, column, rows, firstKey, lastKey, outcomes }`）。审计失败即本批回滚。
  5. 结果为 `changed` 的行本轮末重读后再试一次；`not-terminal` 与 `covered` 留待之后的运行；`already` 计数。
- **已被 v1 叶子覆盖的会话事件**（docs 4）：
  - 函数自身拒绝 `seq ≤ max(to_seq)` 的行（返回 `covered`），除非本事务设置了 `guling.backfill_allow_covered = 'on'`。
  - 工具只在 `NODE_ENV ∈ {development, test}`、`GULING_ALLOW_COVERED_BACKFILL=1`、`--allow-covered --ticket <工单号>` 三者同时成立时设置该标记；`NODE_ENV` 未设置视为生产（测试）。处理后输出会话清单。
  - 本地 `pnpm stack:up` 随后以所有者执行 `pnpm audit:ack --tenant … --session <会话> --code crypto-backfill --ticket <工单号>`。
- **窗口内只运行 server 与 data-plane**：archiver 在 0020 之前不启动（docs 4），因此没有"回填改写行的同时 archiver 出段"的竞态；函数对已覆盖行的拒绝是第二道防线。
- **未结束的待办与写操作**（M1 (b)，docs 1）：
  - `approvals` 状态为 `pending`、`tool_writes` 状态为 `awaiting` / `approved` / `executing` 时，函数返回 `not-terminal`，不写。
  - `tool_writes.status = 'unknown'` 视为终态参与回填（N3）：其结果列保持为空；迟到的执行结果只记 `tool.write-late` 日志（现有行为），回填后也不会写入。
  - **回填进程的行为**：其余行照常回填；结束时若仍有 `not-terminal` 行，以退出码 **3（`pending`）** 退出，输出每个租户、每张表的计数（不含内容）。其他退出码：0 = 全部完成，1 = 错误或自检失败，2 = 参数或环境不允许（含已覆盖行的确认条件不满足）。
  - **系统状态**：保持 `legacy` 模式，server 与 data-plane 继续运行，archiver 保持停止。
  - **运维排空**：
    - 待办由本人处理，或按既有超时到期（问题类按其超时，会话最长 7 天）；
    - 未结束的写操作到达终态，或由既有清扫（`ops_stale_tool_writes`）对账为 `unknown`；
    - 然后重新 `run`，直到退出码为 0。
  - **拒绝**：`finish` 与迁移 0020 在任何明文行（含 `not-terminal`）剩余时拒绝。
  - **生产手册**：`prepare` 之前先以 `crypto:backfill status --pending` 查询并排空，通知租户管理员处理待办，以缩短窗口。
  - **本地 `stack:up`**：退出码 3 时打印提示；T015 在测试中处理那条未结束的待办后，重新运行回填至 0。
- **中断续跑**：进度即"明文非空的行"，重新运行从头扫描剩余行；已完成的行不会被再次写入（`already`）。
- **并发**：`session_events` 体量大时可多租户并行（同一租户串行），由 `--concurrency`（默认 1，最大 4）控制。

### 删除明文列与生产闸门

- **迁移工具**：`pnpm db:migrate --to <版本>` 只执行到该版本（含）；不带参数执行全部。
- **顺序**：
  - **干净数据卷**：一次执行 0001–0020（0020 的检查对空表成立）。
  - **存量数据卷**（本地由 `pnpm stack:up` 自动执行，生产按运维手册）：
    1. `migrate --to 0019`；
    2. 以所有者查询 `ops_crypto_plaintext_counts()`：全为 0 则直接 `migrate`，结束；
    3. 只启动 server 与 data-plane（不启动 archiver）；server 与 data-plane 的维护任务为每个租户建好两个系列的 DEK；
    4. 句柄映射子命令（`docker compose exec data-plane node apps/data-plane/src/backfill-handles.ts`）；
    5. `crypto:backfill prepare` → `run`（本地遇已覆盖行时以确认标志与工单号运行，随后确认）→ `finish`；
    6. 停止 server 与 data-plane；
    7. `migrate`（0020）；
    8. 启动全部服务；
    9. 明文残留处置。
- **停机窗口**（docs 9）：
  - **0019**：
    - 加列（可空、无默认值）、去掉 `not null`、修改授权都只改元数据；
    - 全部新的 CHECK 以 `NOT VALID` 添加，不扫描（对新写入与更新立即生效）；
    - 只短暂持有排他锁。
  - **0020**（服务停止）：
    - `ops_crypto_plaintext_counts()` 每表一次全表扫描；
    - 删除列只改元数据；
    - 对 8 个必填密文列各执行"加 `NOT VALID` 的 `check (<列>_enc is not null)` → `VALIDATE`（扫描）→ `SET NOT NULL`（因已验证的 CHECK 而不再扫描）→ 删除该 CHECK"；
    - `VALIDATE` 0019 的长度约束（每个一次扫描）；
    - `analyze`（抽样）。
    - 迁移在一个事务中，验证期间持有排他锁，停机时间与表大小成正比。T001 在合成大表（例如 1,000 万行会话事件）上测量，运维文档给出估算。
- **archiver 的严格闸门**（M8，`apps/server/src/archiver-main.ts`）：
  - `legacy` 模式下默认拒绝启动（`archive.backfill-pending`，`level: fatal`，非零退出）；
  - `GULING_ALLOW_PLAINTEXT_ARCHIVE=1`（以及回填的 `--allow-covered`）只在 `NODE_ENV` **明确**为 `development` 或 `test` 时生效，并告警；
  - `NODE_ENV` 未设置或为其他任何值都视为生产（测试）；
  - compose 中的 archiver 设置 `NODE_ENV=development`（本地）。
  - 规格 018 已先行加入同名临时闸门；本规格把它改为"0020 之前一律严格"的同一规则，并沿用变量名。

### 0020 丢失的约束与领域等价（docs 10）

| 丢失的数据库约束（迁移） | 领域层等价校验（位置） | 测试 |
|---|---|---|
| `sessions.title`：`length(title) <= 200`（0003） | `titleFrom` 截为 40 字（`packages/core/src/sessions.ts`），另加 800 字节上限 | `encrypted-column-rules.test.ts` |
| `approvals.title`：`length <= 200`、`not null`（0005） | `titleOf` / 写操作标题截为 40 字（`approvals.ts`）；应用始终写 `title_enc`；0020 `title_enc not null` | 同上 |
| `approvals.question`：`length between 1 and 2000`、`not null` | `ask`：1–2000 字；`requestWrite` 生成的问题新增同一检查（超出即截断参数展示并标注） | 同上 |
| `approvals.options`：`jsonb_typeof = 'array' and jsonb_array_length <= 8`、`not null default '[]'` | `ask`：至多 8 项、每项 1–100 字；应用始终写 `options_enc`（空数组也加密） | 同上 |
| `approvals.answer`：`length <= 2000` | 处理：1–2000 字 | 同上 |
| `approvals`：已回答须有答复与处理人 | 0020 以 `answer_enc` 重建同一约束 | `migrate-0020.isolation.test.ts` |
| `tool_writes.args`：`jsonb_typeof = 'object' and length(args::text) <= 16384`、`not null` | `ToolBusService` 写操作申请：参数须为对象，序列化后 ≤ 16,384 字（缺则新增） | `encrypted-column-rules.test.ts` |
| `tool_writes.result`：`length <= 2000` | `MAX_RESULT = 2000`（`tool-bus.ts`） | 同上 |
| `space_grants.reason`：`char_length between 10 and 500`、`not null` | 访问申请服务：10–500 字 | 同上 |
| `break_glass.reason`：`char_length between 10 and 500`、`not null` | 紧急访问服务：10–500 字 | 同上 |
| `break_glass.review_note`：`char_length <= 500` | 审查：≤ 500 字 | 同上 |
| `entity_handles.sealed`：`octet_length between 30 and 1100`、`not null` | `HandleService`：原值 1–1,071 字节（缺则新增）；`sealed_enc` 的字节约束与 `not null` | 同上 |
| `session_events.payload`：`not null` | `payload_enc not null`；1 MiB 上限 | `event-log.test.ts` |
| 0019 的成对约束 | 随明文列删除，不再需要 | — |

### 明文残留处置（运维文档；本地演练 `pnpm crypto:residue-drill`）

1. 回填完成、0020 执行后，对 `sessions`、`session_events`、`approvals`、`tool_writes`、`space_grants`、`break_glass`、`entity_handles` 执行 `VACUUM FULL`（生产大表可用 `pg_repack`；两者都重写 TOAST）。
2. `CHECKPOINT`；`select pg_switch_wal()`。
3. **其他位置**（L3）：
   - 流复制备库：同样重写，或从 0020 之后的基础备份重建；
   - PITR 基础备份与归档 WAL：按保留期到期销毁；
   - 文件系统释放的块：依赖数据盘加密，否则覆写空闲空间；
   - 语句与慢查询日志：检查 `log_statement`、`log_min_duration_statement`、`auto_explain` 的历史输出是否含参数，按保留期销毁。
4. 记录最后一份含明文的备份与 WAL 的到期日。此前 R12 记为"新数据与在线数据已消除"，到期后记为"已消除（数据库范围）"。

演练（L3）：

1. 对各明文列 `alter table … alter column … set storage external`（不压缩）；
2. 经接口写入不可压缩的随机哨兵（每个 ≥ 4 KiB，base64 随机字节）；
3. **阳性对照**：`CHECKPOINT` 后在 postgres 容器内对 `$PGDATA/base` 逐字节搜索，哨兵出现次数 ≥ 1（证明搜索有效），否则演练无效；
4. 回填 → 0020 → 第 1–2 步；
5. `$PGDATA/base` 中哨兵出现 0 次为通过；`pg_wal` 中的出现次数单独报告（预期非零，记入运维记录）；`pg_stats` 不含哨兵。

### 句柄映射

- **新映射**（data-plane 主进程）：
  - `HandleService` 计算句柄（HMAC 不变）后，`prepare(租户, 1)`（`handles` 系列），以 `seal(…, "<handle>:<namespace>", null, 原值字节)` 写 `sealed_enc`；
  - `on conflict (tenant_id, handle) do nothing` 后读回（现有并发处理不变）。
- **解析**（M1 (a)）：
  - 解密 `sealed_enc` 后重算 `HandleKeyring.handle(租户, 命名空间, 原值)`，与行中的 `handle` 不等即拒绝（`crypto-integrity`，告警 `handle.integrity-failed`）；
  - `sealed_enc` 为空（尚未回填的存量行）即拒绝（`handle-unavailable`）。
- **主进程不再有旧方案**（docs 5）：`HandleKeyring` 删除 AES 加密密钥的派生与 `seal` / `open`，只保留 HMAC 句柄与指纹。
- **回填子命令**（M2，`apps/data-plane/src/backfill-handles.ts`）：
  - 以 `docker compose exec data-plane` 在 data-plane 容器内运行，因此 AppRole 地址绑定成立；使用 data-plane 的 AppRole、`guling_dataplane` 与 `handles` 系列密钥环；
  - 组合根装配 `LegacyHandleOpener`（`packages/crypto/src/legacy-handles.ts`，旧方案解密，只被此入口引用；dependency-cruiser 规则禁止其他模块引用）。
  - 每行：
    1. 旧方案解密；
    2. 重算句柄并与行比对（M1 (a)）；
    3. 以句柄 DEK 加密；
    4. 自检解密；
    5. 经 `backfill_entity_handles_sealed(handle, sha256(sealed), enc)` 写入；

    每批经 `backfill_audit` 写 `data.reencrypted`。
  - `guling_dataplane` 对 `backfill_entity_handles_sealed` 与 `backfill_audit` 的执行权从 0019 持续到 0020（0020 删除函数），不随回填身份的窗口开关（N4）。在此期间，被攻破的 data-plane 可以借它把句柄映射改写为任意的合法密文；这被每次解析时的 HMAC 重算所限制——原值与句柄不符即拒绝，因此只能写入与句柄一致的原值（即正确值）。
- **删除条件**：`LegacyHandleOpener` 与回填子命令由 4.3c 的第一项任务删除。此后不再支持从 4.3b 之前的数据卷直接升级，须先经 4.3b 版本，并在发布说明中写明。
- **0020 之后**：删除 `sealed`；`scheme = 1` 的含义改为"HKDF-SHA256 + HMAC-SHA256 句柄"（注释修订）。data-plane 仍持有主密钥，只用于 HMAC，R19 (a) 不变。

### 会话事件摘要 v2 与检查点 v2（`packages/core/src/archive/`、archiver、`tools/forensics`）

- **行哈希** `sessionEventHash(tenantId, sessionId, row)`（与规格 018 的签名对齐）：
  - 行有 `payloadEnc` → v2：`["guling-sessev-v2", tenantId, sessionId, seq, atMicros, type, payloadB64]`；
  - 否则 → v1（不变）；
  - 约束保证二者至多一个非空，0020 之后只有 v2。
  - `payloadB64` 在 Node 中以 `Buffer.toString('base64')` 计算；若在 SQL 中计算，须为 `translate(encode(payload_enc, 'base64'), E'\n', '')`。
- **读取**：`PgSessionEventSource` 选出 `payload_enc`（`bytea`）；`legacy` 模式（只在确认标志下的非生产）另选 `payload::text`。`--deep` 与清理前重算使用同一函数。
- **检查点 v2**：`kind`、签名与其余字段不变；`v = 2`，增加 `keys` 与 `resolved`，`acks[]` 增加 `dek` 类。规范文本示例（合成数据，键按 `canonicalJson` 排序）：

  ```json
  {"acks":[],"audit":{"alg":"sha256","head":"<64 hex>","seq":57},"breaks":[],"createdAt":"2026-12-02T00:10:02.481Z","cutoff":"2026-12-02T00:00:00.000Z","history":{"acks":0,"breaks":0,"lastAckCheckpoint":null},"keys":[{"alg":1,"kcv":"<64 hex>","purpose":"columns","version":2},{"alg":1,"kcv":"<64 hex>","purpose":"handles","version":1}],"kind":"guling-audit-checkpoint","prevHash":"<64 hex>","resolved":[],"seq":9,"sessionEvents":{"alg":"sha256","anomalies":[],"leaves":2,"root":"<64 hex>","rows":31},"sig":{"alg":"Ed25519","kid":"<16 hex>"},"status":"ok","tenantId":"00000000-0000-4000-8000-000000000001","v":2}
  ```

- **`keys` 的生成**（archiver 每轮、每租户，在读取链头的同一只读事务中）：
  1. 读取 `tenant_data_keys (purpose, version, alg, kcv, kek_version)`（`guling_archiver` 的列级 select）；
  2. **基线** = 本租户全部 `v = 2` 检查点中 `keys` 的记录，再以 `dek` 类确认中的值覆盖（每轮从检查点表与确认表读取；版本每约 80 天一个，开销可忽略）；
  3. `keys` = 每个系列中版本号大于基线最大版本的行（首个 v2 检查点即全部行），按 `purpose`、`version` 升序。
- **DEK 核对**（同一步，结果进入本期 `breaks`）：

  | 原因 | 条件 |
  |---|---|
  | `dek-mismatch` | 基线中的 `(alg, kcv)` 与当前行不同 |
  | `dek-missing` | 基线中的版本在表中不存在 |
  | `dek-gap` | 某系列的版本号不从 1 连续 |
  | `dek-unaudited`（M4） | 本期新记录的行没有一致的 `crypto.dek-created` 审计（`purpose`、`version`、`alg`、`kcv` 相同，`kek_version` 等于审计中的 `kekVersion` 或其后最近一次 `crypto.dek-rewrapped` 的目标版本） |

  任一出现即 `status: broken`，告警 `crypto.dek-mismatch`。
- **为什么记录 KCV**：
  - **主要**：发现数据库所有者替换包装行（含 KCV），或从被改动的备份恢复 `tenant_data_keys`——此后的读写会落在另一把密钥上，签名并归档的 KCV 使替换在下一轮被发现；
  - **其次**：被攻破的 server 以 `datakey` 生成自己知道明文的 DEK 并插入为新版本——由 `dek-unaudited`（与审计链比对）与运维手册的处置覆盖。
- **DEK 断点**（docs 2）：
  - **断点项**：`{ auditSeq, dekPurpose, dekVersion, detectedAt, reason }`，`auditSeq` 为首次发现时本检查点的 `audit.seq`。
  - **去重**：按 `(dekPurpose, dekVersion, reason)`。未解决的断点在之后每个检查点中原样（相同的 `detectedAt` 与 `auditSeq`）重复出现，不重复计数。
  - **解决方式**：
    1. **恢复**（只适用于 `dek-mismatch`、`dek-missing`）：当前行重新与基线一致。下一检查点从 `breaks` 中移除该项，并在 `resolved` 中记 `{ dekPurpose, dekVersion, detectedAt, how: "restored", reason }`。
    2. **重新确立基线**：所有者执行 `pnpm audit:ack --tenant <代码> --dek <purpose>:<版本> --code <原因码> --ticket <工单号>`，写一条 `kind = 'dek'` 的确认，正文记录该版本当前的 `alg` 与 KCV，或"不存在"。下一检查点：
       - `acks` 带上 `{ ackId, alg | null, dekPurpose, dekVersion, hash, kcv | null, kind: "dek" }`；
       - 该版本的全部断点移入 `resolved`（`how: "ack"`，带 `ackId`）；
       - 基线改为确认中的值。
  - **`history` 规则**（archiver 与校验工具共同复核）：
    - `history.breaks` += 本期首次出现的断点项数（链断点与 DEK 断点）；
    - `history.acks` += 本期 `acks` 项数（规格 018 规则）；
    - 上一期存在、本期消失的断点项必须恰好出现在本期 `resolved` 中，否则不一致（退出码 1）；
    - `how: "ack"` 必须有本期同版本的 `dek` 确认；
    - `how: "restored"` 只能用于 `dek-mismatch` / `dek-missing`。
  - 区间内任一检查点为 `broken` 时，校验返回 1（规格 018 规则不变，即使已解决）。
  - **数据库**：0019 扩展 `audit_break_acks`（`kind` 增加 `dek`；新列 `dek_purpose`、`dek_version`、`dek_alg`、`dek_kcv`；`dek` 类的字段必填约束）。
- **`v` 单调**（L11）：0019 增加 `audit_checkpoints` 的 `BEFORE INSERT` 触发器，`(body::jsonb ->> 'v')::int` 不得小于本租户上一检查点。
- **校验工具**（`tools/forensics/src/verify.ts`）：
  - **解析**：`parseCheckpointBody` 按 `v` 分支。
    - `v = 1` 不允许 `keys` / `resolved` 与 `dek` 类确认；
    - `v = 2` 要求：
      - `keys` 每项恰有 `alg`（1 或 2）、`kcv`（`^[0-9a-f]{64}$`）、`purpose`（`columns` / `handles`）、`version`（正整数），按 `purpose`、`version` 严格递增；
      - `resolved` 与 `breaks` 的 DEK 项字段严格。
    - 未知字段即格式错误（退出码 2）。
  - **`breaks[].reason`** 的允许集合增加 `dek-mismatch`、`dek-missing`、`dek-gap`、`dek-unaudited`。
  - **包内一致性**：
    - 同一租户的 `v` 不得从 2 回到 1（退出码 1）；
    - 每个系列中，相邻两个有记录的 v2 检查点，后者的最小版本等于前者的最大版本加 1（退出码 1）；
    - `history` 按上述规则复核。
  - **摘要**增加"DEK 版本与 KCV"一节（系列、版本、`alg`、KCV、首次记录的检查点序号、确认与解决记录）。
  - v1 包（4.3b 之前导出）照常校验，结果不变。
- **已知答案向量**：`packages/core/test/archive-kat.ts` 与 `tools/forensics/test/kat.json` 各增加 v2 行哈希一组（合成密文字节）与 v2 检查点正文一份（含 `keys`、一个 DEK 断点与其 `resolved`），测试断言两边相同。
- **不变**：叶子、段、根、截止边界、水位、会话异常、归档对象格式（不含会话事件内容）、取证包格式 `guling-forensic-v1`（`checkpoint` 记录原样携带 v2 正文）。

### 指令哈希改租户 HMAC（`packages/core/src/workspace.ts`）

- **`InstructionService.put`**：
  1. 校验与敏感规则不变；
  2. 在 `inTenant` 之前调用 `columns` 系列 `DekWrapper.hmac(租户, UTF-8(content))`；
  3. 事务内写内容与审计 `instructions.updated`，`after = { hmacSha256: <base64>, kekVersion: <N>, bytes }`。

  Transit 失败即 503 `crypto-unavailable`，内容与审计都不变。
- **为什么**：审计行进入 WORM 归档与取证包，保留期长于指令内容本身；无密钥 SHA-256 允许对较短的指令文本做离线猜测确认。租户 KEK 的 HMAC 密钥不可导出，并随加密擦除作废。
- **已有审计行**（`sha256`）不改写。控制台审计页对两种字段都只显示"内容已变更（字节数）"。
- **剩余风险**（L8）：
  - server（持有 `hmac` 能力）仍可在线计算 HMAC，从而确认猜测，只受 Transit 吞吐限制；
  - KEK 轮换后同一内容的 MAC 改变，跨版本比较需要 Transit `verify`（只有运维可协助）；
  - 加密擦除后历史 MAC 不可再验证；
  - 字节数仍公开。

### KEK 轮换、重新包装、核验与退役（`tools/stack/src/secrets-cli.ts`、`crypto-cli.ts`）

- **`pnpm secrets:rotate tenant-kek --tenant <代码> [--purpose columns|handles]`**：运维令牌 `transit/keys/<KEK>/rotate`（规格 019 的 `guling-ops` 已有）。
- **`pnpm crypto:rewrap --tenant <代码> | --all [--purpose …]`**：
  1. 以所有者连接（生产在运维窗口取出离线凭据）读取 `kek_version` 小于 KEK 最新版本的行；
  2. 运维令牌调用 `transit/rewrap/<KEK>`；
  3. `select ops_dek_rewrap(租户, purpose, 版本, 旧 wrapped, 新 wrapped, 新 KEK 版本)`：
     - 比较并替换；
     - 把旧值写入 `tenant_data_key_wraps`；
     - 同事务审计 `crypto.dek-rewrapped`（`{ purpose, version, fromKek, toKek }`）；
     - 比较失败（并发改动）即跳过并报告。
- **核验**（M10）：
  - 维护任务（server：`columns`；data-plane：`handles`）对 `verified_kek_version < kek_version` 的行解包、核对 KCV，一致即 `dek_mark_verified`；
  - `pnpm crypto:verify-keys --tenant <代码> | --all` 以所有者连接报告每个系列的核验进度，可等待至全部完成（`--wait`）。
- **`pnpm secrets:retire tenant-kek --tenant <代码> --purpose … --below <N>`**：
  - 所有者连接确认没有 `kek_version < N` 或 `verified_kek_version < N` 的行，否则拒绝；
  - 然后设置 `min_decryption_version = N`（`guling-ops` 的参数白名单内）；
  - 运维文档要求退役前先做一次 OpenBao 快照。
  - 退役后，密钥环在 60 秒内读到新的最低版本，不再用低于它的 DEK 加密（M4）。
- **`pnpm crypto:rotate-dek --tenant <代码> [--purpose …]`**：所有者函数 `ops_dek_retire_current` 把当前版本的 `retired_at` 置为现在；写入方随后创建新版本（server / data-plane 的维护任务，或写路径上的同步创建）。
- **server 被攻破后的处置手册**（运维文档，M4）：
  1. 封存或吊销 server 的 AppRole，重建主机；
  2. 对每个租户：`secrets:rotate tenant-kek` → `crypto:rewrap` → `crypto:verify-keys --wait` → OpenBao 快照 → `secrets:retire tenant-kek --below <新版本>` → `crypto:rotate-dek`；
  3. 检查最新检查点中的 `dek-unaudited` 断点；
  4. 如实记录：攻击期间 server 能解包的列 DEK 所加密的历史数据不可补救。句柄系列不受 server 被攻破影响（H1）。
- **进程侧**：缓存键含 `sha256(wrapped)`，重新包装后下一次未命中即重新解包并核对 KCV（KCV 不变）。

### 5.3 加密擦除的注意事项（L12；本步不执行）

- **顺序**：
  1. 先停用租户，等待 ≥ 60 秒（缓存失效）或重启 server 与 data-plane；
  2. 在根令牌仪式中改 `deletion_allowed` 并删除 `guling-tenant-<id>` 与 `guling-handles-<id>` **两个** KEK。
- **残留副本**：含这两个 KEK 的 OpenBao 快照须销毁或到期，擦除才完整。
- **保留的数据**：DEK 行与 `tenant_data_key_wraps` 保留（已不可解包）；检查点与归档照常可校验。
- **擦除不了的部分**：
  - 句柄 HMAC 密钥由平台主密钥派生、不可按租户擦除：已知原值者仍可计算句柄（R19 (a)），映射行应同时删除；
  - DSH 运行时状态目录与日志不在本机制范围内。

### 部署与启动顺序（在规格 019 的顺序上增加）

- **第 9 步**改为 `migrate --to 0019`，随后按"删除明文列与生产闸门"一节判断是否需要回填。
- **第 13 步**：为每个已有租户另建 `guling-handles-<id>`。
- **需要回填时**：第 17 步只启动 server 与 data-plane，随后执行回填顺序中的第 4–8 步。
- **`pg_hba`**：回填行只在窗口内存在（`prepare` 加入、`finish` 删除），不常驻配置（docs 建议）。
- **`pg_auth_members`**：规格 019 的基线增加 `guling_backfill` 对 `guling_bao` 的 `ADMIN OPTION` 一行（0019 至 0020 之间）；0020 之后恢复。
- **冒烟**：
  - `envelopeCheck`（AC17）；
  - `backfillIdentityCheck`；
  - `openbaoPoliciesCheck` 增补两个 KEK 的允许与拒绝。

### 性能预算（NFR-PERF-002）

| 路径 | 增加的工作 | 预算 |
|---|---|---|
| 工具调用（读，默认场景） | 无加密列读写 | 与 4.3a 基线相同（± 噪声） |
| 工具调用（新句柄，`handles` 场景） | 每个新映射一次 `prepare`（本地额度）+ `seal` + 一次 HMAC | P95 增加 ≤ 2 ms，总 P95 < 20 ms |
| 句柄解析 | 一次 `open` + 一次 HMAC 重算（M1 (a)） | 计入 `handles` 场景 |
| 写操作申请 / 执行（慢路径） | 读 `approvals.session_id`、`args` / `result` 一次 `seal`，`get` 一次 `open` | 不计入 PEP 判定；单次 ≤ 1 ms |
| 预留 | 每 4,096 次加密（或一次大租约）一次数据库往返，独立短事务 | 摊销 < 1 µs |
| 缓存未命中 | 一次 Transit `decrypt`（本地栈约数毫秒） | 每租户每系列每进程每小时至多一次；单独报告 |
| 会话事件追加 | 一次派生密钥缓存查询 + 一次 GCM | 1 KiB P95 ≤ 50 µs |
| 会话列表 / 时间线 | 每行一次 `open` | 100 行 ≤ 5 ms |

基准：`pnpm bench:pep` 两个场景在预热后测量（预热包含每租户每系列一次解包）；新脚本 `pnpm bench:crypto`（`node e2e/bench/crypto.bench.ts`，与 `bench:pep` 相同的运行方式）测单次加解密、派生与 100 行解密。

## 接口改动

- **`docs/04-api/openapi/internal.yaml`**：
  - 登记错误码 `crypto-unavailable`（503，"加密服务暂不可用，请稍后重试"）与 `crypto-integrity`（500，"数据完整性校验失败，已告警"）；
  - 会话创建、发消息、会话列表与事件、待办、写操作、访问申请、紧急访问、指令修改的 503 / 500 说明引用这两个码。
- **`docs/04-api/openapi/data-plane-internal.yaml`**：新增 `POST /internal/tenants/{tenantId}/handle-keys`（server 服务令牌；幂等；201 已创建 / 200 已存在 / 503 `crypto-unavailable`）。
- **`docs/04-api/openapi/server-internal.yaml`**：`ask_user` / 写操作申请 / 事件接口增加 503 `crypto-unavailable`。
- **`docs/04-api/mcp/guling-tools.md`**：工具错误原因增加 `crypto-unavailable`、`handle-unavailable`。
- **AsyncAPI `session-events.yaml`**：载荷超过 1 MiB 时的截断形式（`truncated`、`bytes`、`prefix`）；会话因 `crypto-unavailable` 中断的错误事件。
- **审计事件**：
  - `instructions.updated` 的 `after` 改为 `{ hmacSha256, kekVersion, bytes }`；
  - 新增 `crypto.dek-created`、`crypto.dek-rewrapped`、`data.reencrypted`（规格 005 的事件清单同步）。
- 随后 `pnpm gen:contracts`。

## 数据改动

迁移 `0019_envelope_encryption.sql` 与 `0020_drop_plaintext.sql`（在规格 019 的 `0018_service_roles.sql` 之后），随后 `pnpm db:docs`。

### 0019：`tenant_data_keys`

| 列 | 定义 | 数据级别 | 加密 |
|---|---|---|---|
| `tenant_id` | `uuid not null references tenants (id)` | L1 | 否 |
| `purpose` | `text not null check (purpose in ('columns', 'handles'))` | L1 | 否 |
| `version` | `integer not null check (version > 0)` | L1 | 否 |
| `alg` | `smallint not null check (alg in (1, 2))` | L1 | 否 |
| `wrapped` | `text not null check (octet_length(wrapped) between 1 and 1024 and (alg <> 1 or wrapped ~ ('^vault:v' \|\| kek_version \|\| ':')))` | L1 | 是（以对应系列的租户 KEK 包装） |
| `kek_version` | `integer not null check (kek_version > 0)` | L1 | 否 |
| `verified_kek_version` | `integer`（服务以该 KEK 版本解包并核对 KCV 后记录） | L1 | 否 |
| `kcv` | `bytea not null check (octet_length(kcv) = 32)` | L1 | 否 |
| `reserved` | `bigint not null default 0 check (reserved between 0 and 1073741824)` | L1 | 否 |
| `created_at` | `timestamptz not null`，触发器强制 `now()` | L1 | 否 |
| `not_after` | `timestamptz not null`，触发器设为 `created_at + 90 天` | L1 | 否 |
| `retired_at` | `timestamptz`，插入更高版本或 `ops_dek_retire_current` 时设置 | L1 | 否 |

- **键**：主键 `(tenant_id, purpose, version)`。
- **RLS**：
  - `enable` / `force row level security`；`tenant_isolation`；
  - 限制性策略 `dek_app_columns`：`as restrictive for select to guling_app using (purpose = 'columns')`；
  - 限制性策略 `dek_backfill_columns`：`as restrictive for select to guling_backfill using (purpose = 'columns')`。
- **`BEFORE INSERT` 触发器**（`security definer`）：
  - 在 `pg_advisory_xact_lock(hashtextextended('dek:' || tenant_id || ':' || purpose, 0))` 下判断版本号：
    - 小于等于现有最大值：原样返回（交给 `on conflict do nothing`）；
    - 等于最大值加 1：插入；
    - 其余：拒绝。
  - 强制 `created_at := now()`、`not_after := now() + interval '90 days'`、`reserved := 0`、`retired_at := null`、`verified_kek_version := kek_version`（创建者刚以该 KEK 版本得到明文）。
- **`AFTER INSERT` 触发器**（`security definer`）：本租户同系列更低版本中 `retired_at` 为空的行设为 `now()`。
- **守护触发器**：
  - UPDATE 拒绝修改 `tenant_id`、`purpose`、`version`、`alg`、`kcv`、`created_at`、`not_after`；
  - `reserved` 不得减小；`retired_at` 只能由空变为非空；
  - `wrapped` / `kek_version` 只在事务级标记 `guling.dek_rewrap = <租户>:<purpose>:<版本>` 下可改，且 `kek_version` 只增；改动时 `verified_kek_version` 不变（因此小于新的 `kek_version`，等待核验）；
  - `verified_kek_version` 只在标记 `guling.dek_verify` 下可改，且只能设为当前 `kek_version`；
  - 拒绝 DELETE 与 TRUNCATE（加密擦除随 5.3 另行设计）。
- **授权**：

  | 角色 | 权限 |
  |---|---|
  | `guling_app` | select（全部列；限制性策略只见 `columns`）；无 insert，只经 `dek_insert` |
  | `guling_dataplane` | select（全部列）；无 insert，只经 `dek_insert` |
  | `guling_archiver` | select (`tenant_id, purpose, version, alg, kcv, kek_version, created_at`) |
  | `guling_backfill` | select（全部列）；限制性策略只见 `columns` |
  | `guling_gateway` | 无 |

### 0019：`tenant_data_key_wraps`（重新包装的历史，M10）

| 列 | 定义 | 数据级别 | 加密 |
|---|---|---|---|
| `tenant_id` | `uuid not null` | L1 | 否 |
| `purpose` | `text not null` | L1 | 否 |
| `version` | `integer not null` | L1 | 否 |
| `kek_version` | `integer not null`（被替换的包装所用的 KEK 版本） | L1 | 否 |
| `wrapped` | `text not null`（被替换的包装值） | L1 | 是（以旧 KEK 版本包装） |
| `replaced_at` | `timestamptz not null default now()` | L1 | 否 |

- 主键 `(tenant_id, purpose, version, kek_version)`；外键到 `tenant_data_keys`；RLS；只追加。
- 只由 `ops_dek_rewrap` 写入；服务角色无任何权限。
- 用途：在退役旧 KEK 版本之前，如重新包装出错，可以恢复。

### 0019：`crypto_backfill_window`（平台元数据，M3）

| 列 | 定义 | 数据级别 | 加密 |
|---|---|---|---|
| `id` | `smallint primary key check (id = 1)` | L0 | 否 |
| `opened_at` | `timestamptz not null` | L1 | 否 |
| `until` | `timestamptz not null check (until <= opened_at + interval '7 days')` | L1 | 否 |
| `ticket` | `text not null`，`^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$` | L1 | 否 |

- 不含租户数据，与 `handle_key_fingerprints` 同属平台元数据例外，不带 `tenant_id`。
- 只有所有者写入；`guling_app` 只读（窗口外检查）。

### 0019：其他表的改动

- **`audit_break_acks`**：
  - `kind` 约束增加 `dek`；
  - 新列 `dek_purpose text`、`dek_version integer`、`dek_alg smallint`、`dek_kcv bytea`（L1 加密:否）；
  - `kind = 'dek'` 时 `dek_purpose`、`dek_version` 必填，`dek_alg` 与 `dek_kcv` 同时为空（不存在）或同时非空。
- **`audit_checkpoints`**：增加 `BEFORE INSERT` 触发器 `audit_checkpoints_v_monotonic`（L11）。
- **`audit_events`**（N1）：增加 `BEFORE INSERT` 触发器 `audit_events_reserved_types`：`new.type` 以 `crypto.` 开头或等于 `data.reencrypted` 时，`current_user` 必须是迁移所有者（即经 `security definer` 函数写入），否则拒绝。服务角色直接插入这些类型被拒（测试）。

### 0019：函数

模板沿用 0002 / 0017：`security definer`、`set search_path = pg_catalog, public, pg_temp`、对象带 schema、`revoke execute … from public`；租户取自 `app.tenant_id`，缺失即报错。

- **`dek_insert(p_purpose text, p_version integer, p_alg smallint, p_wrapped text, p_kek_version integer, p_kcv bytea) returns boolean`**（`guling_app` 限 `columns`，`guling_dataplane` 限 `handles`，按 `session_user` 判断）：`insert … on conflict do nothing`；插入成功时在同一事务写审计 `crypto.dek-created`，返回 true；冲突返回 false（N1）。
- **`dek_reserve(p_purpose text, p_version integer, p_count integer) returns bigint`**（`guling_app`、`guling_dataplane`、`guling_backfill`）：
  - 按 `session_user` 限制系列：`guling_app` 与 `guling_backfill` 只能 `columns`；
  - `p_count` 在 1–1,048,576；
  - `update … set reserved = reserved + p_count where … and retired_at is null and now() < not_after and reserved + p_count <= 1073741824 returning reserved`；不满足返回 null。
- **`dek_mark_verified(p_purpose text, p_version integer, p_kek_version integer) returns boolean`**（`guling_app` 限 `columns`，`guling_dataplane` 限 `handles`）：只在 `p_kek_version = kek_version` 时设置。
- **`ops_dek_rewrap(p_tenant uuid, p_purpose text, p_version integer, p_old text, p_new text, p_new_kek_version integer) returns boolean`**（只有所有者）：比较并替换，写历史与审计。
- **`ops_dek_retire_current(p_tenant uuid, p_purpose text) returns integer`**（只有所有者）：退役当前版本，写审计 `crypto.dek-retired`。
- **`ops_crypto_plaintext_counts() returns table (table_name text, column_name text, rows bigint)`**（所有者与 `guling_backfill`）：跨租户统计 12 个明文列的非空行数。
- **`ops_crypto_pending_counts() returns table (tenant_id uuid, table_name text, rows bigint)`**（所有者与 `guling_backfill`）：仍有明文的未结束待办与写操作的计数。
- **`ops_backfill_window(p_action text, p_until timestamptz, p_ticket text)`**（只有所有者）：`open` / `extend` / `close`；`extend` 每次至多 24 小时且不超过开启后 7 天；为每个租户写审计 `crypto.backfill-window`。
- **`backfill_audit(p_table text, p_column text, p_rows integer, p_first text, p_last text, p_outcomes jsonb)`**（`guling_backfill`、`guling_dataplane`）：
  - 只写 `data.reencrypted`（`actor = 'system'`）；
  - `p_table` / `p_column` 须在固定的 12 项清单内；`p_outcomes` 的键限于 `done`、`already`、`changed`、`not-terminal`、`covered`、`missing`（L7）。
- **回填函数**，返回 `text`（`done` / `already` / `changed` / `not-terminal` / `covered` / `missing`）：

  | 函数 | 行键参数 | 授予 |
  |---|---|---|
  | `backfill_sessions_title` | `p_id uuid` | `guling_backfill` |
  | `backfill_session_events_payload` | `p_session uuid, p_seq bigint` | `guling_backfill` |
  | `backfill_approvals_title` / `_question` / `_options` / `_answer` | `p_id uuid` | `guling_backfill` |
  | `backfill_tool_writes_args` / `_result` | `p_approval uuid` | `guling_backfill` |
  | `backfill_space_grants_reason` | `p_id uuid` | `guling_backfill` |
  | `backfill_break_glass_reason` / `_review_note` | `p_id uuid` | `guling_backfill` |
  | `backfill_entity_handles_sealed` | `p_handle text` | `guling_dataplane`（只在窗口内；0020 删除） |

  共同参数为 `p_sha256 bytea`、`p_enc bytea`。每个函数：
  1. `select … for update` 锁住本租户的该行，不存在返回 `missing`；
  2. 明文为空或密文非空，返回 `already`；
  3. `approvals` 状态为 `pending`，或 `tool_writes` 状态在 `awaiting` / `approved` / `executing`，返回 `not-terminal`（`tool_writes` 同时检查对应待办）；
  4. `session_events`：`p_seq` 不大于该会话叶子的最大 `to_seq`，且 `current_setting('guling.backfill_allow_covered', true)` 不是 `on`，返回 `covered`；
  5. `sha256(convert_to(<列>::text, 'UTF8'))`（`entity_handles` 为 `sha256(sealed)`）不等于 `p_sha256`，返回 `changed`；
  6. 校验 `p_enc` 的头：`ver = 1`，`dekVersion` 是本租户该系列当前、未退役的版本，`alg` 等于该版本的 `alg`（L13），否则报错；
  7. 写密文、置空明文，返回 `done`。`session_events` 先设置事务级标记 `guling.backfill = <会话>:<序号>`。

### 0019：加密列

- **增加列与注释**：全部注释为 `L3 加密:是`，说明写明"AES-256-GCM 信封加密，HKDF 派生密钥，附加数据绑定租户 / 表 / 列 / 行键，规格 020"；句柄映射另注明"句柄 DEK 系列"。全部长度约束以 `NOT VALID` 添加。

  | 表 | 新列 | 长度约束 |
  |---|---|---|
  | `sessions` | `title_enc bytea` | `between 34 and 850` |
  | `session_events` | `payload_enc bytea` | `between 34 and 16777266` |
  | `approvals` | `title_enc`、`question_enc`、`options_enc`、`answer_enc` | `34..850`、`34..8050`、`34..4914`、`34..8050` |
  | `tool_writes` | `args_enc`、`result_enc` | `34..65586`、`34..8050` |
  | `space_grants` | `reason_enc` | `34..2050` |
  | `break_glass` | `reason_enc`、`review_note_enc` | `34..2050`、`34..2050` |
  | `entity_handles` | `sealed_enc` | `34..1121` |

- **明文列**：
  - 去掉 `not null` 与默认值（`approvals.options` 的 `'[]'`）；
  - 原有的内容约束保留（对空值成立）；
  - 注释改为 `L3 加密:否 回填期间的存量明文（服务角色只读；迁移 0020 删除）`。
- **成对约束**（`NOT VALID`）：`check (<列> is null or <列>_enc is null)`。
- **`approvals` 的"已回答须有答复"约束**（0005 的无名约束，T003 按 `pg_constraint` 查名）：改为 `check (status <> 'answered' or ((answer is not null or answer_enc is not null) and decided_by is not null)) not valid`。
- **主键默认值**：`sessions.id`、`space_grants.id`、`break_glass.id` `drop default`。
- **会话事件守护**：`create or replace function session_events_guard()`。UPDATE 只在以下全部成立时放行：
  - `current_setting('guling.backfill', true) = old.session_id || ':' || old.seq`；
  - 只改 `payload` → 空、`payload_enc` 空 → 非空；
  - 其余列不变。

  DELETE 与 TRUNCATE 规则不变（0017）。

### 0019：授权（在规格 019 矩阵上修订；列级授权先收回表级再按列授予）

| 对象 | `guling_app`（server） | `guling_dataplane` | `guling_backfill` |
|---|---|---|---|
| `sessions` | 收回 update (`title`)；insert 按列（不含 `title`、`title_enc`）；update (`title_enc`)；select (`title_enc`) | 不变（读不到 `title` / `title_enc`） | select (`id, tenant_id, title, title_enc`) |
| `session_events` | 收回 insert (`payload`)；insert (`tenant_id, session_id, seq, type, payload_enc`)；select (`payload_enc`) | — | select (`tenant_id, session_id, seq, payload, payload_enc`) |
| `approvals` | insert 按列（明文四列换为 `_enc`）；收回 update (`answer`)，update (`answer_enc`)；select 四个 `_enc` | 不变（另需 select `session_id`，规格 019 已有） | select (`id, tenant_id, session_id, status, title, question, options, answer` 与四个 `_enc`) |
| `tool_writes` | select (`args_enc, result_enc`) | 收回 insert / update 中的 `args`、`result`；insert (`tenant_id, approval_id, connector, tool, args_enc`)；update (`status, result_enc, updated_at`)；select (`args_enc, result_enc`) | select (`tenant_id, approval_id, status, args, result, args_enc, result_enc`) |
| `space_grants` | insert 按列（`reason` 换为 `reason_enc`）；select (`reason_enc`) | 不变 | select (`id, tenant_id, reason, reason_enc`) |
| `break_glass` | insert 按列（`reason` 换为 `reason_enc`）；收回 update (`review_note`)，update (`review_note_enc`)；select 两个 `_enc` | 不变 | select (`id, tenant_id, session_id, reason, review_note` 与两个 `_enc`) |
| `entity_handles` | — | 收回 insert；insert (`tenant_id, handle, namespace, scheme, sealed_enc`)；select (`sealed_enc`) | — |
| `tenants` | 不变 | 不变 | select (`id, code, status`) |
| `audit_checkpoint_leaves` | 不变 | — | select (`tenant_id, session_id, to_seq`) |
| `audit_events` | 不变 | 不变 | **无**（只经 `backfill_audit`） |
| `crypto_backfill_window` | select | — | — |
| `dek_insert` | execute（`columns`） | execute（`handles`） | — |
| `dek_reserve` | execute | execute | execute |
| `dek_mark_verified` | execute | execute | — |
| `backfill_audit` | — | execute（窗口内） | execute |
| 业务列回填函数、`ops_crypto_plaintext_counts`、`ops_crypto_pending_counts` | — | — | execute |
| `backfill_entity_handles_sealed` | — | execute（窗口内） | — |
| `ops_*` | — | — | — |

- **`guling_archiver`**（L6）：
  - `session_events` 的表级 select 改为列级 (`tenant_id, session_id, seq, type, payload, payload_enc, created_at`)；
  - `tenant_data_keys` 列级 select（见上）；
  - `audit_events`、`audit_break_acks` 已有 select。
- **`guling_gateway`**：不变。
- **明文列的 SELECT** 在回填窗口内保留给原有读取者（`legacy` 模式）。
- **角色 `guling_backfill`**：
  - `NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT`，无口令；`prepare` 改为 `LOGIN`，`finish` 改回 `NOLOGIN`；
  - `grant guling_backfill to guling_bao with admin option, inherit false, set false`；
  - `grant connect`；`search_path = public`；
  - 迁移不读取、不设置口令。

### 0020：`0020_drop_plaintext.sql`

1. `do` 块：`ops_crypto_plaintext_counts()` 中任一行数大于 0 即 `raise exception`，消息列出表、列与行数；迁移整体回滚。
2. 删除 12 个明文列。依赖它们的成对约束与"已回答"约束随列删除；重新添加 `check (status <> 'answered' or (answer_enc is not null and decided_by is not null))`。
3. 8 个必填密文列逐一：加 `check (<列>_enc is not null) not valid` → `validate constraint` → `alter column … set not null` → 删除该 CHECK。8 列为 `session_events.payload_enc`、`approvals.title_enc / question_enc / options_enc`、`tool_writes.args_enc`、`space_grants.reason_enc`、`break_glass.reason_enc`、`entity_handles.sealed_enc`。
4. `validate constraint` 0019 中以 `NOT VALID` 添加的长度约束。
5. `session_events_guard` 恢复为拒绝一切 UPDATE（0017 的定义）。
6. 删除业务列回填函数、`backfill_entity_handles_sealed`、`backfill_audit`、`ops_crypto_plaintext_counts()`、`ops_crypto_pending_counts()` 与 `ops_backfill_window`；`drop owned by guling_backfill; drop role guling_backfill`；删除 `crypto_backfill_window`。
7. 注释：`entity_handles.scheme` 改为"1 = HKDF-SHA256 + HMAC-SHA256（句柄）；原值加密见 sealed_enc（句柄 DEK 系列）"。
8. `analyze` 上述 7 张表。

### RLS 与数据级别

- RLS 不变；`tenant_data_keys` 与 `tenant_data_key_wraps` 与其他业务表相同（`force`、`tenant_isolation`），前者另有对 `guling_app` 与 `guling_backfill` 的限制性读取策略。
- 0004 / 0005 / 0009 / 0011 / 0015 中 R12 列"加密:否"的注释由 0019 / 0020 取代；数据字典由 `pnpm db:docs` 生成。

## 安全与隐私影响

- **租户隔离**：
  - 附加数据绑定租户、表、列、行键与密文头：跨租户、跨表、跨列、跨行粘贴密文即解密失败；
  - KEK 名称只由认证上下文构造：把他租户的包装值写入本租户的 DEK 行，解包即失败；
  - `tenant_data_keys` 受 RLS；每个租户两个独立 KEK，加密擦除按租户。
- **句柄映射与 server**（H1）：
  - 句柄映射使用独立的 KEK 与 DEK 系列，只有 data-plane 能创建与解包；
  - server 在数据库中看不到句柄 DEK 行，在 OpenBao 中不能 `decrypt` / `datakey` 句柄 KEK（策略测试）；
  - 被攻破的 server 不能读出真实标识。R19 的表述相应修正：映射表的机密性由 data-plane 独占的句柄 KEK 保证，server 既不能读写映射表，也不能解开它。
- **密钥与令牌**：
  - DEK 明文只在 server、data-plane（与回填窗口内的回填进程）内存中，以 `KeyObject` 保存；
  - 每种用途经 HKDF 派生，DEK 从不直接使用；
  - 只有 server 能为列 `datakey` / `hmac`，只有 data-plane 能为句柄 `datakey`，只有运维能 `rewrap`；archiver 与网关没有任何租户 KEK 权限。
  - KCV（完整 32 字节）与审计链比对使替换或未经审计的 DEK 版本在签名检查点中留下断点。
  - 额度预留与 90 天上限使随机 nonce 的碰撞概率保持在约 2^-33 以下；按会话派生进一步分散。
- **PEP**：
  - 判定逻辑不变；
  - data-plane 的写操作路径与新句柄登记增加本地加密；句柄解析增加 HMAC 重算；
  - Transit 或 DEK 不可用即拒绝工具调用（NFR-SEC-003）。
- **出域**：无变化。密文与 DEK 不离开域内；解密后的内容走原有路径（出域只经网关的 EgressGuard）。
- **审计**：
  - 新增 `crypto.dek-created`、`crypto.dek-rewrapped`、`crypto.dek-retired`、`data.reencrypted`（不含内容），与对应写入同事务，失败即回滚；
  - 回填身份只能经限定的函数写 `data.reencrypted`；
  - `instructions.updated` 改为租户 HMAC；
  - 审计链格式不变，`audit_events` 不加密（ADR-0016）；
  - 检查点 v2 记录 DEK 版本与 KCV，并与审计链核对。
- **敏感数据**：测试与演练只用合成哨兵；日志与告警只含租户、表、列、行键与原因码，不含明文与密文字节。
- **数据库权限**：
  - 服务角色在 0019 之后不能写入任何明文；可变列只写一次；
  - 回填函数只授予一次性角色（句柄函数只在窗口内授予 data-plane），0020 删除；
  - `ops_*` 只有所有者。
- **一次性身份**（M3）：
  - `NOLOGIN` 为常态；
  - 窗口有截止时间；`secret_id` 24 小时、3 次；令牌最长 24 小时；
  - 引导文件 0400、失败即删除；
  - 窗口外存在即冒烟失败并告警。
- **残余与新增风险**（同步到 arc42 第 11 章）：
  - **R12（数据库范围）**：在线数据与新数据消除；死元组、WAL、备库、旧备份、释放的磁盘块与语句日志中的明文，按"明文残留处置"到期销毁之前仍存在。
  - **R12 扩展（新，归 4.6）**：DSH 运行时状态目录（runtime-host 上的会话状态）仍有对话原文明文，不在本步范围；本步只承诺数据库、数据库备份与数据库数据盘（docs 6）。
  - **新**：被远程代码执行的 server 可借 Transit 解包全部租户的**列** DEK（策略按服务、不按租户），与 R18 同类；句柄系列不受影响。被攻破的 data-plane 可解包全部租户的列 DEK 与句柄 DEK。
  - **新**：泄露的 DEK 无法补救——密文永不重加密，旧版本永远可解密直至加密擦除；处置手册只能限制此后的暴露。
  - **新**：密钥丢失即数据丢失——OpenBao 快照早于租户创建或 KEK 轮换时，恢复后该租户数据不可解密。运维要求新建租户、KEK 轮换、重新包装之后快照。
  - **新**：可变列只写一次，有写权限者只能把它回滚为空（无新鲜度）。
  - **新**：密文长度泄露明文长度；`tenant_data_keys.reserved` 泄露写入量级（L1）。
  - **新（M1 (c)，临时）**：回填窗口内，回填身份与 data-plane 的回填子命令持有 DEK，可以为它处理的明文行写入**任意内容的合法密文**。数据库只核对旧明文的哈希，无法核对密文的内容。缓解：
    - 身份短期且地址绑定；
    - 写前自检；
    - 按批审计；
    - 句柄在每次解析时以 HMAC 重算，可发现被替换的原值。

    自由文本列的替换在窗口内无法自动发现。`tool_writes.status = 'unknown'` 的行视为终态参与回填（N3），其结果列为空，回填不改变"执行结果未知"这一事实。
  - **新（N2）**：`dek_mark_verified` 信任调用它的服务——被攻破的 server 或 data-plane 可以把未核验的行标为已核验，使 `retire` 提前放行；退役后这些 DEK 若实际不可解包，相应数据不可读（可用性风险）。缓解：退役前快照、`tenant_data_key_wraps` 保留旧包装、运维可在快照恢复或降低 `min_decryption_version`（`guling-ops` 白名单内）后恢复。
  - **新（N4）**：data-plane 对句柄回填函数的执行权在 0019 至 0020 之间持续存在，见"句柄映射"；由 HMAC 重算限制。
  - **新（L8）**：指令 HMAC 的剩余风险，见"指令哈希改租户 HMAC"。
  - **新**：JavaScript 不保证清零后没有 DEK 副本；以 `KeyObject` 与"从不字符串化"降低。
  - **非生产的确认路径**：已被 v1 叶子覆盖的行在非生产回填后，`--deep` 与清理前重算仍报告差异，这些会话不能被清理；生产由默认严格的闸门排除。
  - **R19 (a)** 不变：句柄主密钥仍在 data-plane（只用于 HMAC）。

## 被否决的更简单方案

见 ADR-0025。另：

- **句柄映射沿用列 DEK（上一稿）**：server 持有列 KEK 的 `decrypt` 与 `datakey`，可以解开真实标识，违反"server 不能读映射表"的目标（H1）。改为独立的句柄 KEK 与 DEK 系列。
- **句柄映射由回填身份处理（上一稿）**：回填身份需要句柄主密钥与句柄 KEK，扩大了一次性身份的权力（M2）。改为 data-plane 身份下的子命令。
- **只把明文列置空、不删除列**：服务角色仍有明文列的读权限，回填函数与角色需要另行清理，数据字典长期带着死列。被否决。
- **由 server 在运行中懒惰地重加密存量行**：冷数据永远不会被读到，无法给出"明文为零"的完成点与 4.5 的闸门；且需要给 server 开放 UPDATE。被否决。
- **回填期间双写明文与密文，或更新存量可变列时置空明文（上一稿）**：延长明文存在期，并让应用拥有改写存量行的路径。改为"可变列只写一次、存量行不被应用写入"（M7）。
- **额度块 65,536（ADR-0025 原文）**：每次版本切换与进程重启作废的额度更多。改为 4,096，大事务按需取更大租约。
- **预建但不启用的"下一版本"**：需要额外的当前版本指针。新版本插入即生效、旧版本由触发器退役更简单。被否决。
- **uuid v7 主键（ADR-0025 原文）**：现有应用已统一用 v4，没有测得的索引局部性需求。改为 v4。
- **KCV 截为 8 字节（上一稿）**：检查点中的截断值降低替换检测的强度，而完整值不增加成本。改为 32 字节（M9）。
- **直接用 DEK 加密非会话列（ADR-0025 原文）**：同一密钥用于多种用途（KCV、加密）。改为全部经 HKDF 派生（L2）。
- **为检查点的 DEK 记录新建一张表**：版本很少，每轮解析检查点正文足够。被否决。
- **在 SQL 中做加解密（`pgcrypto`）**：密钥要交给数据库。被否决（ADR-0025）。

## 偏离

- **与路线图**：无。
- **相对 ADR-0025 的细化与改动**已写入 ADR-0025 的修订记录，随 ADR 接受一并生效：
  - 句柄专用层级；
  - HKDF 派生；
  - 32 字节 KCV；
  - 额度与租约；
  - 新版本立即生效；
  - uuid v4；
  - 一次性身份的期限；
  - 可变列只写一次；
  - 严格闸门；
  - DEK 断点；
  - 重新包装的历史与核验；
  - 对 ADR-0024 的矩阵扩展。

## 待决问题与阻断项

1. **T001 实测**（不通过即修订设计）——**已完成（2026-11-15，`experiments/envelope-4.3b/run.ts`，结果 `experiments/results/envelope-4.3b.json`，24 项中 23 项符合；不符的 1 项已按下文修订设计）**：
   - **Transit**：
     - `datakey/plaintext` 返回 `plaintext`（32 字节）、`ciphertext`（`vault:v<N>:`）与 `key_version`；轮换后为新版本（O1）；
     - `decrypt` 只返回 `plaintext`（O2）；`hmac` **只返回 `hmac`（`vault:v<N>:<32 字节 base64>`），没有 `key_version` 字段**，版本只能从前缀解析（O3，与本设计一致）；`rewrap` 返回 `ciphertext` 与 `key_version`（O4）；
     - 只读令牌 `GET transit/keys/<aes 密钥>` 只有元数据，`keys` 为版本 → 创建时间，不含密钥材料（O5）；
     - 本地栈延迟（容器内、50 次）：`datakey` 中位数 0.51 ms / P95 2.53 ms，`decrypt` 0.47 / 1.19 ms，`hmac` 0.50 / 0.89 ms（O6）；
     - **策略优先级**（O7）：同一策略中 `transit/keys/guling-tenant-*`（read）与 `transit/keys/+`（update）并存时创建被拒（更具体的通配优先、能力不合并）；`transit/keys/guling-tenant-*`（update）压过 `transit/keys/+/rotate` 的拒绝，轮换被放行。因此 server 的创建权限保留在 `transit/keys/+`（见"OpenBao 策略增量"的修订），data-plane / 回填身份对 `transit/keys/guling-*-*` 只给 `read`；
     - 前缀通配不跨名称：`guling-tenant-*` 不匹配 `guling-model-token`，`datakey/plaintext/guling-tenant-*` 不匹配 `guling-handles-*`（O7c）；
     - 修订后的四份策略的 52 个允许 / 拒绝格全部符合（O8）；
     - `min_decryption_version = N` 之后：`datakey` 与 `hmac` 用最新版本，低于 N 的 `decrypt` / `rewrap` / HMAC 校验被拒，元数据的 `keys` 中不再列出旧版本（O9）。因此退役后旧版本的指令 HMAC 也不可再校验（L8 剩余风险补充）；
     - **AppRole 期限**（O10）：`secret_id_num_uses` 与令牌 `token_ttl` / `token_max_ttl` 严格生效（续期不能越过上限，到期即 403）；`token_no_default_policy` 生效。**`secret_id_ttl` 不在登录时检查**：过期的 `secret_id` 在约 43–65 秒内仍可登录，直到 OpenBao 的清理任务（约每分钟一次）删除它。修订：`secret_id_ttl` 只是上限的近似（实际 ≤ TTL + 约 60 秒），`finish` / `abort` 与失败路径**必须**按访问器显式销毁 `secret_id` 并删除 AppRole，不依赖到期；运维文档如实写明。
   - **审计设备**（O11，L4）：`datakey` 的 `plaintext` / `ciphertext`、`decrypt` 的 `plaintext`、`hmac` 的 `input` 与输出在审计日志中均为 `hmac-sha256:…`，原值出现 0 次（阳性对照：请求路径出现 ≥ 100 次）。`key_version` 以原值记录（非敏感）。
   - **PostgreSQL 17**：
     - `BEFORE INSERT` 触发器先于 `on conflict do nothing` 的冲突判定执行（P1）；
     - 限制性 RLS 策略按角色生效（P2）；
     - 删除列即删除 `pg_statistic` 中该列的统计（P3）；
     - 表级授权存在时列级 `revoke` 无效（P4，因此 0019 先收回表级再按列授予）；
     - 已验证的 `check (… is not null)` 使 `SET NOT NULL` 不再扫描（P5，出现 "existing constraints … are sufficient to prove" 调试消息）；
     - `VACUUM FULL` 后 `base` 中哨兵 0 次（阳性对照 ≥ 1），`pg_wal` 中仍有（P6，与"明文残留处置"一致）；
     - `pg` 8.16.3 以 `Buffer` 返回 `bytea`（P7）；
     - **0020 耗时**（P8，1,000 万行、2.4 GiB 的 `session_events` 形状表，一个事务）：明文计数 3.0 s、删除列 5 ms、`VALIDATE` 非空检查 4.9 s、`SET NOT NULL` 10 ms（不扫描）、`VALIDATE` 长度约束 5.3 s、`analyze` 3.3 s，合计约 16.5 s。运维估算按"每千万行约 17 秒（会话事件表）"线性外推，其他表行数少得多。
   - **存量数据**（本地栈，0018 数据卷）：各明文列最大字节数为 `sessions.title` 45、`session_events.payload` 2,119（1,745 行）、`approvals.title` 30 / `question` 161 / `options` 29 / `answer` 12、`tool_writes.args` 131 / `result` 87、`space_grants.reason` 54、`break_glass.reason` 69 / `review_note` 48、`entity_handles.sealed` 40（57 行）。均远低于上限，没有超过 16 MiB 的行。
   - **领域校验**（"缺则新增"三项）：
     - `tool_writes.args`：`requestWrite` 已有 `JSON.stringify(args).length ≤ 8,192` 的检查，"参数须为对象"的运行时检查**缺失，新增**；
     - `requestWrite` 生成的问题：**缺失 1–2000 字检查，新增**（超出即截断参数展示）；
     - `HandleService` 原值 1–1,071 字节：**缺失，新增**。
   - **地址**：172.30.10.16 未被 compose 占用（app 网络已用 .10/.15/.20/.25/.30/.50/.60/.70/.71/.73/.80）。
   - **规格 018 的实际代码位置**（第 2 条）：行哈希 `sessionEventHash` 与 `checkpointBody` / `parseCheckpointBody` 在 `packages/core/src/archive/checkpoint.ts`；`PgSessionEventSource` 在 `packages/db/src/archive.ts`；`--deep` 在 `packages/db/src/audit-deep.ts`；确认在 `packages/db/src/audit-ack.ts`；校验工具 `tools/forensics/src/verify.ts`；已知答案向量 `packages/core/test/archive-kat.ts` 与 `tools/forensics/test/kat.json`；明文闸门已由 4.5 以严格形态实现（`apps/server/src/archiver-main.ts` 的 `plaintextGate` 与 `plaintextPayloadColumnExists`，`level: fatal`，compose 以 `ARCHIVER_NODE_ENV` 默认 `production`），4.3b 只需保持并补测试。

   以下为起草时列出的待测项（保留原文以便对照）：
   - **OpenBao 2.4.4 Transit**：
     - `datakey/plaintext` 的返回格式与 `key_version`；
     - `decrypt` / `hmac` / `rewrap` 的返回格式与本地栈延迟；
     - `GET transit/keys/<名>` 对服务令牌只返回元数据；
     - `guling-tenant-*` / `guling-handles-*` 前缀通配的匹配范围，以及同一策略中 `transit/keys/guling-tenant-*` 与 `transit/keys/+` 的优先级（能力不合并）；
     - `min_decryption_version` 对 `datakey`、`hmac`、`rewrap` 的影响；
     - AppRole 的 `secret_id_ttl`、`secret_id_num_uses`、`token_max_ttl` 到期行为。
   - **OpenBao 审计设备**（L4）：`datakey` 响应中的 `plaintext`、`hmac` 请求中的 `input` 与响应中的 `hmac` 以 HMAC 形式记录，原值 0 次出现（以合成值搜索审计日志）。
   - **PostgreSQL**：
     - `insert … on conflict do nothing` 时 `BEFORE INSERT` 触发器先于冲突判定执行；
     - 限制性 RLS 策略按角色生效；
     - 删除列时 `pg_statistic` 中该列的统计被删除；
     - 列级 `revoke` 在表级授权存在时无效；
     - 已验证的 `check (… is not null)` 使 `SET NOT NULL` 不再扫描；
     - `VACUUM FULL` 后数据文件中不再有哨兵（含阳性对照）；
     - `bytea` 在 `pg` 8.16.3 中以 `Buffer` 返回；
     - 合成大表上 0020 的耗时。
   - **存量数据**：本地、契约与冒烟数据中各明文列的最大字节数（尤其 `session_events.payload`）；句柄映射行数与回填耗时。
   - **领域校验**：表"0020 丢失的约束与领域等价"中标为"缺则新增"的三项是否已存在。
   - **地址**：回填容器地址 172.30.10.16 未被占用。
2. **规格 018 的最终实现形态**（4.5 正在实现）：行哈希函数、`PgSessionEventSource`、校验工具、已知答案向量与 `GULING_ALLOW_PLAINTEXT_ARCHIVE` 闸门的实际位置，以合入后的代码为准，本设计的修改点随之对齐。
3. **生产停机窗口**：由客户运维按 T001 的测量结果确认；`VACUUM FULL` / `pg_repack` 另排窗口。

## 需要同步的文档

- **ADR**：
  - ADR-0025 接受时：
    - 把修订记录中的修订文本并入正文；
    - 把对 ADR-0023（`guling-sessev-v2`、检查点 `v: 2` 的 `keys` / `resolved` / `dek` 确认、DEK 断点、`v` 单调、严格闸门）、ADR-0019（`sealed` 改句柄 DEK 系列、HKDF 加密密钥只留在一次性子命令、每次解析重算 HMAC）与 ADR-0024（策略与授权矩阵扩展，见 ADR-0025 修订记录）的修订写入被修订的 ADR；
  - ADR 索引中 ADR-0025 的状态。
- **路线图**（由协调者修改）：[步骤 4.3 拆分说明](../../docs/06-roadmap/step-4.3-split.md)。
  - 4.3b 一行：句柄专用 KEK、一次性身份期限、严格闸门；
  - 完成标准：两个 DEK 系列、`backfillIdentityCheck`、残留演练；
  - "推迟项的归属"中句柄映射一行改为"句柄专用层级"；
  - 4.3c 增加"删除 `LegacyHandleOpener` 与回填子命令"、"会话范围取证包需要密钥承诺的 `ver = 2`"。
- **arc42**：
  - **05**：`packages/core/src/envelope`（密钥环、维护任务、回填）、`DekWrapper` 端口与 Transit 实现、`LegacyHandleOpener` 的依赖规则；
  - **06**：写入路径（`prepare` 在事务外、事务内同步 `seal`）、会话事件序号与中断；
  - **07**：回填容器与身份生命周期、迁移顺序（`--to 0019` → 回填 → 0020）、archiver 严格闸门；
  - **08.4**：L3 列"加密:是"；**08.8**：密钥分布表增加两个租户 KEK 与两个 DEK 系列；
  - **11**：
    - R12 改写为数据库范围已消除（残留到期前的状态）；
    - **R12 扩展或新风险：DSH 运行时状态目录明文（4.6）**；
    - R19 修正（server 不能解开映射表）；
    - 新增风险（见"安全与隐私影响"）；
  - **12 术语表**：信封加密、KEK、DEK、DEK 系列、KCV、HKDF 派生、附加数据、加密擦除、回填、明文残留、密钥承诺。
- **数据库**：`docs/05-database/design.md`——`tenant_data_keys`、`tenant_data_key_wraps`、`crypto_backfill_window`、密文列与约束、`guling_backfill`、0019 / 0020 两行；`pnpm db:docs`。
- **接口**：见"接口改动"；`pnpm gen:contracts`。
- **需求**：`PRD-ops.md` REQ-OPS-004 注（4.3b 交付"按租户信封加密"，范围为数据库、备份与数据库数据盘）。
- **运维**（`docs/07-operations/README.md`）：
  - `crypto:backfill`（含生产仪式命令清单与期限）、`crypto:rewrap`、`crypto:verify-keys`、`crypto:rotate-dek`、`crypto:residue-drill`、`secrets:rotate|retire tenant-kek`；
  - server 被攻破后的处置手册；
  - 明文残留处置与记录模板（含备库、PITR、释放的块、语句日志）；
  - 快照时机（新建租户、KEK 轮换、重新包装之后，退役之前）；
  - archiver 严格闸门与 `GULING_ALLOW_PLAINTEXT_ARCHIVE`、`GULING_ALLOW_COVERED_BACKFILL` 的含义；0020 的停机步骤与估算；
  - 告警：`crypto.unavailable`、`crypto.dek-unavailable`、`crypto.integrity-failed`、`handle.integrity-failed`、`crypto.dek-mismatch`、`crypto.dek-create-failed`、`crypto.dek-churn`、`crypto.backfill-identity-outside-window`、`archive.backfill-pending`、`session.event-truncated`、`session.event-lost`。
- **规格修订记录**（由各规格的负责方写入，不在本规格起草时修改）：
  - **规格 018**：
    - 已先行加入临时闸门 `GULING_ALLOW_PLAINTEXT_ARCHIVE`（4.5 在实现中，记入其修订记录）；
    - 4.3b 的修订：AC3 行哈希 v2 与 `sessionEventHash(tenantId, sessionId, row)`、检查点 v2、`dek` 类确认、DEK 断点与 `history` 规则、校验工具、`v` 单调触发器、archiver 列级授权；
  - **规格 019**：策略增量与 `transit/keys/+` 的替换、句柄 KEK 的引导、`pg_hba` 窗口行、`pg_auth_members` 基线、授权矩阵中的密文列；
  - **规格 012**：`sealed_enc`、句柄 DEK 系列、每次解析重算 HMAC、旧方案只在回填子命令；
  - **规格 005**：指令审计载荷。
- **其他**：进展日志。

## 验收标准 → 测试

| AC | 测试（文件 · 名称前缀） |
|---|---|
| AC1 | `packages/crypto/test/column-cipher.test.ts` · `REQ-OPS-004 列密文格式、附加数据长度前缀与规范形式、四种 HKDF 派生、改头 / nonce / 密文 / tag 即失败、alg 2 拒绝、已知答案向量冻结`；`packages/core/test/envelope-columns.test.ts` · `REQ-OPS-004 列注册表与 R12 清单及迁移约束一致`；`packages/db/test/envelope.isolation.test.ts` · `NFR-SEC-001 跨租户 / 跨表 / 跨列 / 跨行粘贴密文解密失败；密文列长度约束；成对约束` |
| AC2 | `packages/core/test/event-log.test.ts` · `REQ-OPS-004 序号由应用分配、冲突时重读并重新加密、至多 3 次`；`packages/db/test/row-keys.isolation.test.ts` · `REQ-OPS-004 省略 id 的插入被拒、两个写入方并发追加序号连续且行键一致`；`apps/data-plane/test/tool-writes-session.test.ts` · `NFR-SEC-001 tool_writes 子密钥取自已存储的 approvals.session_id、会话不符即拒绝` |
| AC3 | `packages/core/test/keyring.test.ts` · `REQ-OPS-004 DEK 行提交前不用于加密、以观察到的版本加 1 创建、并发创建只得一行、generate 明文非 32 字节或 kek_version 与前缀不符即拒绝、KCV 不符拒绝、prepare 一次预留整个事务、事务内额度不足即回滚并在事务外重试、reserve 为空即刷新并重试一次、退役版本只刷新不创建、seal 前检查 notAfter、KEK 最低版本以下不加密、80% 与第 80 天提前创建、churn 告警、data-plane 不创建列 DEK`；`packages/db/test/dek.isolation.test.ts` · `NFR-SEC-001 tenant_data_keys：版本连续、新版本退役旧版本、不可变字段、reserved 只经 dek_reserve、过期 / 退役 / 超预算返回空、guling_app 看不到 handles 行、服务角色无直接 insert、dek_insert 按 session_user 限制系列、删除被拒、dek_insert 自身写 crypto.dek-created 且审计失败即不创建、服务角色直接插入 crypto.* 与 data.reencrypted 审计被拒（N1）`；`apps/server/test/tenant-keys.test.ts` · `REQ-OPS-004 租户创建流程创建两个 KEK、列 DEK 与句柄 DEK 版本 1，DEK 失败只告警` |
| AC4 | `packages/core/test/keyring.test.ts` · `REQ-OPS-004 KeyObject 缓存、缓存键含包装值哈希、60 秒刷新、租户停用即失效、发现新版本作废旧额度、KEK 名称不受数据库内容影响` |
| AC5 | `packages/secrets/test/openbao-policies.isolation.test.ts`（规格 019 的同名测试移到此处，以落入 `vitest.config.ts` 中 isolation 项目的 `packages/*/test/**/*.isolation.test.ts`；本规格增补） · `REQ-OPS-004 租户 KEK 策略：server 对 guling-handles-* 的 decrypt 与 datakey 被拒（H1）；server 的 tenant datakey / decrypt / hmac 允许、encrypt / rewrap 拒绝；data-plane 的 handles datakey / decrypt 与 tenant decrypt 允许、tenant datakey 拒绝；网关与 archiver 全部拒绝；guling-ops rewrap；guling-backfill 只有 tenant decrypt；通配不匹配 guling-model-token` |
| AC6 | `packages/db/test/grants.isolation.test.ts`（规格 019 文件增补） · `NFR-SEC-001 密文列授权矩阵逐列允许 / 拒绝、每个服务角色写入非空明文值被拒、矩阵外无授权`；`packages/db/test/write-once.isolation.test.ts` · `NFR-SEC-001 sessions.title / approvals.answer / tool_writes.result / break_glass.review_note 每条写入路径只写一次、存量明文行不被写入`；`packages/db/test/legacy-read.isolation.test.ts` · `REQ-OPS-004 legacy 模式读存量明文与新密文、解密失败不改读明文（L14）`；`packages/core/test/encrypted-column-rules.test.ts` · `REQ-OPS-004 0020 丢失约束的领域等价校验` |
| AC7 | `apps/server/test/crypto-fail-closed.test.ts` · `NFR-SEC-003 Transit 拒绝 / 超时 / 不可达时读 503、写不执行、列表整体失败；新建会话与发消息 503；本轮事件失败即中断并推送错误、不静默丢弃；完整性失败 500 并告警；指令修改 503 且内容不变；不退回明文`；`apps/data-plane/test/crypto-fail-closed.test.ts` · `NFR-SEC-003 工具调用拒绝、无可用列 DEK 拒绝并告警` |
| AC8 | `packages/core/test/backfill.test.ts` · `REQ-OPS-004 写前自检、prepare 取得当前未退役版本、每批经 backfill_audit 同事务审计、审计失败回滚、changed 重读、not-terminal 与 covered 留待下次、中断续跑、NODE_ENV 未设置或缺少确认标志时拒绝已覆盖行、仍有 not-terminal 行时以退出码 3 结束并按租户与表输出计数、排空后重新运行至退出码 0`；`packages/db/test/backfill.isolation.test.ts` · `NFR-SEC-001 四个服务角色不能执行业务列回填函数、guling_backfill 无 audit_events 表级授权、backfill_audit 只写 data.reencrypted、期望值哈希不符返回 changed、未结束的待办与写操作返回 not-terminal、无标记时已覆盖行返回 covered、非当前版本的密文被拒、每行只写一次、session_events 守护触发器只放行回填的那一种更新`；`tools/stack/test/crypto-cli.test.ts` · `REQ-OPS-004 prepare 失败删除引导文件并销毁 secret_id、finish 在仍有明文时拒绝、finish 后角色 NOLOGIN 且移出 allowed_roles、secret_id 超过 24 小时或使用次数用尽即登录失败（假 OpenBao）、extend 每次 24 小时且超过开启后 7 天即拒绝、到达上限后须新 prepare 且开启 / 延长 / 关闭各写审计、finish 与 status --pending 在有 not-terminal 行时的输出`；冒烟 `backfillIdentityCheck`；`apps/server/test/backfill-window.test.ts` · `REQ-OPS-004 窗口外可登录的 guling_backfill 告警` |
| AC9 | `packages/db/test/migrate-0020.isolation.test.ts` · `REQ-OPS-004 仍有明文时 0020 失败并列出计数；成功后明文列、回填函数与 guling_backfill 不存在；必填密文列 not null；守护触发器恢复；"已回答"约束重建`；`packages/db/test/migrate.test.ts` · `REQ-OPS-004 --to 只执行到指定版本`；`apps/server/test/archiver-config.test.ts` · `REQ-AUD-003 legacy 模式下 archiver 默认拒绝启动（level fatal）；NODE_ENV 未设置或为 production / staging 等其他值时，即使设置 GULING_ALLOW_PLAINTEXT_ARCHIVE=1 也拒绝；只有 development / test 加该变量时允许并告警` |
| AC10 | `pnpm crypto:residue-drill`（T014 执行并记录：阳性对照 ≥ 1、回填后数据文件 0 次、`pg_wal` 次数如实记录）；`tools/stack/test/residue-drill.test.ts` · `REQ-OPS-004 阳性对照为 0 时演练判为无效` |
| AC11 | `packages/core/test/entity-handles.test.ts` · `REQ-OPS-004 新映射以句柄 DEK 系列加密、每次解析重算 HMAC 不符即拒绝、未回填行拒绝解析、回填前后同一原值得同一句柄、指纹不变`；`apps/data-plane/test/backfill-handles.test.ts` · `REQ-OPS-004 子命令以旧方案解密、重算句柄、自检后写入、HMAC 不符即中止`；`packages/db/test/backfill.isolation.test.ts` · `NFR-SEC-001 backfill_entity_handles_sealed 只授予 guling_dataplane 且以旧密文哈希为期望值`；dependency-cruiser 规则（`LegacyHandleOpener` 只被回填子命令引用） |
| AC12 | `packages/core/test/archive-checkpoint.test.ts`（经 `packages/core/test/archive-kat.ts` 计算，与 `tools/forensics/test/kat.json` 的 v2 一组逐项相等） · `REQ-AUD-003 known-answer vectors match the verifier's kat.json`；`tools/forensics/test/verify.test.ts` · `NFR-SEC-005 v2 vectors: guling-sessev-v2 row hashes over the base64 ciphertext (no line breaks), the v2 checkpoint body parses strictly`；`tools/forensics/test/verify.test.ts` · `REQ-AUD-003 v1 与 v2 检查点、v 不回退、keys 严格解析与按系列衔接、DEK 断点的 resolved 与 history 规则、dek 类确认、新 break 原因、与 core 的 KAT 相同`；`apps/server/test/archiver-dek.test.ts` · `NFR-SEC-005 首个 v2 检查点记录全部版本、此后只记新版本、dek-mismatch / dek-missing / dek-gap / dek-unaudited、断点去重与 auditSeq、恢复后 resolved restored、确认后 resolved ack 与基线更新、删除 KEK 后摘要与历史检查点可复算`；`packages/db/test/checkpoint-v.isolation.test.ts` · `NFR-SEC-005 v 从 2 回到 1 的插入被触发器拒绝`；`packages/db/test/audit-cli.isolation.test.ts`（规格 018 文件增补） · `NFR-SEC-005 --deep 对 v2 行复算一致；audit:ack --dek 写入 dek 类确认` |
| AC13 | `packages/core/test/workspace.test.ts` · `REQ-OPS-004 instructions.updated 载荷为租户 HMAC 与 KEK 版本、无 sha256、Transit 失败 503 且内容与审计不变` |
| AC14 | `tools/stack/test/crypto-cli.test.ts` · `REQ-OPS-004 rewrap 比较替换、旧包装写入历史表、并发改动时跳过；retire 在仍有旧 KEK 版本或未核验的行时拒绝；rotate-dek 退役当前版本；crypto:verify-keys 报告各系列核验进度、--wait 在全部核验后返回 0、超时返回非零`；`packages/core/test/keyring.test.ts` · `REQ-OPS-004 维护任务核验 verified_kek_version、KCV 不符不标记并告警、重新包装后重新解包`；`packages/db/test/dek.isolation.test.ts` · `NFR-SEC-001 服务角色不能修改 wrapped / kek_version / verified_kek_version、不能读写 tenant_data_key_wraps` |
| AC15 | `pnpm bench:pep`（默认与 `BENCH_SCENARIO=handles`，与 4.3a 基线同机比较）；`pnpm bench:crypto`（`e2e/bench/crypto.bench.ts`，NFR-PERF-002 单次加解密、派生与 100 行解密）；`apps/server/test/session-list-perf.test.ts` · `NFR-PERF-002 100 行标题解密 ≤ 5 ms` |
| AC16 | `apps/server/test/leak.isolation.test.ts` · `NFR-SEC-002 DEK、派生密钥与哨兵明文不出现在日志、审计、响应与错误中`；`packages/core/test/keyring.test.ts` · `NFR-SEC-002 DEK 不进日志与错误`；T001 的 OpenBao 审计设备检查（L4） |
| AC17 | `packages/db/test/plaintext-zero.isolation.test.ts` · `REQ-OPS-004 所有者读取：明文列不存在、哨兵在全部密文列与 pg_stats 中 0 次、经接口读出为原文`；`packages/core/test/event-log.test.ts` · `REQ-OPS-004 超过 1 MiB（UTF-8 字节）的载荷保留截断前缀与标记、工具事件告警`；冒烟 `envelopeCheck`；4.3b 之前数据卷的升级冒烟（T015） |

## 验证方式

- `pnpm check`。
- `pnpm test:isolation`：策略、授权、DEK 表、回填函数、只写一次、0020、明文为零、泄漏扫描。
- `pnpm test:contract`：内核适配层未改动，但会话事件写入路径改变，契约测试经真实 DSH 跑一遍。
- 干净数据卷：`pnpm stack:reset && pnpm stack:up && pnpm stack:smoke`。
- 4.3b 之前的数据卷（含明文、v1 检查点与句柄）：`pnpm stack:up && pnpm stack:smoke`。
- 回填、残留与校验：
  - `pnpm crypto:residue-drill`；
  - `pnpm audit:verify --deep`；
  - 校验工具对 4.3b 前后导出的取证包各校验一次。
- `pnpm bench:pep`（默认与 `BENCH_SCENARIO=handles`）。
- `pnpm e2e`。
- 安全审查（security-reviewer）与文档一致性审查。

## 修订记录

- 2026-11-15 初稿（draft）。
- 2026-11-15 按文档审查（11 条，不批准）与安全审查（1 高 10 中 13 低，不通过）修订（仍为 draft）：
  - **H1**：句柄映射改用独立的 KEK `guling-handles-<id>` 与句柄 DEK 系列，只有 data-plane 能创建与解包；server 被拒的策略测试；R19 表述修正。
  - **一次性身份与回填**：
    - M2：句柄回填改为 data-plane 身份下的子命令，回填身份去掉句柄主密钥；
    - M3：一次性身份的期限、`NOLOGIN` 常态、窗口表、失败即删除、窗口外告警与冒烟；
    - M1：每次解析与自检重算句柄 HMAC；未结束的待办与写操作不回填；任意密文替换的剩余风险。
  - **DEK 生命周期**：
    - M4：`dek-unaudited`、KEK 最低版本以下不加密、server 被攻破后的处置手册与 `crypto:rotate-dek`；
    - M5：`prepare(租户, n)` 一次预留整个事务、`seal` 同步无 I/O；
    - M10：重新包装历史表、`verified_kek_version` 与退役前提。
  - **写入与读取**：
    - M6：会话入口检查、事件失败即中断本轮；
    - M7：删除"置空明文"的写法，可变列只写一次的逐路径条件与测试。
  - **闸门与检查点**：
    - M8：archiver 与 `--allow-covered` 默认严格，`NODE_ENV` 未设置视为生产；
    - M9：KCV 完整 32 字节，会话范围取证包须等密钥承诺的 `ver = 2`。
  - **低危**：
    - L1：按观察到的版本创建、退役只刷新、churn 告警；
    - L2：HKDF 派生全部用途；
    - L3：阳性对照与残留范围；
    - L4：OpenBao 审计设备检查；
    - L5：`tool_writes` 会话来源；
    - L6：archiver 列级授权；
    - L7：`backfill_audit`；
    - L8：指令 HMAC 剩余风险；
    - L9：截断前缀与告警；
    - L10：`generate` 校验与 `KeyObject`；
    - L11：`v` 单调触发器；
    - L12：5.3 注意事项；
    - L13：回填要求当前未退役版本；
    - L14：解密失败不改读明文。
  - **文档审查**：
    - 2：DEK 断点的 `auditSeq`、去重、解决与 `history`；
    - 4：窗口内不运行 archiver，函数拒绝已覆盖行；
    - 5：旧方案只在回填子命令及其删除条件；
    - 6：范围限于数据库、备份与数据库数据盘，DSH 运行时目录记为剩余风险；
    - 7：`reserve` 为空即刷新重试、本地检查 `notAfter`；
    - 8：测试名前缀与 `leak.isolation.test.ts`；
    - 9：停机窗口如实描述，`NOT VALID` + `VALIDATE`；
    - 10：0020 丢失约束的领域等价表；
    - 11：同步清单增加拆分说明、ADR-0024 修订、句柄开销 29 字节与明文上限 1,071。
  - **采纳的建议**：`pg_hba` 回填行只在窗口内存在；租户创建流程创建首个 DEK 与句柄 DEK；`sessionEventHash(tenantId, sessionId, row)`；KCV 的主要用途改为发现所有者替换与恢复。
- 2026-11-15 按复审修订（安全复审通过；文档复审 5 条必改与建议）：
  - **未结束行的行为**（docs 1）：
    - 回填以退出码 3（`pending`）结束并按租户与表输出计数；系统保持 `legacy` 模式（server、data-plane 运行，archiver 停止）；
    - 排空方式；`finish` 与 0020 拒绝；
    - `--extend` 每次 24 小时、上限 7 天，到达上限须新窗口；窗口开关由 `ops_backfill_window` 写审计；
    - 生产以 `status --pending` 先排空；本地由 T015 处理待办后重跑；测试。
  - **测试与命令**：
    - 策略测试路径改为 `packages/secrets/test/openbao-policies.isolation.test.ts`（docs 3）；
    - 新脚本 `pnpm bench:crypto`（docs 4）。
  - **建议**：
    - archiver 闸门为 `level: fatal`，测试 `archiver-config.test.ts`；
    - `NODE_ENV` 须明确为 development / test，compose archiver 设 `NODE_ENV=development`；
    - 丢失约束表补 `approvals.title not null`；
    - `crypto:verify-keys` 测试。
  - **安全低危**：
    - N1：DEK 行只经 `dek_insert` 创建，审计由函数自身写入，`audit_events` 守护拒绝服务角色直接写 `crypto.*` 与 `data.reencrypted`；
    - N2：`dek_mark_verified` 信任调用方的可用性风险；
    - N3：`unknown` 写操作在 M1 剩余风险中的说明；
    - N4：data-plane 句柄回填执行权从 0019 持续到 0020，由 HMAC 重算限制。
- 2026-11-15 T001 实测后修订（实现前）：
  - **server 的 Transit 密钥路径**：保留 `transit/keys/+`（`["update", "read"]`）而不是改为 `transit/keys/guling-tenant-*` / `guling-handles-*` 显式通配——带 `update` 的前缀通配会压过公共拒绝片段，放行 `rotate`（O7b）；只带 `read` 的前缀通配又会遮住 `+` 的创建（O7a）。data-plane 与回填身份对 `transit/keys/guling-*-*` 只有 `read`。修订后的策略矩阵 52 格全部实测符合（O8）。
  - **`secret_id_ttl` 不精确**（O10）：过期的 `secret_id` 直到 OpenBao 清理任务运行前仍可登录（实测多出约 40–60 秒）。`finish` / `abort` / 失败路径一律按访问器销毁 `secret_id` 并删除 AppRole；运维文档写明实际期限为"TTL + 约 1 分钟"。
  - **HMAC 版本**：`hmac` 响应没有 `key_version` 字段，只能从 `vault:v<N>:` 前缀解析（本设计原文即如此）。`min_decryption_version` 提高后旧版本 HMAC 不可再校验，补入 L8 剩余风险。
  - **领域校验**：`requestWrite` 的"参数须为对象"与问题 1–2000 字、`HandleService` 原值 1–1,071 字节三项缺失，随 T007 / T010 新增。
- 2026-11-15 实现中的偏离（T002–T010 进行中，逐条记录）：
  - **`tool_writes` 的写入者**：现有流程中写操作待办与 `tool_writes` 行由 server 在同一事务内插入（`ApprovalService.requestWrite`），data-plane 只领取、执行并写结果。因此 `args_enc` 由 server 加密写入（会话取自同事务内已插入的 `approvals.session_id`），`result_enc` 由 data-plane 写入；授权相应为 `guling_app` insert (`tenant_id, approval_id, connector, tool, args_enc, status, created_at, updated_at`)、两者 update (`result_enc`)，data-plane 无 insert。列注册表与"加密列清单"中 `tool_writes.args` 的写入者按此理解。
  - **`prepare` 的位置**：仓储在每条语句之前调用 `ColumnCrypto.seal`（一次 `prepare(n)` + n 次同步 `seal`），而不是由领域服务在业务事务之外预先取得租约。仓储被环境事务包裹时（如待办与审计同事务），`DekStore` 的查询、`dek_reserve` 与 `dek_insert` 经 `Database.isolatedTenant` 使用独立连接与独立事务，不加入业务事务；缓存未命中时的 Transit 调用可能发生在业务事务打开期间（每租户每系列每小时至多一次）。`QuotaExceeded` 只在租约跨过 `not_after` 时出现，仓储重新 `prepare` 一次。
  - **会话事件序号**：上一个序号缓存在 `PgEventStore`（`EventLog` 已按会话串行），冲突（`23505` / 0017 触发器）时清除缓存、重读最大值并以新 nonce 重试，至多 3 次。1 MiB 截断在 `EventLog.append`（`boundedPayload`）。
  - **调用者身份**：`SECURITY DEFINER` 函数以 `guling_caller()` = `coalesce(nullif(current_setting('role'), 'none'), session_user)` 判断调用角色。生产中服务以自身角色登录（`role` 为 `none`）；本地测试与工具以所有者登录并在连接时 `SET ROLE`（`localDbConfig`），服务角色 `NOINHERIT` 且不是其他角色的成员，不能借 `SET ROLE` 扩大。
  - **窗口外检查的数据来源**：新增所有者函数 `backfill_identity_state()`（授予 `guling_app`），返回 `guling_backfill` 能否登录、`pg_hba_file_rules` 中是否有其规则与窗口截止时间；读取失败按"状态未知"告警。
  - **`ops_backfill_window('extend')`**：新截止 = `max(原截止, now()) + 24 小时`，超过开启后 7 天即拒绝。
  - **模式检测**：查询 `pg_catalog.pg_attribute` 而非 `information_schema.columns`（后者只列出当前角色有权限的列，data-plane 对 `session_events` 没有任何权限）。`ColumnCrypto` 在首次使用时检测一次（0020 在服务停止时执行）。
  - **`dek_reserve`**：data-plane 可为两个系列预留（它以 `columns` 系列写 `tool_writes.result_enc`）；`guling_app` 与 `guling_backfill` 只能 `columns`。
  - ~~**租户创建**：server 的 `tenantKeys.create` 同步创建两个 KEK（失败按规格 019 拒绝创建租户）；列 DEK 与句柄 DEK 的版本 1 由首次写入的同步创建或维护任务（启动时与每 10 分钟）建立。data-plane 内部接口 `POST /internal/tenants/{tenantId}/handle-keys` 尚未实现（见 T008 剩余项）。~~（已被下方"实现中的偏离（续）"的"句柄 DEK 内部接口路径"与"租户创建流程"两条取代：接口已实现，路径为 `POST /internal/v1/tenants/{tenantId}/handle-keys`；版本 1 在租户事务提交之后由 `TenancyService.onTenantCreated` 创建）
  - **测试运行器的 KEK**：`NODE_ENV=test` 且组合根未得到 Transit 时，server 与 data-plane 组合根改用文件后端（`GULING_TEST_KEK_DIR`，默认系统临时目录下 `guling-test-kek`），使同一机器上多次测试运行创建的 DEK 行可以互相解包；其他任何环境缺少 KEK 即拒绝启动。
  - **旧句柄方案**：`LegacyHandleOpener` 位于 `packages/crypto/src/legacy-handles.ts`，以子路径 `@guling/crypto/legacy-handles` 导出（不进入包主入口）；dependency-cruiser 规则 `legacy-handle-opener-only-in-backfill` 只允许 `apps/data-plane/src/backfill-handles.ts` 与测试引用。
  - **随 4.3b 修复（规格 026 起草时发现）**：`handle.collision` 告警日志不再含句柄值，只记租户、命名空间与计数；测试断言日志中既无原值也无句柄。
  - **`pnpm db:docs`**：tbls 容器改以固定地址 172.30.10.15（迁移地址）连接，否则被规格 019 的 `pg_hba` 拒绝（4.3a 之后的既有问题）。
- 2026-11-15 实现中的偏离（续，T003–T013）：
  - **0019 阶段测试的数据库**：回填函数、`legacy` 读取、成对约束与 0020 本身只能在迁移 0019 之后、0020 之前验证，而开发库在 `pnpm stack:up` 之后处于 0020。`backfill`、`legacy-read`、`migrate-0020` 三个隔离测试改在临时库 `guling_t<8 位十六进制>` 中运行（`packages/db/test/scratch-db.ts`：建库、扩展、`migrate --to 0019`，结束即删除）；为此本地 `pg_hba.conf` 增加一行只允许所有者经 dev-ports 连接这类库名（正则，PG17）。生产配置不含该行。
  - **`pg_hba` 窗口行**：本地 `pg_hba.conf` 只读挂载，`prepare` 不能编辑它；改为 `include_if_exists /var/lib/postgresql/data/guling_backfill_hba.conf`（数据目录内的文件，`prepare` 以所有者 `COPY … TO` 写入该行并 `pg_reload_conf()`，`finish` / `abort` 写入注释行并重载）。
  - **0020 删除 `guling_backfill`**：角色是集群级的；`drop owned` 之后若另一个库（如未删除的临时库）仍有其权限，角色保留为 `NOLOGIN` 并告警，不使迁移失败。规格 019 的 `pg_auth_members` 基线测试在该角色存在时（0019–0020 之间）接受它对 `guling_bao` 的一行。
  - **会话事件序号的重试**：用缓存序号插入而冲突（另一写入方刚追加）只表示缓存过期，重读后重试不计数；重读最大值之后的冲突计入"至多 3 次"，重试前随机退避（≤ 10 ms × 次数）。
  - **测试名**：需要数据库与进程内 server 的 `crypto-fail-closed` 测试为 `apps/server/test/crypto-fail-closed.isolation.test.ts`；data-plane 的失败即拒绝（无可用列 DEK 拒绝写操作并告警）落在 `packages/core/test/tool-bus.test.ts`（`writeCryptoGate`）；`tool-writes-session` 的会话核对落在 `packages/db/test/write-once.isolation.test.ts`（data-plane 角色经 `PgToolWriteStore.transition` 传入不同会话即 `crypto-integrity`）。
  - **data-plane 写操作的事前检查**：`ToolBusService.executeWrite` 在领取（approved → executing）之前调用 `writeCryptoGate`（data-plane 列密钥环 `prepare(租户, 1)`），失败即不执行、告警 `crypto.dek-unavailable`、内部接口 503 `crypto-unavailable`；避免连接器已执行而结果无法加密存储。
  - **句柄 DEK 内部接口路径**：按既有内部接口前缀为 `POST /internal/v1/tenants/{tenantId}/handle-keys`（令牌带 `tenantId` claim 且不得带 `approvalId`，一次性 jti）。
  - **租户创建流程**：DEK 行引用租户行，因此列 DEK 与句柄 DEK 版本 1 在租户事务提交之后由 `TenancyService.onTenantCreated` 监听者创建（`columnKeys.ensureCurrent`、data-plane 内部接口），失败只告警。
  - **租户停用时 `evictTenant`**：现有代码没有停用租户的接口；状态变化由密钥环每 60 秒刷新发现并清除缓存（AC4 的"其他进程"路径）。接口加入时须同时调用 `evictTenant`。
  - **检查点 DEK 核对的时间边界**：archiver 只核对 `created_at < cutoff` 的 DEK 行（其 `crypto.dek-created` 审计因同事务而落在本检查点的链头之内）；之后创建的行留待下一检查点。重新包装审计取全链（链头之后的也计入），避免截止后重新包装被误报为 `dek-unaudited`。
  - **取证校验工具**：报告增加 `failures`（至多 100 条不一致，文本输出仍只列第一条），用于测试 DEK 断点规则在同一包中的多个检查点上的结论。
  - **`audit:ack --session` 与已覆盖行的回填**：会话确认要求最新检查点把该会话列为异常；已被 v1 叶子覆盖、随后被回填的行不会被 archiver 重新出段，因此不会出现在检查点异常中，无法按原文自动确认。本地 `stack:up` 只提示（这些会话在 `--deep` 与清理前重算中报告差异、永不清理，建议 `stack:reset`），不自动执行 `audit:ack`。
  - **残留演练的写入方式**：4.3b 的接口只写密文，哨兵须写在 4.3b 之前的数据卷上；`pnpm crypto:residue-drill seed` 以所有者在存量会话中插入一条明文事件作为哨兵（设计原文为"经接口"），其余步骤不变。
  - **写操作参数上限**：领域校验为序列化后 ≤ 8,192 字（与 `server-internal.yaml` 一致），严于设计表中的 16,384。
- 2026-11-15 实现审查修订（4.3b 安全与文档审查）：
  - **`eventLost` 失败即拒绝**：轮次中途的事件无法加密存储时，不再读取会话行（读取会解密标题，在加密不可用时必然失败而放过中断），改用内存中的内核会话映射：先无条件取消内核轮次，再以 `starting` / `active` 为条件中断会话（`crypto-unavailable`）；`apps/server/test/crypto-fail-closed.isolation.test.ts` 以有标题的会话、冷 DEK 缓存与 Transit 拒绝验证。
  - **`wrapped` 的完整格式**：`tenant_data_keys_wrapped` 改为完整的 `^vault:v[1-9][0-9]{0,5}:[A-Za-z0-9+/]+={0,2}$`；`crypto:rewrap` 等运维命令的 SQL 只用带引号的字面量（`sqlLiteral` / `sqlInt`），存储的与 Transit 返回的包装值先按同一格式校验。
  - **窗口由数据库强制（M3）**：`ops_backfill_window` 在开启与延长时把 `guling_backfill` 的 `VALID UNTIL` 设为截止时间，关闭时移到过去；0019 创建角色时即为过去。
  - **日志不含句柄**：句柄映射的完整性告警只记命名空间；句柄回填自检失败的错误只记命名空间。
  - **文件后端**：只在 `NODE_ENV` 明确为 development / test 时可用（未设置视为生产；规格 019 AC13 修订）。
  - **0020 的告警**：迁移工具把迁移中的 `WARNING` 记为 `level: alert`（`migrate.warning`），0020 保留 `guling_backfill` 时可见。
  - **AC12 的测试位置**：不存在 `archive-kat.test.ts`；v2 已知答案向量由 `packages/core/test/archive-checkpoint.test.ts`（经 `archive-kat.ts` 计算并与 `kat.json` 比对）与 `tools/forensics/test/verify.test.ts` 检查（验收表已更正）。
  - 上方"实现中的偏离"中"租户创建"一条已被"实现中的偏离（续）"的两条取代（已标注）。
- 2026-11-16 注记（规格 035，步骤 6.1，ADR-0040 对 ADR-0025 的修订）：加密列清单增加六列——`eval_cases.content`、`eval_case_results.trace`、`eval_case_results.human_note`、`feedback.comment`、`feedback.correction`、`feedback.excerpt`；作用域 tenant，系列 `columns`，行键 `id`，写入者与读取者均只有 server，随套件 alg 1 / 2。`eval_cases.handles`、`eval_case_results.handles`、`feedback.handles` 为 L2 假名明文列（同 `artifacts.handles`），下线动作见规格 035 设计第 11 节。
