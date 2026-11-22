---
status: accepted
date: 2026-11-15
related: [REQ-OPS-004, REQ-AUD-003, NFR-SEC-005, NFR-CMP-001, ADR-0016, ADR-0019, ADR-0023, ADR-0024, ADR-0026]
amends: [ADR-0023, ADR-0019, ADR-0024]
---

# ADR-0025 列级信封加密：每租户一个 Transit KEK、版本化的租户 DEK、绑定租户 / 表 / 列 / 行与密文头的附加数据，会话事件摘要改对密文计算

## 背景

R12：L3 自由文本在数据库中明文存储，涉及以下列：

- `sessions.title`、`session_events.payload`；
- `approvals` 的 `title` / `question` / `options` / `answer`；
- `tool_writes` 的 `args` / `result`；
- 步骤 4.2 的 `space_grants.reason`、`break_glass.reason`、`break_glass.review_note`。

REQ-OPS-004 要求"按租户信封加密"。

已有前提：

- ADR-0024（4.3a）：OpenBao 生产形态、按服务 AppRole、Transit，且已为每个租户创建 `guling-tenant-<id>`（aes256-gcm96，不可导出）。
- ADR-0019：句柄映射已在应用层 AES-256-GCM 加密，密钥由主密钥派生。
- ADR-0023 / 规格 018：archiver 对 `session_events` 每行计算 `guling-sessev-v1` 行哈希，输入含 `payload::text` 原文。
- 进展日志：审计中的指令哈希改为租户密钥 HMAC。

本 ADR 定方向与格式，细节随步骤 4.3b 的规格（020）设计；国密算法见 ADR-0026。

## 决策驱动因素

- 数据库、数据库备份与数据库数据盘拿到的是密文；解密只发生在需要它的服务进程里。DSH 运行时状态目录不在本 ADR 范围内（剩余风险，步骤 4.6）。
- 密文不能在租户、表、列、行之间挪用，也不能篡改密文头（调换或改动即解密失败）。
- 密钥可轮换：KEK 轮换不重写数据；DEK 轮换只影响新写入。
- 摘要、检查点与取证校验不需要解密能力；归档与清理不因加密改变语义。
- 工具调用热路径只增加微秒级的本地对称运算，不增加 OpenBao 往返。

## 考虑过的方案

### 密钥层级

1. **直接用 Transit 逐值加解密**：每条事件、每次列表都要往返。被否决。
2. **单一 Transit 密钥 + 按租户派生**：无法按租户删除（加密擦除）或按租户授权。被否决。
3. **每租户 Transit KEK + 每租户版本化 DEK（选定）**：DEK 由 Transit 生成并以 KEK 包装后存库；进程按需解包、在内存缓存；KEK 轮换后以 `rewrap` 重新包装（数据不动）；租户下线时删除 KEK 即加密擦除（随 5.3）。每租户两个系列：
   - `columns`：KEK `guling-tenant-<id>`，用于 R12 的业务列；
   - `handles`：专用 KEK `guling-handles-<id>`（aes256-gcm96、不可导出、`deletion_allowed=false`）与独立的句柄 DEK 系列，只用于句柄映射 `entity_handles.sealed`；只有 data-plane 能对它 `datakey` / `decrypt` 并创建该系列 DEK，server 没有任何能力（只能创建 KEK 本身）。
   - 加密擦除删除两个 KEK。
4. **数据库 `pgcrypto` 或透明数据加密**：密钥要交给数据库。被否决（数据盘加密仍是生产基线）。

### DEK 的存储与生命周期

- **表 `tenant_data_keys`**（迁移 0019）：
  - 列：`tenant_id`、`purpose`（`columns` / `handles`）、`version`、`alg`、`wrapped`、`kek_version`、`verified_kek_version`、`kcv`、`reserved`、`created_at`、`not_after`、`retired_at`；
  - 主键 `(tenant_id, purpose, version)`；RLS；限制性 RLS 策略使 server（`guling_app`）与回填身份（`guling_backfill`）看不到 `handles` 行；
  - `wrapped` 须符合完整的 Transit 格式 `vault:v<N>:<base64>`（CHECK）；
  - 守护触发器：不可变字段、`reserved` 只增、拒绝 DELETE / TRUNCATE；插入触发器要求版本连续（小于等于现有最大值的插入交给 `on conflict do nothing`），强制 `created_at = now()`、`not_after = created_at + 90 天`。
