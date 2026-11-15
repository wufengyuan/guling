---
status: approved (autonomous, 2026-11-15)
spec: 020-envelope-encryption
requirements: [REQ-OPS-004, REQ-AUD-003, NFR-SEC-001, NFR-SEC-002, NFR-SEC-003, NFR-SEC-005, NFR-PERF-002]
roadmap-step: 4.3b（见 docs/06-roadmap/step-4.3-split.md）
---

# 列级信封加密：租户 DEK、句柄专用密钥层级、回填、`guling-sessev-v2` 与检查点 `v: 2`、指令哈希改租户 HMAC

## 目标

- REQ-OPS-004 第二部分"按租户信封加密"：消除 R12 在**数据库、数据库备份与数据库数据盘**上的部分。L3 自由文本在这三处只有密文，解密只发生在需要它的进程里。
  - 涉及的列见 AC1 的列清单：R12 全部列，另加句柄映射 `entity_handles.sealed`。
  - **不在本步范围**：DSH 运行时状态目录（runtime-host 上的会话状态，含对话原文）仍为明文，记为剩余风险（扩展 R12，归 4.6），见设计"安全与隐私影响"。
- 密钥层级按 [ADR-0025](../../docs/02-architecture/adr/0025-tenant-envelope-encryption.md)，本规格起草时 ADR-0025 仍为 proposed，所需修订已写入其修订记录：
  - **业务列**：每租户一个 Transit KEK `guling-tenant-<租户 id>`（4.3a 已创建）；版本化的列 DEK（`purpose = 'columns'`）由 server 以 Transit 生成、包装后存库。
  - **句柄映射**：每租户另一个 Transit KEK `guling-handles-<租户 id>`；独立的句柄 DEK 系列（`purpose = 'handles'`）。只有 data-plane 能对它 `datakey` / `decrypt`，并自行创建句柄 DEK；server 对它没有任何解密能力，因此读不到真实标识。
  - **派生**：DEK 从不直接使用。加密密钥与密钥校验值（KCV）一律经 HKDF 以不同的 `info` 标签派生。
  - **加密**：列值以 AES-256-GCM 加密，附加数据绑定租户 / 表 / 列 / 行键与密文头。
- 存量明文经加固的一次性回填改为密文，随后删除明文列。回填完成是**生产环境启用步骤 4.5 archiver 的硬性闸门**：archiver 默认严格，见 AC9。
- 规格 018 的推迟项：
  - `session_events.payload` 加密后的行哈希版本 `guling-sessev-v2`：对存储的密文计算，archiver 与校验方不需要任何密钥；
  - 检查点 `v: 2`：记录 DEK 版本与完整 32 字节 KCV，并核对 DEK 行与审计；校验工具兼容 v1。
- 规格 012 / ADR-0019 的推迟项：
  - 句柄映射改由句柄 DEK 加密，存量映射在 data-plane 身份下重加密；
  - HKDF 派生的旧加密密钥只保留在一次性回填子命令中，HMAC 句柄密钥不变。
- 进展日志（规格 005 之后）的推迟项：审计中 `instructions.updated` 的内容哈希改为租户 KEK 的 Transit HMAC。
- 为 5.3 提供加密擦除的能力：删除租户的两个 KEK 即不可解密。本步不执行擦除。
- 拆分见 [步骤 4.3 拆分说明](../../docs/06-roadmap/step-4.3-split.md)。国密（`alg = 2`、SM4 KEK）属于 4.3c（[ADR-0026](../../docs/02-architecture/adr/0026-national-crypto-mode.md)），本规格只预留格式。

**硬前置**：

- 步骤 4.3a（[规格 019](../019-openbao-secrets-db-roles/spec.md)，迁移 `0018_service_roles.sql`）已合入。
- 步骤 4.5（[规格 018](../018-audit-archive-forensics/spec.md)，迁移 `0017_audit_archive.sql`）的代码已合入，且含严格默认的临时闸门 `GULING_ALLOW_PLAINTEXT_ARCHIVE`；**生产未启用 archiver**。

本规格的迁移：

- `0019_envelope_encryption.sql`：加密列、DEK 表、回填函数与一次性角色；
- `0020_drop_plaintext.sql`：确认明文为零后删除明文列、回填函数与角色。

## 用户故事

- 作为医院信息科负责人，我要求数据库管理员、数据库备份与被拔走的数据库数据盘上看不到病人的对话、待办问题与答复、写操作参数、申请理由与真实标识。
- 作为安全负责人：
  - 我要求被攻破的 server 也解不开句柄映射中的真实标识；
  - 某个租户下线时，可以通过销毁该租户的密钥让它的全部历史数据不可读（5.3 执行）。
- 作为审计员，我要求加密之后检查点、取证包与校验工具照常工作、校验不需要任何密钥；数据库所有者替换包装好的 DEK、或从被改动的备份恢复，都会在签名检查点中留下断点。
- 作为平台安全审查者，我要求：
  - 密文不能在租户、表、列、行之间挪用；
  - Transit 不可用时平台拒绝，而不是退回明文或静默丢弃事件；
  - 一次性回填身份在窗口外不存在。
