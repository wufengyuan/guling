---
status: approved (autonomous, 2026-11-15)
spec: 020-envelope-encryption
---

# 任务

前置（硬性）：

- 步骤 4.3a（规格 019，迁移 `0018_service_roles.sql`）已合入。
- 步骤 4.5（规格 018，迁移 `0017_audit_archive.sql`，archiver 代码与临时闸门 `GULING_ALLOW_PLAINTEXT_ARCHIVE`）已合入；生产未启用 archiver。
- 本规格与设计已批准，ADR-0025 为 accepted（修订记录中的修订文本已并入正文，对 ADR-0019 / 0023 / 0024 的修订已写入各 ADR 的"补充（2026-11-15，ADR-0025）"一节）。

以上三项均已满足（2026-11-15 核对：4.3a 与 4.5 已提交；ADR-0025 正文与三份被修订 ADR 的补充章节已在 4.3b 审查修订中补齐）。

- [x] T001 实测（`experiments/envelope-4.3b/`，只用合成值）：设计"待决问题"第 1 条全部项目（含 OpenBao 审计设备不记录 `datakey` / `hmac` 原值、策略路径优先级、AppRole 期限、限制性 RLS、已验证 CHECK 使 `SET NOT NULL` 不扫描、合成大表上 0020 的耗时、"缺则新增"的三项领域校验），以及规格 018 合入后的实际代码位置（第 2 条）。每项结论写回设计，不符即先修订设计。

  验证：实验脚本退出码与记录。
- [x] T002 列密码——测试先行（REQ-OPS-004）：`packages/crypto/src/column-cipher.ts`（格式、附加数据、四种 HKDF 派生、32 字节 KCV、`KeyObject`、`alg 2` 拒绝）；已知答案向量 `column-cipher-kat.ts`（定稿后冻结）；基准 `e2e/bench/crypto.bench.ts` 与根 `package.json` 脚本 `"bench:crypto": "node e2e/bench/crypto.bench.ts"`（与 `bench:pep` 相同的运行方式）。

  验证：`pnpm test`（`column-cipher.test.ts`）；`pnpm bench:crypto` 满足 AC15 的单次预算。
- [x] T003 迁移 `0019_envelope_encryption.sql`——测试先行：
  - 先写 `dek.isolation.test.ts`、`envelope.isolation.test.ts`、`row-keys.isolation.test.ts`、`backfill.isolation.test.ts`、`write-once.isolation.test.ts`、`checkpoint-v.isolation.test.ts`，并增补规格 019 的 `grants.isolation.test.ts`（密文列矩阵、服务角色写入非空明文被拒、archiver 列级授权），此时应失败；
  - 迁移内容：
    - `tenant_data_keys`（`purpose`、触发器、限制性 RLS、列级授权）、`tenant_data_key_wraps`、`crypto_backfill_window`；
    - `dek_reserve`、`dek_mark_verified`、`ops_dek_rewrap`、`ops_dek_retire_current`、`ops_crypto_plaintext_counts`、`backfill_audit`、12 个回填函数（终态、已覆盖、当前版本检查）；
    - 12 个密文列、`NOT VALID` 约束与 L3 注释；明文列改可空与注释；成对约束；`approvals` 已回答约束；
    - 三处主键去掉默认值；`session_events_guard` 回填分支；
    - `audit_break_acks` 的 `dek` 类；`audit_checkpoints` 的 `v` 单调触发器；
    - 授权修订；`guling_backfill`（`NOLOGIN`）与 `guling_bao` 的 `ADMIN OPTION`；
  - `pnpm db:docs`；`docs/05-database/design.md`。

  验证：上述测试通过；`pnpm docs:check`。
- [x] T004 迁移工具 `--to <版本>`（`packages/db/src/migrate.ts`、CLI）。

  验证：`packages/db/test/migrate.test.ts`。
- [x] T005 密钥环与 DEK 生命周期——测试先行（`packages/core/src/envelope/`）：
  - 列注册表 `columns.ts`（含 DEK 系列）；
  - `TenantKeyring`：`prepare(租户, n)` 租约、同步 `seal`、`QuotaExceeded` 与事务外重试、`reserve` 为空的刷新与重试、`notAfter` 本地检查、KEK 最低版本、缓存与 60 秒刷新、`evictTenant`、`canCreate`、`checkTenantStatus`；
  - 维护任务：提前创建、按观察到的版本创建、churn 告警、核验 `verified_kek_version`、窗口外回填身份告警；
  - 端口 `DekStore`、`DekWrapper`；错误码 `crypto-unavailable`、`crypto-integrity`。

  验证：`pnpm test`（`keyring.test.ts`、`envelope-columns.test.ts`）。