- **持久化先于使用**：
  1. 新版本由写入方以 `transit/datakey/plaintext/<KEK>` 生成（`columns` 由 server，`handles` 由 data-plane）；
  2. 只经 `security definer` 函数 `dek_insert` 在**单独提交的事务**中插入（以所观察到的版本加 1 为条件，`on conflict do nothing`），该函数在同一事务写入审计 `crypto.dek-created`（版本、`alg`、KEK 版本、KCV），审计失败即不创建；再读回；
  3. 并发创建时以读回的行为准，丢弃自己生成的那份；
  4. DEK 在其行提交之前绝不用于加密。
  - 服务角色对 `tenant_data_keys` 没有直接 INSERT；`audit_events` 的守护触发器拒绝服务角色直接写入 `crypto.*` 与 `data.reencrypted`，因此检查点的 `dek-unaudited` 能发现绕过函数插入的行。
  - 行永不删除，只在加密擦除时随 KEK 一起作废；随数据库备份（包装形态）。
- **当前版本**：新版本插入即成为当前版本；插入触发器把更低版本的 `retired_at` 置为当前时间，当前版本即唯一 `retired_at` 为空的版本。
- **`alg` 存在 DEK 行中**：密文头中的 `alg` 必须等于 DEK 行的 `alg`，否则拒绝解密（防止算法降级与混用）。
- **密钥校验值（KCV）**：完整 32 字节，`HKDF-SHA256(DEK, salt = 32 个零字节, info = "guling-dek-v1/kcv")`，创建时写入。
  - 解包后先比对 KCV，不符即拒绝；
  - 主要用途是发现数据库所有者替换包装行或从被改动的备份恢复；
  - 检查点 `v: 2` 记录 DEK 版本与 KCV（见对 ADR-0023 的修订）。
- **缓存与 60 秒规则**：
  - 解包后的 DEK 按 `(tenant_id, purpose, version, sha256(wrapped))` 缓存，最长 1 小时：包装行被替换时不会命中旧缓存；每进程至多 10,000 项；
  - 每个进程对每个租户、每个 DEK 系列每 60 秒刷新一次当前版本、KEK 最低解密版本与租户状态；租户非 `active` 即清除该租户全部缓存项并拒绝加解密；发现更高版本即改用新版本并作废旧额度；
  - 执行停用的 server 进程立即清除，其他进程最迟 60 秒失效；
  - 进程退出（含 ADR-0024 的致命退出）即清空；OpenBao 不可达时另受 ADR-0024 的 `SECRETS_MAX_STALENESS`（30–900 秒）约束，超过即退出并清空。
- **KEK 名称**：Transit 密钥名一律由已认证的租户上下文构造（`guling-tenant-<上下文中的租户 id>` / `guling-handles-<…>`），从不取自任何数据库列或请求字段。
- **重新包装与 KEK 退役**：
  - `wrapped` / `kek_version` 只经所有者函数 `ops_dek_rewrap` 修改（比较并替换、旧包装写入历史表 `tenant_data_key_wraps`、同事务审计 `crypto.dek-rewrapped`）；运维令牌只有两类 KEK 的 `rewrap`；服务角色对这两列没有 UPDATE 权限；
  - 服务以新 KEK 版本解包并核对 KCV 后经 `dek_mark_verified` 记录 `verified_kek_version`；
  - KEK 退役（`min_decryption_version`）只在全部行已重新包装并核验后允许，且须先快照；
  - 密钥环不用 `kek_version` 低于 KEK 最低解密版本的 DEK 加密；
  - 运维文档规定 server 被攻破后的处置：KEK 轮换 → 重新包装 → 核验 → 退役 → 新 DEK 版本。
- **使用预算（按次数）**：每个 DEK 版本最多 2^30 次加密（随机 96 位 nonce，碰撞概率约 2^-33），另有 90 天时限（`not_after`）。
  - `prepare(租户, n)` 在业务事务之前一次预留整个事务所需的额度：预留只经 `security definer` 函数 `dek_reserve(系列, 版本, 次数)`，在独立短事务中执行、从不加入业务事务，按 4,096 次的额度块；事务内的加密同步、无 I/O；额度不足即回滚并在事务外重试；
  - `dek_reserve` 对已退役、已过 `not_after` 或超出预算的版本返回空：返回空即刷新并以最新版本重试一次，退役版本只刷新、不创建；每次加密前本地检查 `not_after`；
  - **提前创建下一版本**：server 的维护任务（覆盖全部租户，含已停用租户，供回填使用）在当前版本预留达到预算的 80% 或启用满 80 天时创建下一版本；一天内新建版本过多即告警；
  - data-plane 从不创建 `columns` DEK：没有可用版本时，data-plane 的写入在认领之前即被拒绝（503 `crypto-unavailable`，告警）；server 在同样情况下同步创建；
  - 进程退出与版本切换时未用完的额度作废（只会少用，不会超额）。
