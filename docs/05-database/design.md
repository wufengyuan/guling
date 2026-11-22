---
status: draft
---

# 数据库设计

## 原则

- PostgreSQL 17 + pgvector；SQL 保持 PG 兼容子集（ADR-0007）。
- 所有业务表带 `tenant_id uuid not null`，`enable` + `force row level security`，策略 `tenant_isolation`：`using` 与 `with check` 均为 `tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid`（未设置租户时匹配 0 行）；各服务以各自的非超级用户、非表所有者角色连接（server `guling_app`、data-plane `guling_dataplane`、模型网关 `guling_gateway`、archiver `guling_archiver`，规格 019）；每个事务 `set_config('app.tenant_id', …, true)`；只用参数化 SQL（ADR-0015）。
- 无租户上下文的查找（登录、Web 会话、内核凭据）与跨租户运维查询（server 启动对账 `ops_live_instances`、会话清扫 `ops_sessions_to_close`、待办超时清扫 `ops_approvals_to_expire`、写操作清扫 `ops_stale_tool_writes`、临时授权清扫 `ops_space_grants_to_expire`、紧急访问清扫 `ops_break_glass_to_end`）只能经 security definer 函数：固定 `search_path`、撤销 public 执行权限、只按哈希或精确键查找、只返回必要字段。
- 平台级表（`tenants`；规格 021 起另有单行部署事实表 `platform_crypto_suite`）不带 RLS；应用角色只有列级写权限，只允许平台管理接口调用。平台管理员是 `members.platform_admin` 标记，只能由初始化命令设置。
- 迁移为手写 SQL（`packages/db/migrations/NNNN_<名称>.sql`），只进不退；数据字典由 tbls 生成到 `generated/`。
- 每个字段在迁移注释中标注数据级别与是否加密，格式 `L<0-3> 加密:<是|否> <说明>`，例如 `comment on column members.password_hash is 'L3 加密:否 scrypt 哈希（不可逆）'`；docs-gate 检查。
- 时间一律 `timestamptz`；主键默认 `uuid`（应用生成 v7）。例外：`kernel_instances.id` 为文本（它同时是 runtime-host 的实例目录名，格式受启动策略约束）；`session_events` 用复合主键 `(session_id, seq)`（序号即事件流 `id`，按会话单调）；`entity_handles` 用文本复合主键 `(tenant_id, handle)`（句柄本身就是查找键，代理键无用）；`handle_disclosures` 用文本复合主键 `(tenant_id, session_id, handle, connector, tool, scope, identifying_args)`、`handle_reveal_budget` 用 `(tenant_id, member_id, handle)`（同 `entity_handles` 的理由：本身就是查找键，规格 023）；`handle_key_fingerprints` 是不含租户数据的平台元数据（无 `tenant_id`、无 RLS，只经 security definer 函数访问）。
- 审计表只追加：应用角色只有 select、insert；触发器拒绝 UPDATE / DELETE / TRUNCATE；序号、时间与哈希由插入触发器在租户咨询锁下计算（ADR-0016，哈希输入见规格 005 设计）。

## 表清单

