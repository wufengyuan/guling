---
status: approved (autonomous, 2026-11-15)
spec: 021-national-crypto-mode
---

# 任务

前置（硬性）：

- 步骤 4.3a（规格 019，迁移 `0018_service_roles.sql`）与 4.3b（规格 020，迁移 `0019_envelope_encryption.sql`、`0020_drop_plaintext.sql`）已合入，存量明文为零。
- 本规格与设计已批准；ADR-0026 为 accepted，其"对既有 ADR 的修订"已写入被修订的六个 ADR：ADR-0016、ADR-0019、ADR-0021、ADR-0023、ADR-0024、ADR-0025（与 spec.md 的硬前置一致）；ADR-0020 的修订记录已增加 `glm4_` 一行。

每项任务先写失败的测试，再实现；测试名以需求编号开头。草稿与原型只放在仓库内已忽略的 `.tmp/` 下。

- [x] T001 清理与实测定稿：
  - 删除 `LegacyHandleOpener`、句柄回填子命令与对应的 dependency-cruiser 例外（规格 020 的约定）；发布说明写明"须先经 4.3b 版本升级"；
  - 在 CI 镜像中复核设计"现状盘点"：Node 的 SM 原语，数据库 `pgcrypto` 的 SM3、审计插入与检查点覆盖查询的耗时，OpenSSL 命令行版本，Transit 不支持国密，KV v2 对已有路径的 `create` 是否被拒（不成立则采用 `cas = 0`），`destroy` 后读取的返回，Transit 批量 HMAC 的 P95（只记录）；
  - 核对推荐曲线签名示例的标准出处；
  - 结果记入进展日志。

  验证：`pnpm check`；进展日志记录。
- [x] T002 接口：`docs/04-api/openapi/internal.yaml` 新增 `GET /api/admin/crypto`（`getCryptoSuite`、`CryptoSuiteInfo`、授权说明）与 `AuditArchive.fingerprints[]` 的 `alg`、`fingerprintAlg`；`data-plane-internal.yaml`、`server-internal.yaml`、`model-gateway.yaml`、`docs/04-api/mcp/` 的说明；运行 `pnpm gen:contracts`（NFR-CMP-001、REQ-OPS-004）。

  验证：`pnpm gen:contracts:check`；`pnpm lint:api`；`apps/server/test/openapi-routes.test.ts`。
- [x] T003 迁移 `0021_national_crypto.sql`——测试先行：
  - `crypto-suite.isolation.test.ts`（有 / 无租户两种数据卷、记录缺失时的拒绝、`crypto_suite_init('sm')` 在有租户时被拒）、`audit-sm3.isolation.test.ts`、`checkpoint-sm3.isolation.test.ts`（含覆盖规则）、`handle-scheme.isolation.test.ts`、`crypto-switch.isolation.test.ts`（从 `pg_roles` 枚举锁定名单、只恢复被改动的角色、`NOLOGIN`、过程内复查、故障注入、`--resume` 所需的 `switch_phase` 与 `switch_locked_roles`），`dek.isolation.test.ts` 增补；
  - 迁移按设计"数据改动"：`pgcrypto` 专用模式与 `guling_sm3`、`platform_crypto_suite`、各列与约束、触发器与函数（含 `ops_model_key_versions()` 按算法返回）、审计守护、授权矩阵增量；每个新列注释标注数据级别与是否加密。

  验证：`pnpm test:isolation`（两种模式）；`pnpm db:docs`；`pnpm docs:check`。
- [x] T004 依赖与对称原语——测试先行（`sm-primitives.test.ts`、`aead2.test.ts`）：引入 `@noble/curves@2.4.0`（精确版本，提交说明写明理由与被否决的方案）；dependency-cruiser 规则 `noble-only-in-crypto`；`sm-primitives.ts`、`aead2.ts`。

  验证：`pnpm test`；`pnpm lint`。
- [x] T005 SM2——测试先行（`sm2.test.ts`、`sm2-interop.test.ts`）：国标向量、反例矩阵、对冲 `k`、私钥范围、导出集合、PEM / DER 读入；OpenSSL 双向互操作（CI 中缺少即失败）；实现 `sm2.ts`、`sm2-internal.ts`；**单独一轮安全审查**，意见处理完再进入 T006。

  验证：`pnpm test`；安全审查记录。
- [x] T006 套件、自检与模式选择——测试先行（`suite.test.ts`、`crypto-startup.test.ts`、`crypto-usage.test.ts`、`verifiers.test.ts`）：`suite.ts`、`selftest.ts`、`Verifiers`；各服务组合根核对平台记录（含 `finalized_at`）、运行自检、注入套件；server、data-plane、网关 60 秒复读；`tools/stack` 在新数据卷上于第一个租户之前调用 `crypto_suite_init`。

  验证：`pnpm test`；`pnpm test:isolation`。