- **解密权限**：
  - server：`columns` 系列的 `datakey/plaintext` 与 `decrypt`，以及 `hmac`（指令哈希）；对任何 `guling-handles-*` 没有 `decrypt` / `datakey` / `hmac`；
  - data-plane：`columns` 系列的 `decrypt`（工具写操作的参数与结果），`handles` 系列的 `datakey/plaintext` 与 `decrypt`；
  - 运维：两类 KEK 的 `rewrap`；
  - 回填窗口内的一次性身份 `guling-backfill`：只有 `transit/decrypt/guling-tenant-*` 与该 KEK 的元数据读取，**没有句柄主密钥与句柄 KEK**；
  - archiver 没有任何解密权限。

### 算法与格式

- **AES-256-GCM**，12 字节随机 nonce。
- **派生**：DEK 从不直接使用，一律以 HKDF-SHA256（salt 为 32 个零字节）派生：
  - KCV：`info = "guling-dek-v1/kcv"`；
  - 按租户的列（`space_grants.reason`）：`info = "guling-col-v1/tenant"`；
  - 按会话的列：`info = "guling-col-v1/session/<会话 id>"`，范围为 `sessions.title`、`session_events.payload`、`approvals` 四列、`tool_writes` 两列（会话取自该待办**已存储**的 `approvals.session_id`，与工具上下文不符即拒绝）、`break_glass` 两列；
  - 句柄映射：`info = "guling-handles-v1/seal"`（句柄 DEK 系列）。

  每个实际加密密钥下的次数远低于预算（预算仍按 DEK 计数，保守）。
- **密钥承诺**：AES-GCM 不承诺密钥。会话范围的取证包（只交出会话子密钥）须等到有密钥承诺的密文格式 `ver = 2` 之后才能发布；已存储的值保持 `ver = 1`。
- **密文格式**：`ver(1) ‖ alg(1) ‖ dekVersion(u32 大端) ‖ nonce(12) ‖ 密文 ‖ tag(16)`。
  - `ver` = 1；`alg` 1 = AES-256-GCM，2 = SM4-CTR + HMAC-SM3（ADR-0026，tag 32 字节）。
  - 固定开销：alg 1 为 34 字节，alg 2 为 50 字节。
  - 每列以 `check (octet_length(<列>_enc) between 34 and 50 + <该列明文上限字节>)` 约束（`alg 1` 与 `alg 2` 共用，4.3c 不改约束）；明文上限沿用现有列的长度约束，按 UTF-8 最坏情况折算，规格 020 逐列列出。
  - 新写入的会话事件载荷上限 1 MiB（超出以占位载荷 `{ truncated, bytes, prefix }` 代替并告警），约束上限 16 MiB 以容纳存量。
- **附加数据（长度前缀）**：`header(6 字节：ver、alg、dekVersion)` 后接以下字段，每个字段为 `u16 大端长度 ‖ UTF-8 字节`：
  - 域字符串 `"guling-col-v1"`；
  - 依次为租户 id、表名、列名（逻辑名，即明文列名，不是 `_enc`）、行键。
  - 规范形式：租户 id 与 uuid 行键一律为小写带连字符的规范文本；复合行键按固定顺序以 `:` 连接，数字为不带前导零的十进制；句柄映射的行键为 `<句柄>:<命名空间>`。

  密文头因此被认证：改动 `alg` 或 `dekVersion` 即失败。
- **行键由应用在插入前生成**：
  - 附加数据需要行键，因此所有加密列所在的行，其主键由应用以 `crypto.randomUUID()` 生成（v4，与现有代码一致）；`sessions`、`space_grants`、`break_glass` 的 `id` 去掉数据库默认值；
  - `session_events` 的 `seq` 由应用按会话分配（`EventLog` 已按会话串行；规格 018 的触发器仍校验 `seq = max + 1`）；冲突时重读最大值并**重新加密**（新 nonce）后重试，至多 3 次。
  - 测试断言插入语句显式给出主键。