- [x] T006 Transit 与策略：
  - `packages/secrets/src/transit-data-keys.ts`（`datakey/plaintext`、`decrypt`、`hmac`、`keys` 元数据；返回值校验）与文件后端；假 OpenBao 增加这些端点与 AppRole 期限；
  - 策略增量（server 以显式路径取代 `transit/keys/+`、data-plane 的句柄 KEK 权限、`guling-ops`、`guling-backfill`）；
    - **T001 修订（O7 / O8）**：server **保留** `transit/keys/+`（能力 `["update", "read"]`，带规格 019 的 `allowed_parameters` / `denied_parameters`），不改为 `transit/keys/guling-*-*` 显式通配——只读的前缀通配会遮住 `+` 的创建，带 `update` 的前缀通配会压过 `/rotate` 等拒绝；data-plane 与回填身份对 `transit/keys/guling-*-*` 只有 `read`。上一行"以显式路径取代"以本条为准；
  - 引导为每个已有租户创建 `guling-handles-<id>`；
  - 把规格 019 的 `test/isolation/openbao-policies.isolation.test.ts` 移到 `packages/secrets/test/openbao-policies.isolation.test.ts`：该位置匹配 `vitest.config.ts` 中 isolation 项目的 `packages/*/test/**/*.isolation.test.ts`，原路径不在任何 include 内。随后增补用例（含 server 对 `guling-handles-*` 被拒）。

  验证：`pnpm test`；`pnpm test:isolation`（策略矩阵）。
- [x] T007 数据库适配器与写入路径——测试先行：
  - `PgDekStore`（`insert` 单独事务 + 审计、`reserve` 独立短事务、`markVerified`）；
  - `legacy` / `sealed` 模式检测，解密失败不改读明文；
  - 各仓储接入密钥环：`PgSessionStore`、`PgEventStore`（应用分配序号与重试）、审批、`PgToolWriteStore`（已存储会话、只写一次）、`PgSpaceGrantStore`、`PgBreakGlassStore`；
  - 可变列只写一次的全部路径；应用生成 `space_grants` / `break_glass` 的 `id`；
  - 会话事件 1 MiB 上限（截断前缀与告警）；
  - 表"0020 丢失的约束与领域等价"中的领域校验（缺则新增）。

  验证：`pnpm test`（`event-log.test.ts`、`encrypted-column-rules.test.ts`）；`pnpm test:isolation`（`legacy-read`、`row-keys`、`envelope`、`write-once`）；各服务以各自角色运行的集成测试全部通过。
- [x] T008 组合根与失败即拒绝：
  - server：列系列密钥环（可创建）、维护任务、租户创建流程（两个 KEK、列 DEK 与句柄 DEK 版本 1）、租户停用时 `evictTenant`、会话入口 `prepare` 与本轮中断、错误映射 503 / 500；
  - data-plane：列系列（不可创建）与句柄系列（可创建）密钥环、句柄维护任务、内部接口 `POST /internal/tenants/{tenantId}/handle-keys`、`tool_writes` 会话核对、工具调用拒绝原因；
  - 接口文档：`internal.yaml`、`server-internal.yaml`、`data-plane-internal.yaml`、`guling-tools.md`、AsyncAPI；`pnpm gen:contracts`；
  - archiver 闸门：`level: fatal`，`NODE_ENV` 须明确为 development / test，compose archiver 设 `NODE_ENV=development`。

  验证：`archiver-config.test.ts`、`crypto-fail-closed.test.ts`（server 与 data-plane）、`tenant-keys.test.ts`、`tool-writes-session.test.ts`、`leak.isolation.test.ts`；`pnpm check`。
- [x] T009 指令哈希改租户 HMAC（`packages/core/src/workspace.ts`、server 组合根）；控制台审计页对 `sha256` 与 `hmacSha256` 两种载荷的显示。

  验证：`packages/core/test/workspace.test.ts`；工作台组件测试。
- [x] T010 句柄映射：
  - `HandleService` 以句柄系列写 `sealed_enc`、每次解析重算 HMAC、未回填行拒绝解析；
  - `HandleKeyring` 删除 `seal` / `open`；
  - `LegacyHandleOpener` 与子命令 `apps/data-plane/src/backfill-handles.ts`，加 dependency-cruiser 规则。

  验证：`entity-handles.test.ts`、`backfill-handles.test.ts`（回填前后句柄与指纹不变、HMAC 不符即中止）。
- [x] T011 会话事件摘要 v2 与检查点 v2——测试先行（NFR-SEC-005 / REQ-AUD-003）：
  - core：`sessionEventHash(tenantId, sessionId, row)` 按行选择 v1 / v2、`checkpointBody` v2（`keys`、`resolved`、`dek` 类确认）、`parseCheckpointBody` 按 `v` 分支、`history` 规则、已知答案向量（core 与 `tools/forensics/test/kat.json` 同时更新）；
  - archiver：`PgSessionEventSource` 读 `payload_enc`；`keys` 与基线；DEK 核对四种原因、去重、恢复与确认的解决；严格闸门；
  - `pnpm audit:ack --dek`；
  - 校验工具：v1 / v2 兼容、`v` 不回退、按系列衔接、`resolved` 与 `history`、摘要中的 DEK 一节；
  - `pnpm audit:verify --deep` 与清理前重算使用同一函数。

  验证：`archive-checkpoint.test.ts`（v2 已知答案向量经 `archive-kat.ts` 计算）、`verify.test.ts`、`archiver-dek.test.ts`、`archiver-config.test.ts`、`checkpoint-v.isolation.test.ts`、`audit-cli.isolation.test.ts`。