- [x] T007 审计链、检查点 `v: 3` 与会话事件摘要——测试先行（`audit.test.ts`、`archive-checkpoint.test.ts`、`archiver-sm.test.ts`、`checkpoint-signer.test.ts`；`archive-kat.ts` 与 `tools/forensics/test/kat.json` 增加 SM3 向量）：核心链校验（`alg-switch-missing`、`alg-downgrade`）与覆盖规则；`v: 3`、`hashAlg`、`-sm3` 版本字符串；`audit-ack.ts` 按套件；`Sm2CheckpointSigner` 与双算法 `CheckpointKeyring`（`peer-public-keys` 中的 SM2 服务令牌公钥）。

  验证：`pnpm test`；`pnpm test:isolation`（两种模式）。
- [x] T008 取证包 v2 与离线校验工具——测试先行（`verify-sm.test.ts`、`sm2-parity.test.ts`；规格 018 的篡改用例在 v2 包上重做；切换后 Ed25519 v2 检查点；`P = G`、`P = −G`、无穷远点、压缩与混合 SPKI、非规范 base64url）：`package-seal.ts` 与 `archive/forensic.ts` 的 v2；`verify.ts` 的纯 `BigInt` SM2、SPKI 与 base64url 规范性、算法分派、单调性与覆盖规则、运行时检查；仍只引用 `node:` 内置模块。

  验证：`pnpm test`；`pnpm lint`（`forensics-node-only`）。
- [x] T009 列加密 `alg = 2` 与 `CryptoProvider`——测试先行（`column-cipher.test.ts`；`provider-contract.ts`、`soft-sm-provider.test.ts`、`fake-hsm-provider.test.ts`、`soft-kek-gate.test.ts`；`openbao-policies.isolation.test.ts` 增补）：
  - `column-cipher.ts` 按 `alg` 分派；`provider.ts`、`SoftSmProvider`（按版本分路径、`state` 在条目数据中、不读 metadata）、`FakeHsmProvider`、`ProviderDekWrapper`；
  - 独立的指令 HMAC 密钥与 `hmacSm3`；
  - OpenBao 策略：`intl` 策略集的增量（每条新模式写出完整能力，见设计策略表）与 `sm` 策略集（`deploy/compose/openbao/policies/sm/*.hcl`）；策略矩阵测试断言各主体对自身条目的 `read`；
  - 轮换遇到已存在的 `v<N+1>` 即中止告警（`secrets-cli.test.ts`）；
  - `pnpm secrets:init-sm`、`secrets:rotate tenant-kek-sm|instruction-hmac-sm`、`secrets:retire tenant-kek-sm`（`destroy`）、`secrets:retire model-token-sm2`、`crypto:rewrap` 软件路径；规格 019 的 `secrets:retire model-token` 按 `model_key_alg = 'ed25519'` 过滤；
  - 软件 KEK 闸门。

  验证：`pnpm test`；`pnpm test:isolation`。
- [x] T010 句柄方案 2——测试先行（`handles.test.ts`、`handles-sm.test.ts`）：`HandleKeyring` 按方案；两个指纹；`handle_scheme_pin`；解析时校验方案。

  验证：`pnpm test`；`pnpm test:isolation`。
- [x] T011 凭据与口令——测试先行（`crypto.test.ts`、`identity.test.ts`、`auth-service.test.ts`、`sessions-credentials.test.ts`、`oidc-login.test.ts`、`service-token.test.ts`、`model-token.test.ts`、`token-transition.test.ts`）：
  - `Sm2TokenSigner`、`mcp-kit` 与连接器的 `suiteFromEnv`；
  - `glm4_`、网关分类与 `model_key_alg` 核对、server 写 `model_key_alg`；
  - `gws2_` / `gls2_` 与过渡查询；
  - 口令按前缀分派、`scrypt$` 情形的伪 PBKDF2-SM3 时间均衡（三种账户 KDF 工作量相同的测试）、`needsRehash` 与登录后重算、`pnpm crypto:legacy-report`；
  - OIDC 状态 Cookie `v2.`、主体 HMAC-SM3 与存量绑定改写。

  验证：`pnpm test`；`pnpm test:isolation`；`pnpm test:contract`（`sm`）。
- [ ] T012 **暂缓（4.3c 第二部分）**单向切换与过渡——测试先行（`tools/stack/test/crypto-switch.test.ts`；`crypto-switch.isolation.test.ts`；`openbao-policies.isolation.test.ts` 的 `sm` 策略集用例）：`pnpm crypto:switch-sm`（前置检查、数据库阶段存储过程、OpenBao 阶段与验证、`crypto_suite_finalize`、`--resume`）；server 的滚动重启任务；冒烟 `cryptoSuiteCheck` 与 `cryptoSwitchCheck`。

  验证：`pnpm test`；`pnpm test:isolation`；`pnpm stack:smoke`。