- **被否决**：
  - 确定性加密或盲索引以支持检索——没有按这些列检索的需求，且泄露相等关系；
  - 按行 DEK；
  - 以 `\0` 分隔的附加数据——字段内含 `\0` 时有歧义。

### 可变列只写一次（如实记录）

附加数据绑定租户、表、列与行，但不绑定"第几次写入"，加密本身不提供新鲜度。因此可变列（`approvals.answer`、`tool_writes.result`、`break_glass.review_note`、`sessions.title`）**只写一次**：每条写入路径以明文与密文都为空为条件。能写数据库的人（所有者、或被攻破且对该列有写权限的服务角色）只能把它回滚为空，不能回滚为某个旧密文。

- 状态变化由审计链记录（ADR-0016），可借此发现不一致。
- 不另加版本计数器：会把每次更新变成"读—校验—写"，而攻击者若有写权限也能同时改计数器。

### 列的读写矩阵

| 列 | 写入者 | 读取者 | 说明 |
|---|---|---|---|
| `sessions.title` | server | server | |
| `session_events.payload` | server | server | archiver 只对密文计算摘要 |
| `approvals.title / question / options` | server（`ask_user` 经 data-plane 转调 server） | server | data-plane 不读（ADR-0024 列级授权） |
| `approvals.answer` | server | server | |
| `tool_writes.args` | data-plane | data-plane（执行）、server（审批界面） | |
| `tool_writes.result` | data-plane | server（显示）、data-plane | |
| `space_grants.reason` | server | server | |
| `break_glass.reason / review_note` | server | server | |
| `entity_handles.sealed` | data-plane | data-plane | 句柄 DEK 系列，server 不可解 |

### 会话事件摘要（规格 018 的行哈希）

1. **继续对明文计算**：archiver 与校验方都需要解密能力；加密擦除后无法复算。被否决。
2. **对存储的密文字节计算（选定，`guling-sessev-v2`）**：行哈希输入为 `["guling-sessev-v2", tenantId, sessionId, seq, atMicros, type, base64(payload_enc)]`。
   - base64 为 RFC 4648 标准字母表、带填充、无换行（SQL 中计算须去掉 `encode` 插入的换行）；
   - archiver 与外部校验不需要任何密钥；
   - KEK 轮换与 DEK 退役不改变已存储的密文，历史检查点永远可复算。
   - 约束：密文一经写入永不在原地重加密。

### 回填（存量明文 → 密文）与 4.5 的关系

回填是一次性批处理，加固要求如下：

- **只经专用函数**：每个加密列一个 `backfill_<表>_<列>(行键…, 期望值的 SHA-256, 密文)`，共 12 个，`security definer`，返回 `done` / `already` / `changed` / `not-terminal` / `covered` / `missing`。
  - `backfill_entity_handles_sealed` 只在窗口内授予 `guling_dataplane`，其余只授予一次性角色 `guling_backfill`；隔离测试断言四个服务角色都不能执行业务列回填函数。
  - 函数在锁住该行后校验：明文列非空、密文列为空；当前明文的 SHA-256 等于调用方提供的值（防止并发改写；`entity_handles` 为旧密文字节的 SHA-256）；待办与写操作已结束（否则 `not-terminal`）；会话事件未被检查点叶子覆盖（否则 `covered`）；密文以当前 DEK 版本加密。然后写密文、清空明文，每行只写一次。

  任何其他 UPDATE 路径不开放。`session_events` 的守护触发器只在函数设置的事务级标记下放行这一种更新。
- **句柄映射**：在 data-plane 身份下以一次性子命令重加密（旧方案的解密只存在于该子命令，4.3c 第一项任务删除）；每行先以 HMAC 句柄密钥重算句柄并比对，不符即中止。
- **一次性回填身份**：
  - 数据库角色 `guling_backfill` 常态为 `NOLOGIN`，只在已声明的窗口内可登录：`crypto:backfill prepare --until --ticket` 由所有者函数 `ops_backfill_window` 记录窗口（截止 ≤ 24 小时后），同时把该角色的 `VALID UNTIL` 设为截止时间，由数据库本身强制窗口；`extend` 每次延长 24 小时（`VALID UNTIL` 随之更新）、上限为开启后 7 天；关闭时 `VALID UNTIL` 移到过去；开启、延长、关闭都为每个租户写审计；
  - `pg_hba` 只在窗口内有它的一行（只允许 172.30.10.16）；
  - 同时有一次性 AppRole `guling-backfill`（地址绑定回填容器；`secret_id` 24 小时、3 次，令牌最长 24 小时）；引导文件 0400、失败即删除；
  - 口令由 OpenBao 静态角色提供；AppRole、静态角色与策略由 `prepare` 建立、`finish` / `abort` 删除（生产在根令牌仪式中执行）；
  - 窗口外存在可登录的角色、`pg_hba` 行或 AppRole 即告警（server），冒烟失败；
  - 迁移 0020 删除回填函数、窗口表与数据库角色；若同一集群的其他数据库仍持有该角色的权限，则保留为 `NOLOGIN` 并告警。