- 作为运维人员：
  - 我可以轮换租户 KEK、重新包装 DEK 并在确认全部可解包后退役旧 KEK 版本；
  - server 被攻破后，我有一份处置手册；
  - 存量明文的回填可以中断续跑，并有明确的明文残留处置步骤。

## 验收标准

- AC1 加密列、密文格式、派生与附加数据：
  - **列清单**（逐列的写入者、读取者、行键、密钥范围与长度上限见设计"加密列清单"）：

    | 表 | 列 | DEK 系列 |
    |---|---|---|
    | `sessions` | `title` | columns |
    | `session_events` | `payload` | columns |
    | `approvals` | `title`、`question`、`options`、`answer` | columns |
    | `tool_writes` | `args`、`result` | columns |
    | `space_grants` | `reason` | columns |
    | `break_glass` | `reason`、`review_note` | columns |
    | `entity_handles` | `sealed`（AC11） | handles |

    每列对应一个 `bytea` 密文列 `<列>_enc`。新写入只写密文列；迁移 0020 之后明文列不存在。
  - **密文格式**：`ver(1) ‖ alg(1) ‖ dekVersion(u32 大端) ‖ nonce(12) ‖ 密文 ‖ tag`。
    - `ver = 1`。
    - `alg = 1`：AES-256-GCM，tag 16 字节，固定开销 34 字节。
    - `alg = 2`：预留给 4.3c（SM4-CTR + HMAC-SM3，tag 32 字节，开销 50 字节），本步遇到即拒绝（`unsupported-alg`）。
    - nonce 为 12 字节 CSPRNG 随机数，每次加密新取。
  - **HKDF 派生**（L2）：DEK 只作为 HKDF-SHA256 的输入密钥材料（`salt` 为 32 个零字节），每种用途一个 `info`。

    | 用途 | `info` |
    |---|---|
    | KCV | `guling-dek-v1/kcv` |
    | 按租户的列 | `guling-col-v1/tenant` |
    | 按会话的列 | `guling-col-v1/session/<会话 id>` |
    | 句柄映射 | `guling-handles-v1/seal` |

    - 每列的密钥范围固定在列注册表中，不写入密文。
    - 派生定稿后冻结已知答案向量。
  - **附加数据**：`header(6 字节：ver ‖ alg ‖ dekVersion)` 之后依次为 5 个字段，每个字段为 `u16 大端长度 ‖ UTF-8 字节`：
    1. `"guling-col-v1"`；
    2. 租户 id（小写带连字符）；
    3. 表名；
    4. 列名（逻辑名，即明文列名，不是 `_enc`）；
    5. 行键（规范文本，见设计"行键"）。
  - **解密前检查**：任一不符即拒绝，不返回任何部分结果，也**不改读明文列**（L14）。
    - 长度不小于开销；
    - `ver = 1`；
    - `alg` 受支持且等于 DEK 行的 `alg`；
    - DEK 行存在且属于该列的 DEK 系列；
    - KCV 一致；
    - GCM 认证通过。
  - **数据库约束**：
    - 每个密文列 `check (octet_length(<列>_enc) between 34 and 50 + <该列明文上限字节>)`，以 `NOT VALID` 添加，0020 中验证；
    - 回填期间"明文列与密文列至多一个非空"。
  - **测试**：
    - 换租户、表、列、行键，改 `ver` / `alg` / `dekVersion` / nonce / 任一密文字节 / tag，把 A 租户的密文贴到 B 租户同名行，一律解密失败；
    - 已知答案向量（合成数据）。
- AC2 行键由应用在插入前生成：
  - `sessions`、`space_grants`、`break_glass` 的 `id` 去掉数据库默认值（迁移 0019）。应用以 `crypto.randomUUID()` 生成（`approvals.id` 已如此）；省略 `id` 的插入被数据库拒绝。
  - `session_events.seq` 由应用分配：
    - `EventLog` 按会话维护上一个序号，首次从数据库读取最大值；
    - 以 `会话 id:序号` 为行键加密后显式插入；
    - 与另一写入方冲突（主键冲突，或规格 018 触发器的 `seq = max + 1` 检查失败）时，重读最大值、**重新加密**（新 nonce）后重试，至多 3 次；仍失败按 AC7 中断本轮。
    - 失败尝试的密文从不入库。
  - `tool_writes` 的子密钥会话取自该待办**已存储**的 `approvals.session_id`，与工具上下文中的会话不符即拒绝（L5）。
  - 测试：
    - 各表插入语句显式给出主键；
    - 两个写入方并发追加同一会话时，序号连续、无重复、每行密文的行键与其序号一致；
    - 会话不符的 `tool_writes` 写入被拒。