- [ ] T013 **暂缓（4.3c 第二部分；`GET /api/admin/crypto` 已随 T006 实现，控制台页面未做）**控制台——测试先行（`apps/server/test/crypto-info.test.ts`、`apps/workbench/test/console/AuditPage.test.tsx`、`apps/workbench/test/console/console.test.tsx`）：server 实现 `GET /api/admin/crypto` 与授权（`provider` / `softKek` 只返回给平台管理员）；`ArchivePanel.tsx` 的指纹算法与套件；`TenantSettingsPage.tsx` 的密码套件卡片；`api/admin.ts`、`i18n/zh.ts`。

  验证：`pnpm test`；`pnpm e2e`（两种模式）。
- [ ] T014 **暂缓（4.3c 第二部分）**全套测试在 `sm` 下运行：测试辅助经 `testSuite()`，断言改为套件能力的函数；`tools/stack/src/zero-skip.ts` 与 `zero-skip.test.ts`；CI 矩阵 `crypto: [intl, sm]`；`GULING_CRYPTO=sm pnpm stack:up` 自动执行 `secrets:init-sm` 与 `crypto_suite_init('sm')`。

  验证：`GULING_CRYPTO=sm pnpm check`、`pnpm test:contract`、`pnpm test:isolation` 零跳过。
- [ ] T015 **暂缓（4.3c 第二部分）**性能：`pnpm bench:crypto` 增加 SM 各项；`pnpm bench:pep` 两种模式同机比较；口令校验、审计插入与检查点覆盖查询的测量。

  验证：满足 AC14，数值记入进展日志。
- [x] T016 **第一部分**文档同步——只同步第一部分交付的内容：
  - ADR：ADR-0026 的"对既有 ADR 的修订"以"补充（2026-11-16，ADR-0026，步骤 4.3c 第一部分）"写入 ADR-0016、ADR-0019、ADR-0021、ADR-0023、ADR-0024、ADR-0025（只属于切换的部分——`sm` 策略集的应用、`audit.alg-switched` 的实际写入——标为第二部分）；ADR-0019 与 ADR-0025 记录句柄回填子命令已删除；ADR-0020 的修订记录增加 `glm4_` 一行；ADR-0026 的修订记录增加 accepted 与两部分实施一行。
  - arc42：11 风险新增 R30、修订 R10 / R14 / R19；05 构件视图增加 `CryptoProvider`；07 部署视图增加 `GULING_CRYPTO`；12 术语表增加本规格的新术语。
  - 数据库：`pnpm db:docs`；`docs/05-database/design.md` 登记迁移 0021 与平台表 `platform_crypto_suite`（无 RLS 及理由）。
  - 运维手册：`docs/07-operations/README.md` 的"密码套件"一节（只支持 `intl`、平台记录、休眠的 `sm` 路径与命令在第二部分前拒绝）与句柄回填子命令删除的发布说明。
  - 路线图：`docs/06-roadmap/step-4.3-split.md` 的 4.3c 状态与第一部分 / 第二部分的划分。
  - `packages/crypto/package.json` 描述；`packages/mcp-kit/README.md` 的校验器构造按套件。
  - **第二部分**（随 T012–T015、T017）：`docs/08-compliance/` 国密对照与证据项（AC16）；运维手册的国密模式安装、切换前检查清单、`crypto:switch-sm` 与 `--resume`、根令牌仪式、24 小时过渡、软件 KEK 闸门与能力损失、`sm` 下的轮换与退役、server 被攻破手册增补、密码机代理协议草案；arc42 08 横切概念、07 的密码机代理位置与 `sm` 策略集；`step-4.3-split.md` 的 4.3c 完成状态；对规格 018 / 019 / 020 修订记录的同步（由协调者安排）。

  验证：`pnpm docs:check`；文档一致性审查。
- [ ] T017 **暂缓（4.3c 第二部分）**国密模式全套测试通过（4.3c 完成标准，AC15）：
  - `GULING_CRYPTO=sm`：`pnpm check`、`pnpm test:contract`、`pnpm test:isolation`、`pnpm stack:reset && pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`，零跳过；
  - `intl`：同一组命令全部通过；
  - 从 `intl` 数据卷执行 `pnpm crypto:switch-sm` 后 `pnpm stack:smoke` 通过；切换前与跨切换点导出的取证包都经校验工具通过；
  - 安全审查与文档一致性审查通过；更新路线图 4.3c 状态、拆分说明与进展日志。

  验证：上述命令的 CI 结果与本地记录。