- **写前自检**：应用在提交前先解密自己生成的密文并与原文逐字节比对，不符即中止整次运行。
- **分批与审计**：按主键键集分页、可中断续跑；每批经限定的函数 `backfill_audit` 写一条审计 `data.reencrypted`（表、列、行数、批次范围与结果计数，不含内容），审计失败即该批回滚。
- **未结束的待办与写操作**：不回填；回填以退出码 3 结束并保持回填窗口，排空后重跑。
- **删除明文列**：
  - 迁移 0019 收回服务角色对明文列的全部写权限（读权限留到 0020）；服务启动时检测明文列是否存在（`legacy` 模式双读）；
  - 成对约束：全部列在 0019 以 `NOT VALID` 加 `check (<列> is null or <列>_enc is null)`（至多一个非空）；必填列密文的存在由 0020 的 `NOT VALID` → `VALIDATE` → `SET NOT NULL` 保证；成对约束随明文列删除；
  - 0020 以 `ops_crypto_plaintext_counts()` 为零为前提（否则整体失败），并须在停止 server、data-plane、archiver 后执行；迁移工具有 `--to <版本>`。
- **明文残留**：清空明文列并不立即抹除明文。
  - 死元组在 `VACUUM` 之前仍在数据文件中；
  - WAL 与归档 WAL 中有原文；
  - 回填前的数据库备份含原文。

  处置程序（运维文档）：
  1. 回填完成后对相关表执行 `VACUUM FULL`（或 `pg_repack`，避免长时间锁表）；
  2. 轮换 WAL 并让早于回填的归档 WAL 与备份按保留期到期销毁，记录最后一份含明文备份的到期日；
  3. 在此之前，R12 只能算"新数据已消除"。
- **硬性闸门**：生产环境启用 4.5 的 archiver 之前，4.3b 的回填必须已完成并经上一条检查。这样 v1 行哈希没有生产历史，回填不会改变任何已被生产检查点覆盖的行。
  - 实现：明文列存在时，archiver 只在 `NODE_ENV` 明确为 development / test 且 `GULING_ALLOW_PLAINTEXT_ARCHIVE=1` 时启动，否则以 `level: fatal` 拒绝（`archive.backfill-pending`）；`NODE_ENV` 未设置视为生产；compose 的 archiver 设 `NODE_ENV=development`。
  - 回填窗口内只运行 server 与 data-plane。
- **仅非生产数据卷的例外**：已被 v1 检查点覆盖的会话事件只在 `NODE_ENV` 为 development / test、`GULING_ALLOW_COVERED_BACKFILL=1` 与 `--allow-covered --ticket` 下回填（回填函数自身也拒绝无标记的已覆盖行），之后以一次性、带工单号的会话确认（规格 018 的 `audit:ack --session`）重置水位；生产不提供这条路径。
- **剩余风险**（窗口内）：回填身份可以为其处理的行写入任意内容的合法密文，并可解包全部租户的**列** DEK；放行已覆盖行的事务级标记 `guling.backfill_allow_covered` 由客户端设置，持有回填凭据者都能设置（[11 风险](../arc42/11-risks.md) R12）。

### 其他

- **审计链 `audit_events`**：不加密（设计上不含 L3；ADR-0016）。
- **解密失败**：绝不改读明文列；列表中任一行失败即整个请求失败（503 `crypto-unavailable` 或 500 `crypto-integrity`）。
- **指令哈希**：改为 Transit `hmac`（租户 KEK 自带的 HMAC 密钥，低频）；审计载荷为 `{ hmacSha256, kekVersion, bytes }`，HMAC 在业务事务之前取得，失败即拒绝修改。
- **句柄映射 `entity_handles.sealed`**：
  - 改用句柄 DEK 系列（专用 KEK `guling-handles-<id>`，见"密钥层级"），不是租户列 DEK；行键为句柄与命名空间；server 不可解；
  - 存量行在 data-plane 身份下经 `backfill_entity_handles_sealed` 重加密（映射不进摘要，可原地重写）；
  - HMAC 句柄密钥不变（ADR-0019）；每次解析与回填自检都重算 HMAC 句柄，不符即拒绝。