- AC3 DEK 生命周期：
  - **表** `tenant_data_keys`（设计"数据改动"）：
    - 主键 `(tenant_id, purpose, version)`；`purpose` ∈ `columns` / `handles`；
    - 其余列：`alg`、`wrapped`、`kek_version`、`verified_kek_version`、`kcv`（32 字节）、`reserved`、`created_at`、`not_after`、`retired_at`；
    - RLS；限制性策略使 `guling_app` 只能读写 `columns` 行。
  - **谁创建**：
    - 列 DEK：只有 server，经 Transit `datakey/plaintext/guling-tenant-<id>`；
    - 句柄 DEK：只有 data-plane，经 `datakey/plaintext/guling-handles-<id>`；
    - 租户创建流程中两者各创建版本 1（句柄 DEK 由 server 经内部接口请 data-plane 创建）；失败只告警，由维护任务补建。
  - **创建步骤**：
    1. 校验返回的明文恰为 32 字节，`kek_version` 等于 `vault:v<N>:` 前缀中的 `N`（L10）；
    2. 以 HKDF 派生 32 字节 KCV；
    3. 在**单独提交的事务**中调用 `security definer` 函数 `dek_insert`（`insert … on conflict do nothing`），版本号为**所观察到的**当前最大版本加 1（L1）；服务角色对该表没有直接 INSERT；
    4. 插入成功时由函数自身在同一事务写审计 `crypto.dek-created`（`purpose`、版本、`alg`、KEK 版本、KCV），审计失败即不创建；服务角色不能直接写 `crypto.*` 审计事件（N1）；
    5. 读回该版本；读回的不是自己写入的即丢弃自己的明文 DEK。
    6. DEK 在其行提交之前绝不用于加密。
  - **版本**：触发器要求版本连续；插入新版本时，触发器把同系列更低版本的 `retired_at` 置为当前时间。当前版本即该系列唯一 `retired_at` 为空的版本。
  - **预算**：每个版本最多 2^30 次加密（含全部派生密钥上的加密）与 90 天（`not_after = created_at + 90 天`，触发器设置）。
    - 进程只经函数 `dek_reserve(purpose, 版本, 次数)` 原子预留额度，在独立短事务中执行，从不加入业务事务。
    - `dek_reserve` 返回空时，进程立即刷新当前版本并以最新版本重试一次；返回空是因为版本已退役时，只刷新、不创建（L1）。
    - 每次 `seal` 前在本地检查 `notAfter`（docs 7）。
    - 进程退出或发现更高版本时，未用完的额度作废（只会少用，不会超额）。
  - **事务内加密**（M5）：
    - 仓储在业务事务之前调用 `keyring.prepare(tenant, purpose, n)`，一次预留本次事务所需的全部 `n` 次额度并确保 DEK 已解包；
    - 事务内的 `seal` 是同步的、没有 I/O；
    - 事务内额度不足即中止事务，在事务外以更大的 `n` 重试一次。
  - **提前创建**：server（列）与 data-plane（句柄）的维护任务每 10 分钟（及启动时）检查每个租户（含已停用租户，供回填使用），以下任一成立即创建下一版本，新版本立即成为当前版本：
    - 没有版本；
    - 当前版本 `reserved ≥ 0.8 × 2^30`；
    - 当前版本已启用满 80 天。

    同一租户同一系列一天内新建版本超过 3 个即告警 `crypto.dek-churn`（L1）。
  - **无可用版本**：
    - server 写列时同步创建一次后重试；
    - data-plane 写 `tool_writes` 时拒绝（告警 `crypto.dek-unavailable`）；
    - data-plane 写句柄映射时同步创建句柄 DEK 一次后重试。
  - **KEK 最低版本**（M4）：
    - 密钥环随当前版本一起读取 KEK 的 `min_decryption_version`；
    - `kek_version` 低于它的 DEK 不再用于加密：server / data-plane 改为创建新版本，不能创建时拒绝。
  - **持久性**：
    - 行永不删除（触发器拒绝 DELETE / TRUNCATE），随数据库备份（包装形态）；
    - 只在加密擦除（5.3）时随 KEK 一起作废。
  - **不可变字段**：
    - `tenant_id`、`purpose`、`version`、`alg`、`kcv`、`created_at`、`not_after` 不可修改；
    - `reserved` 只增；`retired_at` 只能由空变为非空；
    - `wrapped` / `kek_version` 只能经运维函数 `ops_dek_rewrap` 修改（AC14）；
    - `verified_kek_version` 只能经 `dek_mark_verified` 修改。
- AC4 DEK 缓存与失效：
  - **缓存**：
    - 解包后的 DEK 以 `KeyObject` 保存（L10）；
    - 键为 `(租户, purpose, 版本, sha256(wrapped))`，最长 1 小时，每进程至多 10,000 项；包装行被替换后不会命中旧缓存。
  - **刷新**：每个租户的当前版本、KEK 最低版本与租户状态每 60 秒刷新一次。
    - 租户非 `active` 即清除该租户的全部缓存项并拒绝加解密；
    - 发现更高版本即改用新版本。
  - **失效**：
    - 执行租户停用的 server 进程立即清除该租户缓存；其他进程在 60 秒内失效；
    - 进程退出（含规格 019 的致命退出）即清空。
  - **不外泄**：DEK 与派生密钥从不写日志、不序列化、不离开进程。
  - **KEK 名称**：只由已认证的租户上下文与列注册表中的系列构造（`guling-tenant-<小写 uuid>` / `guling-handles-<小写 uuid>`），从不取自数据库列或请求字段。