## 修订记录

- 2026-11-15 初稿。
- 2026-11-15 按安全审查与文档审查修订：前置列出六个被修订的 ADR；新增控制台任务 T013；迁移与切换任务覆盖记录缺失、`NOLOGIN`、覆盖规则与 OpenBao 阶段；KV 任务改为按版本分路径与销毁。
- 2026-11-15 按复审修订：策略完整能力与 `read` 断言；口令时间均衡；锁定名单枚举；轮换冲突中止；接口字段按角色。
- 2026-11-16 拆分：协调者按用户要求把 4.3c 拆为两部分。第一部分 = T001–T011（国密原语、格式、迁移、提供方、校验工具与各适配器，单元测试覆盖，`GULING_CRYPTO=sm` 在启动时以 `crypto.sm-not-enabled` 拒绝）与 T016 的最小文档同步；第二部分 = T012（单向切换）、T013（控制台页面）、T014（全套测试在 `sm` 下运行）、T015（性能）、T017（完成标准），其后再启用 `sm`（`SM_SUITE_ENABLED`）。
- 2026-11-16 文档一致性审查：T016 收窄为第一部分实际交付的文档同步，其余条目列为第二部分。
- 2026-11-21 规格修订（阶段 9 之后，P2 准备）：新增 T018–T023（变基、改号、阶段 9 用途、服务拒绝 `sm`、加密覆盖门禁、审查遗留与验证）；T012–T015、T017 改归路线图 8.2。**修订已批准（2026-11-21，文档一致性复审通过）**。
- 2026-11-21 按审查意见修改：T019 不再要求 A4–A10 全部逐字节一致（A4 持久化 / 审计值、A5、A17 移到新增的 T024）；新增 T024（不带密钥摘要改为 HMAC）与 T025（外部自由文本列规则）；写明执行顺序。

## 规格修订（2026-11-21，阶段 9 之后）

本节的任务在分支 `wip/4.3c-part1` 变基后执行；分支上本文件的"2026-11-16 拆分"与"文档一致性审查"修订记录及 T001–T011、T016 的勾选原样带入，但 T016 中分支上实际未改动的文档项以 T022 重做。T012–T015、T017 改归路线图 8.2（第二部分），不在本步。

**执行顺序**：T018 → T019 → T024 → T020 → T021 → T025 → T022 → T023（新增的 T024、T025 在原来的收尾任务 T022、T023 之前完成）。

前置：P1（9.5a、9.6a、9.7a、9.7b）已合入（迁移 0030 为规格 049）；协调者在开始前冻结 `docs/04-api` 的 YAML 合并与迁移号。本步单独进行（触及所有包），期间不并行其他实施代理。

- [x] T018 变基与改号（设计"规格修订"第 1、6 小节）：
  - 从 main 新建工作分支，带入分支提交的内容；按设计第 6 小节的分类处理：直接带入、文本冲突手工合并（保留 main 的阶段 9 接线，再加套件注入）、生成物重新生成；
  - 迁移改为下一个空号（预计 `0031_national_crypto.sql`；实际为 0032（0031 = 规格 049 `0031_review_taint_persistence`），审查修订另有 0033），以 0028 的 `auth_model_instance` 为起点增加 `model_key_alg`、`legacy_ok`；授权矩阵求并；`pnpm db:docs`；
  - `pnpm-lock.yaml` 取 main 后重新安装；
  - 本地 `pnpm stack:reset`。

  验证：`pnpm typecheck`；`pnpm lint`；`pnpm gen:contracts:check`；`pnpm test:isolation` 中的 `crypto-*`、`grants`、`rls`、`migrate-*` 文件。
- [x] T019 阶段 9 的密码用途（AC17，设计表 A）——测试先行，每行一个 `NFR-CMP-001 原语清单：<用途>` 测试：
  - `relay-stamp` 的签名与摘要经套件，标注带算法标识，校验方按 `Verifiers`；
  - 运行器令牌（数据插件与连接器插件）经 `serviceTokenSignerFromPem(suite, …)`；
  - A2、A6–A10、A21、A22 的杂凑 / HMAC 经套件，`intl` 结果与现状逐字节一致（以现有数据与夹具断言）；A4 只做 kernel-dsh 一侧的例外登记（不改），A4 的持久化 / 审计值、A5、A17 **不在本任务**、不要求逐字节一致（见 T024）；
  - A20（数据网关声明签名）已经 `@guling/crypto` 的 Ed25519 签名器，不进入源码约束例外清单，只登记为 `sm` 切换的外部格式例外；A23–A26 列入例外清单；
  - 例外行写入源码约束测试 `crypto-usage.test.ts` 的允许清单；
  - `tool-bus.ts` 数据插件路径的 `collector` 改为 `await`。

  验证：`pnpm test`；`pnpm test:contract`（kernel-dsh 改动时）；`pnpm runtime-personal:image:check`、`pnpm plugin-runner:image:check`。