- **归档对象**：仍不加密（最高 L2，保持无密钥离线可校验），依赖生产数据盘加密。

## 决策

选择以下方案（国密模式见 ADR-0026）：

- 每租户 Transit KEK（列与句柄各一个）+ 持久化先于使用的版本化租户 DEK（`alg`、32 字节 KCV、按次数预算），经 `dek_insert` 创建并同事务审计；
- AES-256-GCM，DEK 只经 HKDF 派生使用（按租户、按会话、句柄映射）；
- 认证密文头、长度前缀的附加数据，绑定租户 / 表 / 列 / 应用生成的行键；可变列只写一次；
- `guling-sessev-v2` 对密文计算；检查点 `v: 2` 记录 DEK；
- 回填加固（一次性身份、窗口由数据库强制），并作为生产 4.5 的硬性闸门。

## 后果

- 正面：消除 R12（数据库、数据库备份与数据库数据盘中 L3 自由文本为密文）；租户可加密擦除；摘要与取证不需要密钥；包装行被替换可发现。
- 负面 / 代价：
  - 加密列不能在 SQL 中检索或排序；会话列表与时间线在 server 端解密（每页一次 DEK 缓存命中）。
  - 回填 `session_events` 是长时间批处理。
  - 生产 4.5 的启用被 4.3b 阻塞。
  - 解密能力仍在 server 与 data-plane 进程中：被远程代码执行者可借 Transit 解包全部租户的列 DEK（策略按服务、不按租户）——与 ADR-0024 的 R18 剩余同类。
  - 主键必须由应用生成，现有依赖数据库默认值的插入要改。
  - **泄露的 DEK 无法补救**：由于密文永不重加密，某个 DEK 版本泄露后，以它加密的全部历史数据永久可被解开；新版本只能限制此后的暴露。
  - **密钥丢失即数据丢失**：OpenBao 快照早于租户创建或 KEK 轮换时，恢复后无法解包。
  - **密文长度泄露明文长度**。
  - **加密擦除需要根令牌仪式**（5.3）：租户 KEK 为 `deletion_allowed=false`，运维策略不能修改该配置，删除 KEK 须在仪式中以 `generate-root` 取得的根令牌执行。
  - 可变列只写一次：有写权限者仍能把它回滚为空（见上）。
  - 回填窗口内的一次性身份可解包全部租户的列 DEK（见"回填"的剩余风险）。
  - DSH 运行时状态目录仍为明文（剩余风险，4.6）。
- 不变：RLS、仓储层、审计链格式。

## 对既有 ADR 的修订（已于 2026-11-15 写入被修订的 ADR 的补充章节）

- **ADR-0023**：
  - 会话事件行哈希增加版本 `guling-sessev-v2`：输入为存储的密文字节（base64，RFC 4648 标准字母表、带填充、无换行），用于加密后写入的行；v1 只用于加密前的行。
  - 检查点规范文本 `v: 2`：
    - `keys`：版本号大于此前任一检查点已记录最大版本的全部 DEK 行（首个 v2 检查点记录全部），每项 `{ alg, kcv, purpose, version }`，KCV 为 64 位十六进制；另有必填的 `resolved`；
    - archiver 每轮把 DEK 表与已记录值核对，不符、缺失、不连续、无对应 `crypto.dek-created` 分别记 `breaks` 原因 `dek-mismatch` / `dek-missing` / `dek-gap` / `dek-unaudited`，按 `(purpose, version, reason)` 去重；以"恢复"或所有者的 `dek` 类确认（重新确立基线）解决，并记入签名正文；
    - 数据库触发器禁止 `v` 从 2 回到 1；校验工具接受 v1 与 v2，`v` 不得回退。
  - 4.5 的 archiver 在生产启用前，4.3b 回填须已完成（archiver 的明文闸门）；`audit:ack --session` 用于回填的路径只在非生产数据卷提供。
- **ADR-0019**：
  - 映射表 `sealed` 改由每租户的句柄 DEK 系列加密（专用 KEK `guling-handles-<id>`，只有 data-plane 能用），存量行在 data-plane 身份下以一次性子命令重加密；
  - HKDF 派生的映射加密密钥退役（旧方案的解密只存在于该子命令，4.3c 删除）；HMAC 句柄密钥不变，每次解析与回填自检都重算 HMAC 句柄。