- AC5 OpenBao 策略增量（在规格 019 的策略上修改，逐条测试允许与拒绝）：

  | 主体 | 增加 / 修改 | 仍不允许（示例） |
  |---|---|---|
  | server | `transit/datakey/plaintext/guling-tenant-*`、`transit/decrypt/guling-tenant-*`、`transit/hmac/guling-tenant-*`（update）；保留规格 019 的 `transit/keys/+`，能力改为 `update`、`read`（带 `allowed_parameters` / `denied_parameters`），用于创建 `guling-tenant-<id>` 与 `guling-handles-<id>` 并读取元数据（设计 T001 O7 修订：不改为 `transit/keys/guling-*-*` 前缀通配） | **任何 `guling-handles-*` 的 `decrypt` / `datakey` / `hmac`**；`transit/encrypt/*`；`transit/rewrap/*`；`transit/datakey/wrapped/*` |
  | data-plane | `transit/decrypt/guling-tenant-*`；`transit/datakey/plaintext/guling-handles-*`、`transit/decrypt/guling-handles-*`；`transit/keys/guling-tenant-*`、`transit/keys/guling-handles-*`（read） | `guling-tenant-*` 的 `datakey`；`hmac`；`encrypt`；`rewrap` |
  | model-gateway、archiver | 无 | 任何 `guling-tenant-*` / `guling-handles-*` 操作 |
  | `guling-ops` | `transit/rewrap/guling-tenant-*`、`transit/rewrap/guling-handles-*`（update） | `decrypt`、`datakey`、`hmac` |
  | `guling-backfill`（一次性，AC8） | `transit/decrypt/guling-tenant-*`；`transit/keys/guling-tenant-*`（read）；`database/static-creds/guling-backfill` | 句柄主密钥；`guling-handles-*`；`datakey`；`hmac`；其他平台密钥 |

  测试必须包含：server 令牌请求 `transit/decrypt/guling-handles-<id>` 与 `transit/datakey/plaintext/guling-handles-<id>` 被拒（H1）。策略测试位于 `packages/secrets/test/openbao-policies.isolation.test.ts`（规格 019 的同名测试移到此处，落入 isolation 项目的 include）。
- AC6 读写路径与数据库授权：
  - **读写矩阵**：只有设计"加密列清单"中列出的服务读写对应密文列；隔离测试逐列断言允许与拒绝（在规格 019 授权矩阵上修订）。
  - **明文写入收回**：
    - 迁移 0019 收回全部服务角色对明文列的 INSERT / UPDATE（表级授权先收回再按列授予）；
    - 测试以每个服务角色尝试写入**非空**明文值，全部被拒；
    - 对明文列的 SELECT 保留到 0020，供回填窗口内读取存量行。
  - **可变列只写一次**（M7）：`sessions.title`、`approvals.answer`、`tool_writes.result`、`break_glass.review_note` 的每条写入路径都以"明文列与密文列都为空"为 `WHERE` 条件。
    - `PgToolWriteStore.transition` 的 `coalesce` 写法改为只在 `result` 与 `result_enc` 都为空且给出新结果时写入；
    - 存量行的可变列若已有明文，应用不再写入（保留明文，等待回填）。
    - 每条路径有测试。
  - **回填窗口内的读取**：
    - 服务启动时检测明文列是否存在；
    - 存在时读取规则为"密文列非空则解密（失败即错误，不改读明文），否则取明文列"；
    - 写入一律只写密文列。
  - **长度规则**：数据库对明文的内容约束随明文列删除。领域层承担每一条（设计"0020 丢失的约束"逐条列出对应的领域校验与测试），另加按 UTF-8 字节的上限检查。
- AC7 失败即拒绝（NFR-SEC-003）：
  - **Transit 拒绝、超时或不可达，且 DEK 缓存未命中时**：
    - 读取返回 503 `crypto-unavailable`；
    - 写入不执行；
    - 工具调用拒绝（原因 `crypto-unavailable`）；
    - 指令修改 503 且内容不变。
  - **会话**（M6）：
    - 新建会话与接受消息之前，先调用 `keyring.prepare`；失败即 503 `crypto-unavailable`，不启动会话、不把消息交给内核。
    - 本轮中某个事件加密或写入失败：server 取消该轮并把会话置为 `interrupted`（原因 `crypto-unavailable`），向客户端推送错误事件；事件绝不静默丢弃。
  - **完整性失败**（认证失败、KCV 不符、`alg` 不符或不受支持、句柄与原值的 HMAC 不符）：
    - 请求失败，返回 500 `crypto-integrity`；
    - 记 `level: alert` 的 `crypto.integrity-failed`，只含租户、表、列、行键与原因码。
  - **一律不做**：以明文写入、跳过加密、返回部分解密结果、解密失败后改读明文列。
  - **缓存命中期间 Transit 不可用**：受规格 019 的 `SECRETS_MAX_STALENESS` 上限约束，超过即进程退出（缓存随之清空）；封存即退出。
  - **审计写入失败**：`crypto.dek-created`、`data.reencrypted`、`crypto.dek-rewrapped`、`instructions.updated` 写入失败，即该次操作回滚。