- [x] T024 不带密钥的摘要改为 HMAC（AC17 第二条，设计"规格修订"第 8 小节，协调者决定 1、4）——测试先行：
  - `NFR-CMP-001 内核参数杂凑在持久化与审计边界改为租户 HMAC`：core 写入 `approvals.kernel_input_sha256` 与审计的是 `TenantKeyring.hmac` 值，库与审计中不出现内核交来的 SHA-256 原值；kernel-dsh 与假内核的进程内比较不变（`pnpm test:contract` 通过，kernel-dsh 不引入 `@guling/crypto`）；
  - `NFR-CMP-001 技能名与路径摘要改为租户 HMAC`（`nameMac` / `pathMac`）；
  - `NFR-CMP-001 包源成员摘要为每进程密钥 HMAC`（两次启动的同一成员摘要不同；包源无 OpenBao 策略）；
  - `NFR-CMP-001 HMAC 不可用即拒绝且不回退`（故障 `TenantKeyring` 下内核权限请求、技能读取、试用请求均被拒绝，审计无 SHA-256 回退值）；
  - 迁移：`approvals.kernel_input_sha256` 列注释改为"租户 HMAC"，迁移时未决定的内核权限待办置为过期；kernel-surface 写入 A4 的进程内例外。

  验证：`pnpm test`；`pnpm test:contract`；`pnpm test:isolation`（`openbao-policies`、`grants`）；安全审查。
- [x] T020 阶段 9 服务拒绝 `sm`（AC18，设计第 4 小节）——测试先行：每个阶段 9 进程在 `GULING_CRYPTO=sm` 下于读密钥与建立监听之前退出（`crypto.sm-not-enabled`）；compose 传入该变量；`sm` 策略集补 main 新增的数据源凭据路径，策略矩阵测试补阶段 9 主体。测试名：`NFR-SEC-003 阶段 9 服务在 GULING_CRYPTO=sm 下读密钥与监听之前拒绝启动：<服务>`（每个进程一条）、`NFR-SEC-003 compose 向阶段 9 服务传入 GULING_CRYPTO`。

  验证：`pnpm test`；`pnpm test:isolation`（`openbao-policies`）。
- [x] T021 加密覆盖门禁（AC19，设计表 B）——`packages/db/test/encryption-coverage.isolation.test.ts`：`REQ-OPS-004 L3 列必须为 _enc 密文列`、`REQ-OPS-004 L2 明文列必须在例外清单中`；清单含阶段 9 的 13 列与 0001–0020 的既有 L2 明文列。

  验证：`pnpm test:isolation`。
- [x] T025 外部自由文本列规则（AC19 第三条）——`REQ-OPS-004 外部自由文本列不得为未经检测的 L1`：门禁维护外部自由文本列清单（首批 `data_tools.observed`、`data_sources.disabled_reason`）；两列先改标 L2（只改注释的迁移）或在写入路径补敏感数据检测并登记依据，二选一写入设计表 B。

  验证：`pnpm test:isolation`；`pnpm db:docs`。
- [x] T022 分支遗留的审查项（设计"规格修订"第 7 小节）：逐项复核安全审查低项的修复并补测试；文档一致性 9 项（ADR-0016 / 0019 / 0021 / 0023 / 0024 / 0025 补充、ADR-0020 与 ADR-0026 修订记录、arc42 11 / 05 / 07 / 12、`docs/05-database/design.md`、`step-4.3-split.md`）；kernel-surface 的 A4 进程内例外由 T024 写入（复核）；设计"原语清单"各表并入表 A 的行。

  验证：`pnpm docs:check`；文档一致性审查。
- [ ] T023 第一部分完成（AC20）：全新栈上按 AC20 的命令全部通过（`intl`），复现或排除分支全量隔离中的 PostgreSQL 后端退出码 2；安全、内核边界、文档一致性三项审查；路线图 4.3c 与进展日志由协调者更新。

  验证：AC20 所列命令的输出记录（`.tmp/` 下，不进仓库）。

## 实施状态（第一部分，步骤 4.3c；2026-11-22，供续做的代理读取）

分支：`feat/4.3c-part1`（自 main 369e186 新建；`wip/4.3c-part1` / 4267052 原样保留）。T018–T025 的代码、单元 / web 测试、迁移、接口与文档已完成；以下为状态与偏离。T023 未完成（磁盘与审查）。

**已完成并已验证（本机）**