- [x] T012 业务列回填——测试先行：
  - `BackfillService`（分批、期望值哈希、写前自检、`backfill_audit`、`changed` 重读、`not-terminal` / `covered`、续跑、默认严格的已覆盖行处理）；
  - `PgBackfillSource`；入口 `apps/server/src/backfill-main.ts`；compose `backfill` 服务；
  - `pnpm crypto:backfill prepare [--until | --extend] | run | status [--pending] | finish | abort`：
    - `ops_backfill_window` 与审计、`--extend` 的 24 小时步长与 7 天上限；
    - `LOGIN` / `NOLOGIN`、`pg_hba` 窗口行、AppRole 期限；
    - 引导文件 0400 与失败即删除；
    - 退出码 0 / 1 / 2 / 3（`pending`）；
    - `finish` / `abort` 的全部撤销步骤；
    - 生产命令清单与"先排空"手册写入运维文档。
  - 冒烟 `backfillIdentityCheck`。

  - 审查补充：`crypto-cli.test.ts` 以 `prepare` 写入的 AppRole 参数配置假 OpenBao，断言 `secret_id` 超过 24 小时或用满 3 次即登录失败（AC8）；`ops_backfill_window` 设置并更新 `guling_backfill` 的 `VALID UNTIL`（`backfill.isolation.test.ts`）；运维 SQL 只用带引号的字面量。

  验证：`backfill.test.ts`、`backfill.isolation.test.ts`、`crypto-cli.test.ts`、`backfill-window.test.ts`。
- [x] T013 迁移 `0020_drop_plaintext.sql`——测试先行：
  - `migrate-0020.isolation.test.ts` 与 `plaintext-zero.isolation.test.ts`；
  - 迁移按设计的 8 步（含 `NOT VALID` → `VALIDATE` → `SET NOT NULL`）；
  - `pnpm stack:up` 的存量数据卷顺序：`--to 0019` → 只启动 server 与 data-plane → 句柄子命令 → 回填 → 停止 → 0020 → 启动。

  验证：`pnpm test:isolation`；`pnpm db:docs`；`pnpm docs:check`。
- [ ] T014 运维命令与演练：
  - `pnpm secrets:rotate|retire tenant-kek`（`retire` 检查核验）、`pnpm crypto:rewrap`（历史表）、`pnpm crypto:verify-keys`（含测试）、`pnpm crypto:rotate-dek`；
  - `pnpm crypto:residue-drill`（`SET STORAGE EXTERNAL`、不可压缩哨兵、阳性对照）执行一次，结果记入进展日志；
  - server 被攻破后的处置手册在本地按步骤演练一次。

  验证：`crypto-cli.test.ts`、`residue-drill.test.ts`；演练记录。
- [x] T015 冒烟与升级：
  - 冒烟 `envelopeCheck`、`backfillIdentityCheck`、`openbaoPoliciesCheck` 增补；
  - 4.3b 之前的数据卷：
    1. 检出 4.3b 之前的提交，`pnpm stack:reset && pnpm stack:up`；
    2. 经冒烟建立会话、待办（含一个未结束的）、写操作、访问申请、紧急访问与句柄（合成数据）；archiver（`GULING_ALLOW_PLAINTEXT_ARCHIVE=1`，`NODE_ENV=development`）`--once --cutoff now` 产生 v1 检查点；导出一个取证包；
    3. 切换到 4.3b，`pnpm stack:up && pnpm stack:smoke`；
    4. 首次回填以退出码 3 结束；测试处理那条未结束的待办后重新运行至 0；
    5. 断言：0020 已执行、句柄可解析、指纹不变、旧取证包仍校验通过、新检查点为 v2、窗口外无回填身份。

  验证：两种数据卷的冒烟通过。
- [ ] T016 性能：`pnpm bench:pep`（默认与 `BENCH_SCENARIO=handles`）与 4.3a 基线同机比较；`session-list-perf.test.ts`。

  验证：满足 AC15，数值记入进展日志。
- [x] T017 文档同步：设计"需要同步的文档"的全部条目，包括拆分说明，以及规格 005 / 012 / 018 / 019 的修订记录（拆分说明与这四份规格的修订记录由协调者安排）。

  验证：`pnpm docs:check`；文档一致性审查。
- [ ] T018 运行完成的定义中的全部检查（`pnpm check`、`pnpm test:contract`、`pnpm test:isolation`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`），安全审查与文档一致性审查，更新路线图与进展日志。