- AC8 回填（存量明文 → 密文）：
  - **一次性身份（M3）**：
    - 数据库角色 `guling_backfill` 由迁移 0019 以 `NOLOGIN` 创建；`crypto:backfill prepare` 声明窗口（截止时间）后才改为 `LOGIN`，并加入 OpenBao 数据库引擎（静态角色，创建即轮换）。
    - AppRole `guling-backfill`：
      - 地址绑定回填容器；
      - `secret_id_ttl = 24h`，`secret_id_num_uses = 3`，`token_ttl = 1h`，`token_max_ttl = 24h`；
      - 引导文件权限 0400，任何失败即删除文件并销毁 `secret_id`；
      - `prepare --extend` 每次延长 24 小时并签发新 `secret_id`，累计不超过窗口开启后 7 天；到达上限后身份到期失效，须 `finish`（或有剩余行时 `abort`）后以新的 `prepare` 开启新窗口；
      - 窗口的开启、延长、关闭都为每个租户写审计 `crypto.backfill-window`。
    - `finish`（明文计数为 0 时）：
      - 把角色移出 `allowed_roles`、删除静态角色与 AppRole、删除策略；
      - `alter role guling_backfill nologin`；
      - 关闭窗口；
      - 删除 `pg_hba` 中该角色一行并重载。
    - 窗口外存在 `guling-backfill` AppRole 或可登录的 `guling_backfill` 时：冒烟失败，server 告警 `crypto.backfill-identity-outside-window`。
  - **句柄映射不由回填身份处理**（M2）：由 data-plane 容器内的一次性子命令在 data-plane 身份下完成（AC11）；`guling-backfill` 没有句柄主密钥，也没有句柄 KEK。
  - **只经专用函数**：每个加密列一个 `security definer` 函数 `backfill_<表>_<列>(行键…, 期望值的 SHA-256, 密文)`。
    - 除 `backfill_entity_handles_sealed` 只授予 `guling_dataplane`（只在窗口内，0020 删除）外，全部只授予 `guling_backfill`；四个服务角色都不能执行其余回填函数（隔离测试）。
    - 函数锁住该行后依次检查：
      1. 明文非空且密文为空，否则返回 `already`（不写）；
      2. `approvals` 与 `tool_writes` 的行须处于终态，否则返回 `not-terminal`（不写；0020 等这些行结束，M1 (b)）；
      3. `session_events` 的 `seq` 不大于该会话已有叶子的最大 `to_seq` 时返回 `covered`，除非事务级标记 `guling.backfill_allow_covered = 'on'`（docs 4）；
      4. 当前明文（`entity_handles` 为旧密文字节）的 SHA-256 等于调用方提供的值，否则返回 `changed`（不写，下一轮重读）；
      5. 密文头的 `dekVersion` 是该租户该系列**当前、未退役**的版本（L13）；
      6. 写密文、清空明文，返回 `done`。

      每行至多被写一次。
  - **`session_events` 的守护触发器**：只在回填函数设置的事务级标记下放行这一种更新，即只改 `payload` → 空、`payload_enc` 空 → 非空，其余列不变。
  - **写前自检**：回填进程对每个密文先解密，并与原文逐字节比对；句柄映射另以 HMAC 重算句柄（M1 (a)）。不符即中止。
  - **分批、审计与续跑**：
    - 按租户、按表、按主键键集分页（每批 ≤ 500 行）；每批一个事务；
    - 同事务经 `security definer` 函数 `backfill_audit` 写审计 `data.reencrypted`（表、列、行数、批次首末行键、各结果计数，不含内容）。回填身份对 `audit_events` 没有表级授权（L7）。审计失败即该批回滚；
    - 中断后重新运行，从剩余明文行继续。
  - **已被检查点覆盖的会话事件**：
    - 默认拒绝；
    - 只在 `NODE_ENV` 为 `development` 或 `test`、`GULING_ALLOW_COVERED_BACKFILL=1` 且 `--allow-covered --ticket <工单号>` 同时给出时处理（`NODE_ENV` 未设置视为生产，测试）；
    - 处理后列出需以 `pnpm audit:ack --session` 确认的会话。
  - **窗口内运行的服务**：只有 server 与 data-plane 运行，archiver 停止，直到 0020 执行（docs 4）。
  - **未结束的行**（docs 1）：
    - 回填照常处理其余行；仍有 `not-terminal` 行时以退出码 **3（`pending`）** 结束，按租户与表输出计数（不含内容）。系统保持 `legacy` 模式：server 与 data-plane 运行，archiver 停止。
    - 运维排空：待办由本人处理或按超时到期；未结束的写操作到达终态，或由既有清扫对账为 `unknown`（`unknown` 视为终态）。
    - 重新运行至退出码 0；`finish` 与迁移 0020 在任何明文行剩余时拒绝。
    - 生产手册：`prepare` 之前先以 `pnpm crypto:backfill status --pending`（按租户的未结束待办与写操作计数）查询并排空。
    - 本地 `pnpm stack:up`：退出码 3 时提示；T015 处理未结束的待办后重新运行至 0。
    - 测试：退出码 3、重新运行至 0、7 天上限。