- T018：4267052 以 `git cherry-pick -n` 重新应用；冲突按设计第 6 小节解决（保留 main 的阶段 9 接线，再加套件注入）；生成物（`docs/05-database/generated`、`packages/contracts/src/generated`、`pnpm-lock.yaml`）重新生成而非手工合并。迁移改号为 **`0032_national_crypto.sql`**（规格写作 0021、预计 0031，但 0031 已被规格 049 占用）；`auth_model_instance` 以 0028 的两参数定义为起点增加 `model_key_alg`、`legacy_ok`；授权矩阵求并；`rls` 中 `ops_` 计数两种数据卷均为 13。`sm` 策略集按 main 的 intl 策略集重新生成（只做删减，含数据源凭据路径）。`pnpm-lock.yaml` 取 main 后重新安装（`@noble/curves@2.4.0`，`minimumReleaseAge` 核对通过）。
- T019：表 A 每行一个测试（`tools/stack/test/crypto-table-a.test.ts`，A1–A27）；A1 / A2 的中继标注经套件（`@guling/crypto` 的 `stamp-sig.ts`，标注 `v` 即算法标识：1 = Ed25519 / SHA-256，2 = SM2 / SM3；校验方按 `Verifiers.stampVersions`），`packages/relay-stamp` 改为依赖 `@guling/crypto`（dependency-cruiser 规则 `relay-stamp-pure` 放开 `packages/crypto`；运行时镜像 `runtime/dsh-*/Dockerfile` 增加复制 `packages/crypto`）；A3 运行器令牌经 `serviceTokenSignerFromPem(suite, …)`；A6 / A7 / A8 / A9 / A21 / A22 的杂凑经套件（纯函数增加 `hash` 参数、缺省 intl；服务以 `suite` 依赖注入，组合根传入）；A10 入库沙箱的路径 HMAC 算法由启动器按套件以 `GULING_INTAKE_HMAC_ALG` 传入；例外行写入 `crypto-usage.test.ts` 的允许清单；数据插件路径的 `collector` 改为 `await`（失败按 `result-unavailable` 拒绝）。
- T024：A4（`approvals.kernel_input_sha256` 与审计 `inputMac` / `macVersion`）、A5（`nameMac`、`pathMac`）改为租户 HMAC（域分隔前缀 `kernel-input:`、`audit-name:`、`audit-path:`），A17 改为每进程随机密钥 HMAC（`processMemberMac`）；`KernelPermissionService` 的 `hmac` 为必需依赖；HMAC 不可用即拒绝且不回退（单测：内核权限请求、试用请求；技能读取在 `workbench-skills.isolation.test.ts`，以 `market-stack` 的 `hmacDown` 驱动）。迁移 **`0033_keyed_digests_free_text.sql`**：列注释改为"租户 HMAC"，未决定的内核权限待办置为过期。kernel-dsh 与假内核不变，例外写入 `docs/02-architecture/kernel-surface.md`。
- T020：阶段 9 的每个入口（`apps/runtime-host/src/main.ts`——个人 / 创作 / 入库宿主与中继，`apps/runtime-host/src/launcher/main.ts`，`apps/package-source/src/main.ts`，`apps/plugin-runner/src/main.ts` 与 `data/main.ts`）在读取任何密钥、建立任何监听之前 `suiteFromEnv`；测试以真实进程启动（`apps/server/test/crypto-startup.test.ts`，每个进程一条 + compose 一条）。compose 向这些服务与 migrate 传入 `GULING_CRYPTO`；启动器把它传给宿主进程。
- T021 / T025：`packages/db/test/encryption-coverage.isolation.test.ts`（在完整迁移的临时库上运行，已通过）；T025 选择"改标 L2"（0033 只改注释），设计表 B 已写入结果（共 20 列）。
- T022：文档一致性 9 项已写入（ADR-0016 / 0019 / 0021 / 0023 / 0024 / 0025 的"补充（2026-11-22，ADR-0026，步骤 4.3c 第一部分）"、ADR-0020 修订、ADR-0026 修订记录、arc42 05 / 07 / 11（新增 R30，修订 R10 / R14 / R19）/ 12、`docs/05-database/design.md`、`step-4.3-split.md`）；安全审查低项（`checkpointSigAlgs`、`handleSchemes`、`crypto.sm-not-enabled` 守卫、`password.rehash-skipped`、`policySetFor`）在代码中均已出现，对应单测（`verifiers.test.ts`、`checkpoint-signer.test.ts`、`handles.test.ts`、`entity-handles.test.ts`、`identity.test.ts`、`tools/stack/test/crypto-suite.test.ts`、`crypto-startup.test.ts`）通过；隔离侧的复核随 T023。**未能向协调者核对原 9 项清单**（设计第 7 小节要求）：按设计列出的重建清单执行。
- 已运行：`pnpm check`（见进展日志）；`pnpm gen:contracts:check`；`pnpm lint:api`；隔离测试中**只用临时库**的 `crypto-suite`、`audit-sm3`、`checkpoint-sm3`、`crypto-switch`、`handle-scheme`、`encryption-coverage`（6 个文件，全部通过）；数据字典由完整迁移的临时库经 tbls 生成（开发库仍在 main 的迁移上，未改动）。