- **ADR-0024**：
  - 策略矩阵：
    - server 增加 `transit/datakey/plaintext|decrypt|hmac/guling-tenant-*`；**保留** `transit/keys/+`，能力改为 `["update", "read"]`（带规格 019 的 `allowed_parameters` / `denied_parameters`），用于创建 `guling-tenant-<id>` 与 `guling-handles-<id>` 并读取元数据；不得为 server 加任何 `transit/keys/guling-*-*` 前缀通配（规格 020 T001 O7：更具体的通配会遮住 `+` 的创建；带 `update` 的前缀通配又会压过 `/rotate` 等拒绝）；
    - data-plane 增加 `transit/decrypt/guling-tenant-*`、`transit/datakey/plaintext|decrypt/guling-handles-*` 与两类 KEK 的元数据读取（只有 `read`）；
    - `guling-ops` 增加两类 KEK 的 `rewrap`；
    - 新增一次性 AppRole `guling-backfill`（`transit/decrypt/guling-tenant-*`、`transit/keys/guling-tenant-*` 读取、`database/static-creds/guling-backfill`）。
  - 引导为每个租户另建 `guling-handles-<id>`。
  - 数据库：一次性角色 `guling_backfill`（常态 `NOLOGIN`、窗口外 `VALID UNTIL` 在过去）及其列级授权；`pg_auth_members` 基线在窗口内多一行（`guling_bao` 对它的 `ADMIN OPTION`）；`pg_hba` 只在窗口内有它的一行；`guling_dataplane` 在窗口内可执行句柄回填函数与 `backfill_audit`。
  - 文件后端只在 `NODE_ENV` 明确为 development / test 时可用（未设置视为生产）。

## 验证方式

- 4.3b 规格的测试：
  - **加解密与附加数据**：换租户、表、列、行，改密文头 `alg` / `dekVersion` 即失败；密文 `alg` 与 DEK 行 `alg` 不符即拒绝；
  - **DEK 生命周期**：KCV 不符即拒绝；并发创建 DEK 只得一行；预算预留跨预算即滚动版本；
  - **明文为零**：库中 L3 列明文 0 处（隔离测试以所有者读取）；
  - **轮换与摘要**：KEK 轮换与 `rewrap` 后可读；`guling-sessev-v2` 已知答案向量与校验工具一致；加密擦除后摘要仍可复算；
  - **回填**：中断续跑；并发改写时函数拒绝；回填前后自检；删除明文列的迁移在仍有明文时失败；
  - **行键**：插入语句显式给出主键。
  - **权限**：四个服务角色不能执行回填函数；服务角色不能更新 `wrapped` / `kek_version`；
  - **生命周期**：租户停用后缓存的 DEK 立即不可用；预算 80% 或第 80 天时下一版本已存在；无可用版本时 data-plane 写入被拒；KEK 名称不受数据库内容影响（篡改列值不改变所用密钥）；
  - **残留处置**：回填后 `VACUUM FULL` 的运维步骤在本地演练并记录。
- 冒烟：真实会话的事件在库中为密文、经接口读出为原文。

## 修订记录

- 2026-11-15 初稿（proposed）。
- 2026-11-15 按安全审查与文档审查修订：
  - **行键与读写**：行键由应用在插入前生成；逐列读写矩阵。
  - **密文格式**：密文长度与列约束；密文头进入附加数据；长度前缀的附加数据；`alg` 存于 DEK 行。
  - **DEK**：持久化先于使用与唯一约束；缓存键含包装值哈希；按次数的预算；会话子密钥；KCV 与检查点记录。
  - **回填**：加固（H4）并作为生产 4.5 的硬性闸门。
  - 对 ADR-0023 / 0019 的修订文本。
- 2026-11-15 按复审修订（仍为 proposed）：
  - **回填**：回填函数只授予一次性角色 `guling_backfill`，随明文列删除一起撤销；服务角色不能执行的测试；明文残留（死元组、WAL、旧备份）的处置程序。
  - **密钥使用**：可变列回滚限制；重新包装只由运维执行；租户停用与擦除时缓存失效；KEK 名称只由认证上下文构造；附加数据的规范形式；server 提前创建下一 DEK 版本，data-plane 无可用版本即拒绝。
  - **后果**：会话范围取证包只交出会话子密钥；泄露的 DEK 不可补救；加密擦除需要根令牌仪式。