- AC9 删除明文列与生产闸门：
  - **迁移 0020**：
    - 先以 `ops_crypto_plaintext_counts()` 检查全部明文列非空行数为 0，否则失败并列出计数；
    - 随后删除明文列；
    - 以"`NOT VALID` 的 `check (… is not null)` → `VALIDATE` → `SET NOT NULL` → 删除辅助约束"的顺序为 8 个必填密文列加非空约束；
    - 验证 0019 中以 `NOT VALID` 添加的约束；
    - `session_events` 的守护触发器恢复为拒绝一切 UPDATE；
    - 删除回填函数与 `guling_backfill`；
    - `analyze`。
  - **迁移工具**支持 `--to <版本>`。
  - **存量数据卷的顺序**（干净数据卷一次迁移到底）：
    1. 迁移至 0019；
    2. 只启动 server 与 data-plane（server 预建 DEK）；
    3. 回填（句柄映射先行）；
    4. 停止 server 与 data-plane；
    5. 迁移 0020；
    6. 启动全部服务。
  - **停机窗口**：0020 的停机时间与表大小成正比（计数扫描、验证约束、`analyze`）。T001 在合成大表上测量，运维文档如实给出估算。
  - **archiver 的严格闸门（M8）**：明文列仍存在（0020 未执行）时，archiver 默认拒绝启动（`archive.backfill-pending`，`level: fatal`，非零退出）。`GULING_ALLOW_PLAINTEXT_ARCHIVE=1` 与回填的 `--allow-covered` 只在 `NODE_ENV` **明确**为 `development` 或 `test` 时生效（并告警）；未设置或其他任何值都视为生产（测试 `archiver-config.test.ts`）。compose 中的 archiver 设置 `NODE_ENV=development`。规格 018 已先行加入同一规则的临时闸门。
- AC10 明文残留处置：
  - **运维文档规定的处置**：
    - 对相关表执行 `VACUUM FULL`（或 `pg_repack`）、`CHECKPOINT`、轮换 WAL；
    - 覆盖流复制备库、PITR 基础备份与归档 WAL、文件系统释放的块（依赖数据盘加密，或覆写空闲空间）、语句与慢查询日志；
    - 登记最后一份含明文的备份与 WAL 的到期日。在此之前，R12 只记为"新数据与在线数据已消除"。
  - **本地演练** `pnpm crypto:residue-drill`：
    1. 先对明文列 `SET STORAGE EXTERNAL`，经接口写入不可压缩的随机哨兵（≥ 4 KiB）；
    2. **阳性对照**：回填前在 `$PGDATA/base` 中能找到哨兵；
    3. 回填 → 0020 → `VACUUM FULL` + `CHECKPOINT` → `$PGDATA/base` 中哨兵出现 0 次；
    4. 报告 `pg_wal` 中的出现次数（如实记为待到期残留）；
    5. `pg_stats` 中不含哨兵。
- AC11 句柄映射：
  - **专用层级**：`entity_handles.sealed_enc` 以句柄 DEK 系列加密（`info = guling-handles-v1/seal`），行键为 `<句柄>:<命名空间>`；server 对句柄 KEK 没有解密能力（AC5）。
  - **每次解析**：data-plane 解密后重算 `HMAC 句柄 = HandleKeyring.handle(租户, 命名空间, 原值)`，与行中的句柄不等即拒绝（`crypto-integrity`，M1 (a)）。
  - **回填**：data-plane 容器内的一次性子命令（`node apps/data-plane/src/backfill-handles.ts`，data-plane 的 AppRole 与数据库角色）以 `LegacyHandleOpener`（旧方案解密）读出原值。重算句柄核对后，以句柄 DEK 重加密并经 `backfill_entity_handles_sealed` 写入。
  - **旧方案只在回填子命令中**：data-plane 主进程的 `HandleKeyring` 不再有 `seal` / `open`。窗口内主进程遇到尚未回填的映射，拒绝解析（`handle-unavailable`）。因此句柄映射在回填中最先处理（行数少，T001 测时长）。
  - **`LegacyHandleOpener` 与回填子命令的删除条件**：4.3c 的第一项任务删除它们。此后不再支持从 4.3b 之前的数据卷直接升级，须先经过 4.3b 版本。
  - **不变**：HMAC 句柄密钥、句柄值与主密钥指纹（测试：回填前后同一原值得同一句柄）。