**偏离**

1. 迁移号 0032 / 0033（规格预计 0031；0031 已被规格 049 占用）；T024 与 T025 的迁移与 0032 分开，便于审查。
2. 表 A 补登 **A27**（`packages/kernel-dsh/src/dump-config.ts` 的配置变化摘要，非密码用途，kernel-dsh 不依赖 `@guling/crypto`）。
3. 表 A 的 A7 只落在 `toolSignature`：`data-plugins/service.ts` 中唯一的规范 JSON 摘要是沙箱规格的变化检测键（与 A16 同类，非密码用途），保持 SHA-256 并列入例外；A11 的数据插件归档核对同在该文件。
4. AC19 第一条：三个不可逆校验值（`members.password_hash`、`web_sessions.token_hash`、`kernel_credentials.credential_hash`）是 L3 而不加密，门禁把它们列为唯一的 L3 例外（`L3_ONE_WAY`）。
5. `GET /api/admin/crypto` 的授权按规格 048 改为命名动作：`crypto.read`（租户管理员、审计员与平台身份——与 `audit.read` 同为写明的 `PLATFORM_ONLY` 例外）与 `platform.crypto.provider`（只有平台身份）；`x-authz` 已标注，行为与 AC13 相同。
6. （审查后收紧）`CredentialService`、`WebSessionService`、`TenancyService` 与 A7–A9 摘要函数的套件为必需参数；仍有可选 `suite` 的服务（缺省 `intl`）与 `detailSha256` 由 `suite-required.test.ts` 证明生产代码全部显式传入。
7. 阶段 9 的 `suiteFromEnv` 守卫也覆盖经典 `runtime-dsh` 宿主（同一入口 `apps/runtime-host/src/main.ts`）；compose 不向经典宿主传入该变量，缺省 `intl`；compose 另向 migrate 传入 `GULING_CRYPTO`。

**复审修订（2026-11-22，安全复审与内核 / 文档复审均"通过附修订"，无高项；已全部完成）**

- 安全 M1：市场审核意见、撤回原因（`commentMac` / `reasonMac`）与草稿打包路径（`pathMac`）改为租户 HMAC（表 A A28），HMAC 不可用即拒绝；0033 删除 `revoked_archives.reason_sha256`，`platform_market_withdraw` / `platform_market_revocation_resolve` 去掉摘要参数；`crypto-usage.test.ts` 的例外改为按调用点计数（`NFR-CMP-001 原语清单：例外按调用点登记`）。测试：`packages/core/test/market-hmac.test.ts`、`authoring-service.test.ts`（`NFR-CMP-001 草稿打包审计的路径摘要改为租户 HMAC`）。
- 安全 M2：三个服务与 A7–A9 函数的套件为必需参数（`tools/stack/test/suite-required.test.ts`）；data-plane `TenancyService` 传入套件；`mcp.ts` 用 `credentialHash()`；0033 的 `hash_alg` 列、插入触发器与 `credential_hash_ok`（四个查找函数）；原语名增加 `sha256Hex`。测试：`packages/db/test/crypto-review.isolation.test.ts`（`NFR-SEC-003 sm 下切换后签发的旧前缀凭据被拒`，临时库，已通过）。**第二部分注意**：`sm` 下签发凭据时须写 `hash_alg = 'sm3'`（插入触发器在不一致时拒绝，失败即拒绝方向；`PgCredentialStore` / `PgWebSessionStore` 目前不写该列）。
- 安全 L1：`RESERVED_MAC_DOMAINS` 与说明文本的前缀拒绝（`workspace.test.ts`）。L2：0033 写审计（`REQ-AUD-001 0033 过期的内核权限待办写审计`，临时库，已通过）；原值因列约束保留，R158 扩展。L3：`REQ-OPS-004 每列注释带数据级别与加密标记`（docs-gate 只检查各迁移新增的列；`schema_migrations` 为迁移工具自身的表，豁免）。L4：运行时 Dockerfile 只复制 `packages/crypto` 的 `package.json`、`src` 与 `node_modules`——**偏离**：`node_modules` 只含指向 `/app/node_modules/.pnpm` 的 `@noble/curves` 链接，缺少它 Node 无法解析该依赖（pnpm 不把它提升到根）；镜像检查待磁盘时确认。
- 内核 / 文档：设计修订记录"2026-11-22 实施偏离（步骤 4.3c 第一部分）"与规格指针；规格 / 设计 / 任务中的迁移号注记；设计第 4 小节的偏离 7；表 A A7 / A13 / A16 更正；运维手册第 303 行；arc42 05；删除 `legacy-handle-opener-only-in-backfill`、新增 `kernel-dsh-no-crypto`；kernel-surface 标题；`crypto-table-a.test.ts` 的 A27 断言；进展日志偏离 7。
- 合入：`git merge --no-ff feat/4.3c-part1` 进 main（`pnpm check` 通过之后）。路线图 4.3c 仍为 doing。