- 2026-11-15 按规格 020（[spec](../../../specs/020-envelope-encryption/spec.md) / [design](../../../specs/020-envelope-encryption/design.md)）起草时的修订：DEK 版本与"提前创建"、额度块 4,096、DEK 创建的审计、缓存失效、附加数据的域字符串、会话子密钥的范围、行键（v4）、列约束、解密权限、回填身份、删除明文列、硬性闸门的实现、检查点 `keys`、`guling-sessev-v2` 的 base64、指令哈希、重新包装、新增后果。修订文本已于接受时并入正文。
- 2026-11-15 按规格 020 的文档审查与安全审查修订（与上一条冲突处以本条为准）：句柄映射的专用层级（`guling-handles-<id>` 与句柄 DEK 系列）、HKDF 派生、32 字节 KCV、检查点 `v: 2`、密钥承诺、额度与事务、KEK 退役与重新包装、可变列只写一次、一次性回填身份、闸门默认严格、范围、补遗（守护触发器、解密失败不改读明文、`tool_writes` 的会话来源、回填函数改名、成对约束、60 秒规则）、对 ADR-0024 的修订、句柄格式的数字、撤回、DEK 创建的审计（N1）、未结束的待办与写操作。修订文本已于接受时并入正文。
- 2026-11-15 步骤 4.3b 实现后的审查修订：上述两条修订文本并入正文（句柄映射使用独立的句柄 KEK / DEK 系列，不是租户列 DEK）；对 ADR-0024 的策略修订按规格 020 T001 O7 更正为 server 保留 `transit/keys/+`（带 `allowed_parameters`），不改为 `transit/keys/guling-*-*` 前缀通配；`wrapped` 的完整格式 CHECK；回填角色的 `VALID UNTIL` 由窗口函数设置；0020 在角色仍被其他数据库引用时保留 `NOLOGIN` 并告警；放行已覆盖行的标记由客户端设置的剩余风险。对 ADR-0019 / 0023 / 0024 的修订已写入各 ADR 的补充章节。

## 补充（2026-11-22，ADR-0026，步骤 4.3c 第一部分）

按 ADR-0026（规格 021，迁移 0032）：密文 `alg = 2` = SM4-CTR + HMAC-SM3；DEK 派生（含 KCV）按 DEK 行 `alg` 选择 HKDF-SHA256 或 HKDF-SM3；`alg = 2` 的 DEK 经 `CryptoProvider`（软件 SM4 KEK `SoftSmProvider` 或将来的密码机）包装，前缀 `smkek:v<N>:` / `hsm:<适配器>:v<N>:`；`dek_insert` 按平台套件限制 `alg`；国密模式下指令 HMAC 为 HMAC-SM3，密钥独立于列 KEK、只给 server。软件 KEK 须显式闸门 `GULING_ALLOW_SOFT_SM_KEK=1`（生产另需 `GULING_ACCEPT_SOFT_SM_KEK_RISK=1`），相对 Transit 的四项能力损失见 R30。**一次性句柄回填子命令与旧方案的解密 `LegacyHandleOpener` 已删除**（本 ADR 正文"4.3c 删除"的兑现）。规格 021 T024 起，内核权限待办的冻结参数杂凑、技能名与路径摘要在持久化与审计边界改用本 ADR 的租户 HMAC（`TenantKeyring.hmac`），HMAC 不可用即拒绝。只属于切换的部分（`sm` 策略集的应用、`audit.alg-switched` 的实际写入、旧签名能力的收回）随第二部分（路线图 8.2）；第一部分 `GULING_CRYPTO=sm` 在启动时拒绝（`crypto.sm-not-enabled`）。

## 补充（2026-11-22，ADR-0028，步骤 4.11，规格 023）

- "server 读不到真实标识"精确化为：server 不能解密句柄映射，也不保存任何真实标识；它只在内存中转发数据平面已授权并已审计的显示结果（不缓存、不写库、不记录）。
- 数据平面对 server 而言是**受预算限制的解密服务**：被攻破的 server 能以任一在职成员身份驱动会话产生披露并请求显示，因此其可取得的范围是"每个租户、任一在职成员当前范围内、预算以内"的真实标识，而不是原先的"完全不可解"。限制与发现手段：持久化去重预算、租户预检限流、`tenant-volume` 与 `no-human-turn` 告警、数据平面写的审计（arc42 R35）。
- 新增两张只属于数据平面的表 `handle_disclosures`、`handle_reveal_budget`（迁移 0038），均不含 L3，不在列加密清单中。