- AC12 会话事件摘要 `guling-sessev-v2` 与检查点 `v: 2`（规格 018 修订）：
  - **行哈希** `sessionEventHash(tenantId, sessionId, row)`：
    - `payload_enc` 非空的行用 `SHA-256(canonicalJson(["guling-sessev-v2", tenantId, sessionId, seq, atMicros, type, payloadB64]))`；`payloadB64` 为存储密文字节的标准 base64（RFC 4648 §4，带填充、无换行）；
    - 明文行仍用 v1；
    - 段、叶子与根的规则不变。
  - **不需要密钥**：
    - archiver、`pnpm audit:verify --deep`、清理前的重算与校验工具都不需要任何密钥；
    - KEK 轮换、重新包装与删除 KEK 都不改变已存储的密文，历史检查点永远可复算；
    - 密文一经写入永不在原地重加密（`session_events` 只有回填这一次 UPDATE）。
  - **检查点 `v: 2`** 增加两个必填字段：
    - `keys`：此前检查点未记录的 DEK 版本（每个系列中版本号大于已记录最大值的行），每项 `{ alg, kcv, purpose, version }`；`kcv` 为完整 32 字节的 64 位小写十六进制（M9）；按 `purpose`、`version` 升序。租户的首个 v2 检查点记录当时已有的全部版本。
    - `resolved`：本期解决的 DEK 断点（docs 2）。
  - **DEK 核对**：archiver 每轮把 `tenant_data_keys` 与检查点已记录值、审计链中的 `crypto.dek-created` 比对，以下任一出现即在 `breaks` 中记录对应原因，状态为 `broken`，告警 `crypto.dek-mismatch`。断点的 `auditSeq`、去重、解决方式与 `history` 规则见设计"DEK 断点"。

    | 原因 | 情形 |
    |---|---|
    | `dek-mismatch` | 已记录值与当前行不符 |
    | `dek-missing` | 已记录的版本缺失 |
    | `dek-gap` | 版本号不连续 |
    | `dek-unaudited` | 新行没有一致的 `crypto.dek-created` 审计（M4） |
  - **数据库**：0019 为检查点表增加触发器，`v` 不得从 2 回到 1（L11）。
  - **校验工具**：
    - 接受 `v: 1`（无 `keys` / `resolved`）与 `v: 2`（两者必填、字段严格）；
    - 同一租户的 `v` 不得回退；
    - 包内各 v2 检查点记录的版本按系列严格递增且衔接；
    - `history` 按设计规则复核；
    - 摘要打印包内记录的全部 DEK 版本与 KCV。
  - **已知答案向量**：v2 行哈希与一个 v2 检查点正文，在 `packages/core` 与校验工具的测试中共同断言。
  - **约束（M9）**：会话范围取证包须等到有密钥承诺（committing）的密文格式 `ver = 2` 之后才能发布。AES-GCM 不承诺密钥，交出子密钥的一方可以构造在另一把密钥下也能通过认证的密文。已存储的值保持 `ver = 1`。
- AC13 指令哈希改租户 HMAC：
  - `instructions.updated` 审计载荷由 `{ sha256, bytes }` 改为 `{ hmacSha256, kekVersion, bytes }`；以 Transit `hmac/guling-tenant-<租户 id>/sha2-256` 对内容的 UTF-8 字节计算，在业务事务之前取得。
  - Transit 失败即修改被拒（503 `crypto-unavailable`），内容与审计都不变。
  - 已有审计行不改写。
  - 剩余风险见设计（L8）。
- AC14 KEK 轮换、重新包装与退役（M10）：
  - **`pnpm secrets:rotate tenant-kek --tenant <代码> [--purpose columns|handles]`**：Transit 新版本。此后新建的 DEK 以新 KEK 版本包装，旧 DEK 照常可解包。
  - **`pnpm crypto:rewrap --tenant <代码> | --all`**：
    - 运维令牌调用 Transit `rewrap`，以所有者连接经 `ops_dek_rewrap` 比较并替换 `wrapped` / `kek_version`；
    - 被替换的旧 `wrapped` 写入历史表 `tenant_data_key_wraps`；同事务审计 `crypto.dek-rewrapped`；
    - KCV 不变。
  - **核验**：
    - server（列）与 data-plane（句柄）的维护任务对 `verified_kek_version` 小于 `kek_version` 的行解包、核对 KCV，一致后经 `dek_mark_verified` 记录；
    - `pnpm crypto:verify-keys` 报告核验进度。
  - **`pnpm secrets:retire tenant-kek --tenant <代码> --purpose … --below <N>`**：
    - 有任何 `kek_version < N` 或 `verified_kek_version < N` 的行即拒绝；
    - 否则设置 `min_decryption_version = N`；
    - 运维文档要求退役前先做一次 OpenBao 快照。
  - **`pnpm crypto:rotate-dek --tenant <代码> [--purpose …]`**：以所有者函数 `ops_dek_retire_current` 退役当前版本；写入方随后创建新版本。
  - **server 被攻破后的处置手册**（运维文档）：KEK 轮换 → 重新包装 → 核验 → 退役旧 KEK 版本 → `crypto:rotate-dek`。手册如实写明：已泄露的 DEK 加密的历史数据不可补救。
  - 服务角色不能修改 `wrapped` / `kek_version` / `verified_kek_version`（隔离测试）。