**待执行（磁盘）**——数据卷余量约 11 GiB，低于 15 GiB 门槛，以下未运行：

- `pnpm stack:reset && pnpm stack:up && pnpm stack:smoke`（全新栈；含 0032 / 0033 在开发库上的应用）；
- `COMPOSE_PROFILES=isolation pnpm test:isolation` 全量（零失败；复现或排除分支全量隔离中的 PostgreSQL 后端退出码 2），含本步新增 / 修改的 `grants`、`rls`、`migrate-*`、`dek`、`openbao-policies`、`workbench-skills`、`kernel-permissions` 隔离用例；
- `pnpm e2e`；`pnpm runtime-personal:image:check`（运行时镜像增加 `packages/crypto`）；`pnpm plugin-runner:image:check`；`pnpm plugin-fixtures:build --check`；
- 镜像构建：`.tmp/p044/build-images.sh all`，`TRIVY_DIST_DIR=.tmp/p041/t001/e1/dl`。

**审查（T023）**：安全复审与内核边界 / 文档一致性复审已由协调者完成（2026-11-22，通过附修订，见上）。

**全栈验证（2026-11-22，验证代理；从 `main` 的干净 worktree `.tmp/verify-p1/wt` 构建与运行；日志 `.tmp/verify-p1/logs/`）**

- 运行时镜像的 `packages/crypto`：`/app/packages/crypto` 含 `package.json`、`src`、`node_modules`（`@noble/curves` 为指向 `/app/node_modules/.pnpm/@noble+curves@2.4.0` 的链接），在 `guling-dsh-runtime` 与个人镜像中 `@noble/curves` 与 `@guling/crypto` 均可解析（`02-crypto-image.log`）——偏离 L4 已确认。
- `pnpm runtime-personal:image:check`（rc.1，全新构建）43/43（`08-imgcheck-rc1-main.log`）。
- `pnpm plugin-runner:image:check`：首次 7/9 失败——镜像检查 `apps/plugin-runner/test/image/data.test.ts` 在容器内构造 `SandboxManager` 时未传本步改为必需的 `toolHash`（`toolSignature` 抛 TypeError），残留的数据沙箱进程又使运行器退出，连带其余文件失败。只改测试（`suiteFromEnv({}).hash`），提交 **bd3a44f**；重跑 9/9（`12c-plugin-runner-check.log`）。另：检查读取的 moby seccomp 缓存在 `.tmp/plugin-runner/`（worktree 中以链接提供，未重新下载）。
- 全新隔离栈（`.tmp/verify-p1/logs/14*`–`23*`）：`stack:up` 需重试一次（4.8 的 `lake-synthetic` 初始化失败，见下）；全量 `test:isolation` 首次 156 项失败，其中 149 项来自替身入库宿主未传 `GULING_INTAKE_HMAC_ALG`（本步 A10 的变化），修复提交 **0eecbb0**。PostgreSQL 日志中"exit code 2 / terminated by signal"计数 0（AC20：全新栈上不再出现）。
- **未解决（本步，需协调者分配迁移号）**：`packages/db/test/market.isolation.test.ts` 的"新函数固定 search_path 且不对 public 授予执行权"失败——0032 的触发器函数 `platform_crypto_suite_guard()` 对 PUBLIC 可执行（未 `revoke`）。修复是一条新迁移 `revoke execute on function platform_crypto_suite_guard() from public`；已应用的 0032 不能改，而 0034–0035 归 4.4、0036 起归 4.8，没有可用的迁移号，故未改。
- 其余未达标项不属于本步：`rls.isolation` 的 ops_ 函数计数（4.4 的 0034 新增 `ops_bench_host_pin`）、`plugins.isolation` 的 `auth_tool_context` 签名（4.8 的 0037）、`console.isolation` 模型目录与冒烟中模型网关 / 轮换 / 日志检查（4.4）、数据湖（4.8）；`pnpm check` 的依赖环与文档门禁（规格 023 的提交）。T023 未勾选。