| 迁移 | 表 / 函数 |
|---|---|
| 0001_tenancy | tenants、members、spaces、space_members、web_sessions、kernel_credentials；auth_login_lookup、auth_web_session、auth_kernel_credential |
| 0002_credential_expiry_and_lockout | kernel_credentials.expires_at（最长 7 天）；auth_kernel_credential 增加到期条件；members 登录失败计数与锁定（原子 SQL） |
| 0003_sessions | kernel_instances、sessions、session_events、instruction_texts；kernel_credentials → sessions 外键（NOT VALID）；ops_live_instances |
| 0004_session_gates | auth_kernel_credential 增加会话存活条件；ops_sessions_to_close；sessions 清扫部分索引；sessions.title、session_events.payload 改标 L3 |
| 0005_approvals | approvals（待办）；ops_approvals_to_expire |
| 0006_audit | audit_events（哈希链、只追加触发器）；tenants 的 id 插入授权（应用生成租户 id） |
| 0007_model_catalog | model_catalog（模型目录：只存 KMS 路径、出域与后端一致的约束） |
| 0008_model_key_ref_tenant | model_catalog.key_ref 改为绑定本行租户的正向结构 `openbao:kv/guling/<tenant_id>/models/<名称>`（规格 007 安全审查） |
| 0009_tool_writes | tool_writes（工具总线写操作的执行阶段：参数、状态、结果；会话等字段经复合外键取自 approvals）与清扫函数 `ops_stale_tool_writes`（规格 010） |
| 0010_tool_context | `auth_tool_context`：工具调用的单次上下文查询（与凭据查询同一闸门，另返回用途、空间角色与空间配置；PL/pgSQL 以缓存计划，NFR-PERF-002） |
| 0011_entity_handles | `entity_handles`（实体句柄映射：句柄、命名空间、方案版本、原值的应用层 AES-256-GCM 密文；只增不改）、`handle_key_fingerprints` 与 `register_handle_key`（主密钥指纹登记与比对，规格 012） |
| 0012_model_gateway | `tenants.egress_allowed`（出域开关，默认否；只能经 `set_tenant_egress` 修改当前租户）、`auth_model_instance`（网关按实例凭据查租户，实例须在运行）、`model_usage`（按租户 / 日期 / 模型 / 后端 / 是否出域 / 结果累计请求与 token）、`model_catalog` 保留名 `guling-default`（规格 013） |
| 0015_grants_break_glass | `space_grants`（跨空间临时授权：申请 / 审批 / 限时生效 / 结束；可授予角色经 `valid_grant_roles` 约束为格式与数量的允许规则并排除 `space_owner`、`developer`；自批、时长与到期不符被约束拒绝）、`break_glass`（紧急访问：复合外键对齐会话、空间、成员；自审约束；`break_glass_initiator_not_auditor` 触发器拒绝审计员发起）；`auth_tool_context` 重建（成员关系 ∪ 有效授权、有效紧急访问，仍一次查询）；`ops_space_grants_to_expire`、`ops_break_glass_to_end`、`break_glass_cap`（规格 017） |
| 0016_session_access_sweep | `ops_sessions_to_close` 另返回成员已不能进入空间（无成员关系、无有效临时授权）的 starting / active 会话（规格 017 安全审查 L4） |
| 0017_audit_archive | 角色 `guling_archiver`；`audit_checkpoints`（签名检查点：序号、截止、链头、摘要根、规范正文、签名；触发器在 `checkpoint:` 咨询锁下检查序号、`prev_hash`、截止递增与不晚于 `now()` + 5 分钟、`audit_head` 为该序号行哈希、`hash = sha256(body)`，强制 `created_at`）、`audit_checkpoint_leaves`（每会话每期一段 `(from_seq, to_seq]`；只能以事务级标记 `guling.checkpoint` 随本事务的检查点插入，`from_seq` 衔接；提交时的约束触发器复核叶子数、行数与 `collate "C"` 根）、`audit_archive_receipts`（每部分一条，`attempt` 为 0 或归档类确认的序号，主键含 `attempt`；前一检查点须已全部归档、部分按序）、`audit_break_acks`（`chain` / `session` / `archive` 三类确认，触发器分配租户内 `seq` 并核对断点、水位或检查点；只有所有者可插入）；四张表只追加（`append_only_guard`）。`tenants.session_retention_days` / `session_pending_retention_days` / `session_purge_not_before`、`tenant_effective_retention`、`set_tenant_session_retention`（授权 `guling_app`）、`sessions_to_purge` 与 `purge_session`（只授权 `guling_archiver`）；`members_admin_auditor_exclusive` 约束；`audit_payload_session`（leakproof 包装）与索引 `audit_events_target`、`audit_events_session`；`sessions.closed_at` 改由触发器 `sessions_closed_at` 独占写入；`session_events` 的 `created_at` 撤销应用写入、触发器 `session_events_stamp` 强制 `now()` 与序号 = 最大 + 1、守护触发器只放行 `purge_session` 内的删除、索引 `(tenant_id, created_at)`（规格 018） |
| 0018_service_roles | 角色：`guling_app`（缺失则创建，已有只校正属性）、`guling_dataplane`、`guling_gateway`、`guling_bao`（`CREATEROLE`，对四个服务角色 `ADMIN OPTION`、`INHERIT FALSE`、`SET FALSE`），全部 `NOINHERIT`、不能绕过 RLS，迁移不设置任何口令；`kernel_instances.model_key_version`（L1）；`ops_model_key_versions()`（只有所有者执行）；data-plane 与模型网关的列级最小授权，server 收回句柄映射、`register_handle_key`、`auth_tool_context`、`auth_model_instance` 与 `model_usage` 写权限（规格 019） |
| 0019_envelope_encryption | 列级信封加密（规格 020，ADR-0025）：`tenant_data_keys`（两个 DEK 系列 `columns` / `handles`，版本连续、新版本退役旧版本、只经 `dek_insert` 创建并由函数自身写 `crypto.dek-created`，`reserved` 只经 `dek_reserve`；限制性 RLS 使 `guling_app` 与 `guling_backfill` 看不到 `handles` 行）、`tenant_data_key_wraps`（重新包装的历史）、`crypto_backfill_window`（回填窗口，平台元数据）；R12 十二列各加 `<列>_enc bytea`（L3 加密:是，长度约束 `NOT VALID`）、明文列改可空且服务角色不能再写入非空明文、成对约束；`sessions` / `space_grants` / `break_glass` 的 `id` 去掉默认值；回填函数（`backfill_<表>_<列>`、`backfill_audit`、`ops_backfill_window`、`ops_crypto_plaintext_counts` / `ops_crypto_pending_counts`）；`audit_break_acks` 的 `dek` 类与 `audit_checkpoints` 的 `v` 单调触发器；`crypto.*` / `data.reencrypted` 审计只经所有者函数写入；一次性角色 `guling_backfill`（`NOLOGIN`、`VALID UNTIL` 在过去，窗口内 `LOGIN` 且 `VALID UNTIL` 为截止时间）；`tenant_data_keys.wrapped` 须为完整的 Transit 格式（CHECK） |
| 0020_drop_plaintext | 明文为零后执行：删除 12 个明文列、回填函数、窗口表与 `guling_backfill`（`drop owned` 之后若同一集群的其他数据库仍持有该角色的权限，则保留为 `NOLOGIN` 并告警：迁移输出 `WARNING`，迁移工具记为 `level: alert` 的 `migrate.warning`）；8 个必填密文列 `NOT NULL`（`NOT VALID` → `VALIDATE` → `SET NOT NULL`）；验证长度约束；`session_events` 守护恢复为拒绝一切 UPDATE；以 `answer_enc` 重建"已回答"约束（规格 020 AC9） |
| 0021_presets | Agent 工厂 preset（规格 036，ADR-0041）：`presets`（空间内命名系列；`active` → `retired` 单向，`end_sessions_requested` 只能由假变真且只在停用时为真；`current_revision_id` 可延迟外键）、`preset_revisions`（不可变：更新只允许置空人员列，拒绝删除；审核人 ≠ 作者）、`preset_drafts`（作者独享，`published` 只读）；`sessions.preset_kind / preset_revision_id / preset_draft_id / preset_hash / preset_tools / preset_routes`（快照，插入后不可改，草稿删除时只置空 `preset_draft_id`；不存草稿标题）；`kernel_instances.trial`（L0，ADR-0043 试跑池，规格 036 先于 038 实施因此由本迁移创建）；重建 `auth_tool_context`（另返回 `preset_kind`、`preset_tools`、实例 `trial`、成员是否仍持有 developer / space_owner）；`preset_sweep_tenants()`（只返回租户 id，清扫器再逐租户在 RLS 下查询）。全部新文本列 L1、不加密（经指令通道检查后渲染进 AGENTS.md）。删除权与下线的登记推迟到 5.3 恢复（R101） |
| 0022_plugins | 连接器插件（规格 038，ADR-0043）：`plugins`、`plugin_drafts`、不可变的 `plugin_releases`、`plugin_runner_assignments`（运行容器分配，只经定义者函数 `plugin_runner_claim()` 以咨询锁原子写入）；`sessions.plugin_drafts`（草稿插件快照）；全部新表带 `tenant_id` 并强制 RLS、只授予 `guling_app`；data-plane 只经 `plugin_catalog_assignments()` 与重建的 `auth_tool_context()` 读取 |
| 0023_personal_instances | 个人实例（规格 039，ADR-0044）：`kernel_instances.instance_class`（`space / trial / personal / executor`，`trial = (instance_class = 'trial')`）、`host_id`、`member_id`、`space_id`、`purpose`、`composition_hash`、`pending_composition`、`domain_only`、`executable_content`、`last_turn_ended_at`、`data_retained`、`data_quota_mib`（均 L1、不加密），个人键部分唯一索引与身份列不可变触发器；`sessions.turn_id / turn_started_at`；`tenants` 的四个个人实例设置与 `set_tenant_personal_settings`；`runtime_host_pins`（RLS，只经 `runtime_host_pin` 写入）、`personal_host_drop`（不授予）、`runtime_host_unpin` / `personal_host_release`（带观察到的登记，安全审查 M1）、`personal_capacity_overview`、`personal_instance_counts`（invoker）、`clear_all_turn_markers`；执行者放置触发器 `kernel_credentials_executor_placement`；重建 `auth_model_instance`（类别、只限域内、宿主）与 `auth_tool_context`（另返回类别、宿主、只限域内、30 分钟内的 `turn_active`）；`auth_stamp_host`（网关与数据平面） |
| 0032_national_crypto | 国密模式第一部分（规格 021，ADR-0026；规格写作 0021，合入时改号——0021 已被规格 036 占用，0022–0031 为阶段 9 与 P1）：`pgcrypto` 移入专用模式（撤销 PUBLIC），所有者函数 `guling_sm3` 与按行标识分派的 `guling_digest`；平台表 `platform_crypto_suite`（单行，**无 `tenant_id`、不启用 RLS**：它是部署级事实，不属于任何租户；应用角色只读，写入只经所有者函数 `crypto_suite_init` / `crypto_suite_finalize` 与切换过程，删除与截断被触发器拒绝；有租户的数据卷由迁移插入 `intl`）；`audit_events.alg` 允许 `sm3` 与链触发器、保留类型 `audit.alg-switched`；检查点与断点确认的 `hash_alg` 与覆盖规则；`tenant_data_keys` 的 `alg = 2` 包装前缀与 `dek_insert` 按套件；`tenants.handle_scheme` 与 `handle_scheme_pin()`；`members.idp_subject_alg`；`kernel_instances.model_key_alg`，`auth_model_instance` 以 0028 的定义为起点增加 `model_key_alg`、`legacy_ok`；切换过程 `ops_crypto_switch_to_sm` 在第二部分前以 `crypto.sm-not-enabled` 拒绝。全部新列 L1、不加密 |
| 0033_keyed_digests_free_text | 规格 021 第一部分审查修订（只改注释与数据）：`approvals.kernel_input_sha256` 自此存放租户 HMAC（T024；迁移时未决定的内核权限待办置为过期）；`data_tools.observed`、`data_sources.disabled_reason` 改标 L2（T025，外部自由文本），`data_tools.observed_signature` 注明随套件的杂凑 |
| 0038_handle_disclosures | 句柄显示（规格 023，ADR-0028）：`handle_disclosures`（披露记录，文本复合主键，随会话级联删除，无 delete 授权）、`handle_reveal_budget`（每成员每句柄的去重预算，超过 24 小时的行由数据平面删除），两表 RLS 并只授予 `guling_dataplane`；`guling_dataplane` 另得 `session_events` 的 `tenant_id, session_id, seq, type, created_at`（不含 `payload`）、`kernel_instances` 的 `tenant_id, id, instance_class, trial`、`kernel_credentials` 的 `tenant_id, session_id, parent_session_id`（不含杂凑）的列级 select；只读 security definer 函数 `reveal_data_tool`（租户取自 `app.tenant_id`，只授予数据平面）。不重建 `auth_tool_context`。 |
| 0039_executor_sessions | 执行者会话（规格 024 批次 A）：`sessions.parent_session_id`、`sessions.turn_origin`、`executor_tasks`、`kernel_instances.executor_routing`、执行者放置触发器收紧、`auth_tool_context` 执行者闸门、`ops_executors_to_expire` / `ops_executors_unfinished`、`sessions_to_purge` / `purge_session` 处理子会话（见"执行者"一节） |
| 0043_executor_review_fixes | 规格 024 安全审查修订：`executor_tasks` 的 server insert 改为列级；`sessions.l3_wrapped_at`（路由锁）；共享实例会话也写回合标记（无 DDL） |