- AC15 性能（NFR-PERF-002）：
  - **`pnpm bench:pep`**（默认与 `BENCH_SCENARIO=handles`）：DEK 缓存预热后 P95 仍 < 20 ms，且与同一机器上的 4.3a 基线相比增加 ≤ 2 ms。预留按事务一次，不在 PEP 判定内。
  - **单元基准**（新脚本 `pnpm bench:crypto`，`node e2e/bench/crypto.bench.ts`，与 `bench:pep` 相同的运行方式）：
    - 1 KiB 明文的加密与解密（含派生密钥缓存命中）各 P95 ≤ 50 µs；
    - 会话列表一页（≤ 100 行标题）解密 ≤ 5 ms。
  - 缓存未命中时一次 Transit 解包的耗时单独报告，不计入上述 P95。
- AC16 不泄露（NFR-SEC-002）：
  - DEK、派生密钥、Transit 返回的明文 DEK，在日志、审计、响应、错误与内核可见内容中出现 0 次；
  - 日志与告警不含明文列内容与密文字节；
  - OpenBao 审计设备中 `datakey` 的 `plaintext` 与 `hmac` 输入以 HMAC 形式记录（T001 核实，L4）；
  - 测试：`apps/server/test/leak.isolation.test.ts`。
- AC17 明文为零与冒烟（4.3b 完成标准）：
  - **隔离测试**以数据库所有者读取：
    - 迁移 0020 之后，R12 列的明文列不存在；
    - 经接口写入的合成哨兵，在全部密文列与 `pg_stats` 中出现 0 次；
    - 经接口读出为原文。
  - **冒烟 `envelopeCheck`**：
    - 真实会话的事件、标题、待办、写操作参数与理由在库中为密文，经接口读出为原文；
    - 两个 DEK 系列都有当前版本；
    - archiver `--once --cutoff now` 产生 `v: 2` 检查点，`keys` 含 KCV；
    - 校验工具通过；
    - 窗口外不存在回填身份。
  - **4.3b 之前的数据卷**（含明文与 v1 检查点）：
    - `pnpm stack:up` 完成回填（本地以确认标志与工单号）并迁移到 0020；
    - `pnpm stack:smoke` 通过；
    - 已有句柄可解析、指纹不变。

## 边界情况

- **多个副本同时创建 DEK**：以所观察到的版本加 1 插入，唯一约束保证只有一行；输掉的一方丢弃自己的明文 DEK。
- **进程持有退役版本的剩余额度**：60 秒内（或下一次预留返回空时）作废。在此之前，用旧版本加密仍在预算内且可正常解密。
- **server 长期停机**：data-plane 继续使用当前列 DEK，直到 100% 或第 90 天，之后 `tool_writes` 写入被拒。句柄 DEK 由 data-plane 自行维护，不受影响。
- **租户被停用**：60 秒内全部进程停止为该租户加解密；恢复为 `active` 后重新解包。
- **KEK 被删除（加密擦除，5.3）或 OpenBao 恢复到早于 KEK 创建的快照**：该租户的数据不可解密（`crypto-unavailable`），检查点与摘要照常可复算。运维文档要求新建租户、KEK 轮换与重新包装之后尽快快照。
- **数据库从被改动的备份恢复**：DEK 行与检查点记录不符，产生 `dek-*` 断点（KCV 的主要用途）。
- **可变列**：每列只写一次，能写数据库的人只能把它回滚为空（不能回滚为另一个旧值）。加密不提供新鲜度，状态变化由审计链记录。
- **密文长度泄露明文长度**：不做填充（已接受）。
- **回填中途业务改写了某行**：可变列只写一次，且存量行不被应用写入；期望值哈希防止并发改动；未结束的待办与写操作返回 `not-terminal`，等结束后再回填。
- **超长的会话事件**：新写入的载荷序列化后超过 1 MiB（UTF-8 字节）时，保留截断的前缀并加标记（设计"加密列清单"）。工具事件告警，其他事件警告。存量超过列约束上限的行，回填工具停止并报告。
- **非生产数据卷上已被 v1 叶子覆盖的行被回填**：确认后 archiver 继续出段。这些会话在 `--deep` 与清理前重算中仍报告差异（确认不消除差异），不能被清理。本地建议 `pnpm stack:reset`。

## 不做

- **执行加密擦除、租户下线**：5.3。本步只提供能力并测试；设计给出 5.3 的注意事项。
- **国密**（`alg = 2`、SM4 KEK、HMAC-SM3 / HKDF-SM3）：4.3c（ADR-0026）。本步只预留 `alg` 字节、DEK 行的 `alg` 与密钥包装端口。
- **会话范围的取证包**：须等待密钥承诺的 `ver = 2` 格式（AC12）。
- **DSH 运行时状态目录的加密**：4.6（剩余风险）。
- **加密 `audit_events`、`instruction_texts`、归档对象**：前两者设计上不含 L3（指令文本为 L1）；归档对象最高 L2，保持无密钥离线可校验。
- **确定性加密、盲索引、按加密列检索或排序**。
- **DEK 轮换后重加密历史数据**：密文永不重加密，泄露的 DEK 不可补救。
- **密文填充以隐藏长度**。