### preset 的外键（规格 036 设计第 12 节）

| 外键 | 动作 |
|---|---|
| `sessions.preset_revision_id → preset_revisions` | restrict（会话存在时保留其版本） |
| `sessions.preset_draft_id → preset_drafts` | set null（只置空该列） |
| `preset_revisions.preset_id → presets` | restrict |
| `presets.current_revision_id → preset_revisions` | 可延迟（建 preset 与首个版本同一事务） |
| `preset_drafts.preset_id`、`preset_drafts.published_revision_id` | set null（只置空该列） |

L3 自由文本列（会话标题、事件载荷）的列级加密随步骤 4.3b（规格 020，OpenBao 信封加密）落地；在此之前为明文存储，只有行级安全、按服务的列级授权（data-plane 读不到除 `tool_writes.args / result` 外的 L3 列，步骤 4.3a）与数据库网络隔离（只对 app 网段开放、`pg_hba` 按来源）作为补偿，登记为残余风险 R12（[11 风险](../02-architecture/arc42/11-risks.md)）。生产部署要求启用数据盘加密（见[运维文档](../07-operations/README.md#配置项)）。

## 执行者（规格 024，步骤 4.10a；迁移 0039、0042、0043）

- **子会话**：`sessions.parent_session_id`（根会话为空，创建后不可改）；触发器 `sessions_child_matches_parent` 要求子会话与父会话同租户、同成员、同空间、同用途，实例类别为 `executor`，父会话本身是根会话（深度 1）。server 对该列只有列级 insert（0042），没有 update。
- **回合标记**：`sessions.turn_id / turn_started_at / turn_seen_at / turn_origin`。个人实例与共享实例的会话都由 server 在回合开始时写、结束时清（0043 起共享实例也写，安全审查 M1）；`auth_tool_context` 在有回合时返回 `turn_origin`（缺省 `human`），数据平面据此拒绝执行者回合中的委派与需要审批的操作。
- **`sessions.l3_wrapped_at`**（0043）：父会话首次收到方式 B 结果的时间；只设一次。server 在模型目录或空间路由变化后，对仍活动、且路由中有可能出域模型的这类会话执行系统关闭（`l3-route-locked`，路由锁）。
- **`executor_tasks`**（RLS force）：执行者编号、父 / 子会话、序号、成员、空间、模型与路由方式、创建时的域内判定、委派工具子集、发起的人工回合、状态与截止时间、结束原因与封装统计（方式、替换数、是否截断、行数）、`l3_served_at` / `ledger_epoch` / `unverifiable_at`。不含 `task`、模型输出与工具结果。
- **授权**：server（`guling_app`）select；insert 为列级（0043，只含创建时的列）；update 只含状态与结束列。数据平面（`guling_dataplane`）select，update 只含 `l3_served_at`、`ledger_epoch`、`unverifiable_at`（`markServed` 与 `tool.called` 审计同一事务）。`ops_executors_to_expire` / `ops_executors_unfinished` 为跨租户清扫函数，只返回编号，只授予 `guling_app`。
- **清理**：`sessions_to_purge` 只返回根会话，`purge_session` 先删子会话。执行者工作目录不在数据库中（执行者宿主的 `executor-work` 卷，见运维文档）。

## 数据库角色

| 角色 | 用途 | 权限要点 |
|---|---|---|
| `guling_owner`（所有者） | 迁移（`migrate`，固定地址 172.30.10.15）、`pnpm audit:ack`、运维 | 表所有者；需 `BYPASSRLS` 或超级用户（见下）；`pg_hba` 只允许 migrate、容器内套接字与（仅本地）dev-ports；凭据离线保管，只在迁移窗口取出（R14、规格 019） |
| `guling_app`（0001，0018 校正） | server | 非超级用户、不能绕过 RLS；审计、检查点相关表只有 select（`audit_events` 另有 insert）；`session_events` 只能插入 `tenant_id, session_id, seq, type, payload_enc`（规格 020：服务角色只写密文列，明文列只读至 0020 删除）；`tenant_data_keys` 只读 `columns` 行、只经 `dek_insert` / `dek_reserve` / `dek_mark_verified` 变更；`sessions.closed_at` 无更新权限；可执行 `set_tenant_session_retention`；0023 起另可执行 `set_tenant_personal_settings`、`personal_instance_counts`、`runtime_host_pin`、`runtime_host_unpin`、`personal_host_release`、`personal_capacity_overview`、`clear_all_turn_markers`，`runtime_host_pins` 只读（RLS），`sessions` 的 `turn_id, turn_started_at` 可更新；**不能**读写 `entity_handles`、执行 `register_handle_key` / `auth_tool_context` / `auth_model_instance`；`model_usage` 只读（规格 019） |
| `guling_dataplane`（0018） | data-plane | 列级只读：`tenants`（`id, code, status, egress_allowed`）、`members`（不含 `password_hash` 与 SSO 绑定列）、`spaces`、`space_members`、`space_grants`（不含 `reason`）、`break_glass`（不含 `reason`、`review_note`）、`sessions`（不含 `title`）、`approvals`（不含 `title / question / options / answer`）；`tool_writes` select 与 update（`status, result_enc, updated_at`）——参数与结果是执行所需的例外（规格 020 起为密文）；`entity_handles` select、insert（`sealed_enc`）；`tenant_data_keys` 两个系列只读；执行 `dek_insert`（只 `handles`）、`dek_reserve`、`dek_mark_verified`，0019–0020 之间另有 `backfill_entity_handles_sealed` 与 `backfill_audit`；`audit_events` select、insert；执行 `auth_kernel_credential`、`auth_tool_context`、`register_handle_key`；0023 起另可读 `sessions.turn_id, turn_started_at`、执行 `auth_stamp_host`；0038 起 `handle_disclosures` select、insert、update（`last_at`），`handle_reveal_budget` select、insert、update（`counted_at`）、delete，`session_events` / `kernel_instances` / `kernel_credentials` 的上述列级 select，执行 `reveal_data_tool`（规格 023） |
| `guling_gateway`（0018） | 模型网关 | `model_catalog` 只读；`model_usage` select、insert、update（计数列）；`audit_events` select、insert；执行 `auth_model_instance`；0023 起另可执行 `auth_stamp_host` |
| `guling_archiver`（0017，0018 校正） | archiver（规格 018） | 非超级用户、不能绕过 RLS；对 `tenants`、`audit_events`、`session_events`（列级，含 `payload_enc`）、`sessions` 只读；`tenant_data_keys` 列级只读（不含 `wrapped`，规格 020 L6）；对 `audit_checkpoints`、`audit_checkpoint_leaves`、`audit_archive_receipts` 有 select、insert；对 `audit_break_acks` 只读；只有它能执行 `sessions_to_purge`、`purge_session`；对任何表都没有 delete |
| `guling_backfill`（0019–0020） | 一次性业务列回填（规格 020 M3） | 常态 `NOLOGIN`；窗口内经 `pnpm crypto:backfill prepare` 改为 `LOGIN` 并只能从 172.30.10.16 连接（`pg_hba` 包含文件中的一行）；只读明文与密文列、执行业务列回填函数、`backfill_audit`、`dek_reserve`（`columns`）与计数函数；对 `audit_events` 没有表级授权；窗口由数据库强制：`ops_backfill_window` 在开启 / 延长时把 `VALID UNTIL` 设为截止时间、关闭时移到过去（窗口外口令认证即失败）；0020 删除（其他数据库仍持有其权限时保留为 `NOLOGIN` 并告警） |
| `guling_bao`（0018） | OpenBao 数据库引擎的连接角色 | `CREATEROLE` + 对四个服务角色的 `ADMIN OPTION`（`INHERIT FALSE, SET FALSE`），没有任何表或函数权限；**权限上等同于全部服务角色**（可把服务角色授予自己后 `SET ROLE`、可改其口令）；只能从 OpenBao 地址连接，口令由引导以 SCRAM 校验值设置后立即 `rotate-root`，此后只有 OpenBao 知道；`pg_auth_members` 须与基线完全相同（隔离测试与冒烟） |

**口令与认证**（规格 019）：四个服务角色是 OpenBao 静态角色，口令由 OpenBao 生成并轮换（生产 24 小时、本地 30 天），创建即轮换；迁移从不读取、设置或改写口令。`password_encryption = scram-sha-256`，OpenBao 以客户端计算的 SCRAM 校验值改口令（明文不进入语句与日志）。`pg_hba.conf`（`deploy/compose/postgres/pg_hba.conf`）按来源地址限制：每个服务角色只能从其固定地址连接，`guling_bao` 只能从 OpenBao 地址连接，其余本地套接字与 IPv4 / IPv6 来源一律拒绝；网络连接只允许 `scram-sha-256`。授权矩阵由 `packages/db/test/grants.isolation.test.ts` 逐列断言（矩阵外无授权），角色与基线由 `roles.isolation.test.ts` 断言。

## 会话保留期与删除

- `tenants.session_retention_days`：186–3650 或 null（默认，永不清理）。只经 `set_tenant_session_retention(p_days, p_actor)` 写入：首次设置与缩短写入待生效值并设冷静期 `session_purge_not_before = greatest(现有, now() + 7 天)`；延长与改回 null 立即生效、不改冷静期；函数内写审计 `tenant.retention-changed`。生效值由 `tenant_effective_retention` 按需计算（冷静期已过且有待生效值时取待生效值），不另起作业改列。
- 起算点为 `sessions.closed_at`：状态首次进入 `closed` / `interrupted` 时由触发器设为 `now()`，此后不变；迁移前已中断、`closed_at` 为空的会话永远不是候选。
- `purge_session(p_session, p_max_lag_days)` 在当前租户上下文内复核：已结束且过保留期、不在冷静期、无待处理审批与未终结写操作、无进行中或待审查的紧急访问、全部事件被叶子覆盖、覆盖叶子之后第一个截止时间 ≥ `closed_at` 的检查点已全部归档（归档按序，已归档检查点构成前缀）、最新已归档检查点不滞后（≤ 30 天）、最新检查点不是 `broken`；之后依次删除 `tool_writes`、`approvals`、`break_glass`、`kernel_credentials`、`session_events`、`sessions`（每条按 `tenant_id` 过滤），同事务写 `session.purged`。不满足即返回原因码、不删除。archiver 另对有会话类确认的会话不调用清理。
- 永不删除：`audit_events`、检查点、叶子、确认、归档回执（均只追加）；`entity_handles` 映射随 5.3。

字段明细见自动生成的 [数据字典](generated/README.md)（`pnpm db:docs`）。

生产部署要求：执行迁移的所有者角色须具备 `BYPASSRLS`（或为超级用户），因为 security definer 查找函数以属主身份运行，而业务表启用了 `FORCE ROW LEVEL SECURITY`。

### 加密覆盖门禁（规格 021 AC19）

`packages/db/test/encryption-coverage.isolation.test.ts` 在完整迁移的临时库上读取列注释：`L3` 列必须是 `_enc` 结尾的 `bytea` 且"加密:是"（例外只有三个不可逆的校验值：`members.password_hash`、`web_sessions.token_hash`、`kernel_credentials.credential_hash`）；`L2 加密:否` 的列必须恰为规格 021 设计表 B 的清单；外部自由文本列（第三方或成员写入的文本）不得是未登记检测依据的 L1。新迁移的列自动受此约束：新增明文 L2 列须同时修改清单并写明理由。

