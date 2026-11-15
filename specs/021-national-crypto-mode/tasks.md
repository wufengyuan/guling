---
status: approved (autonomous, 2026-11-15)
spec: 021-national-crypto-mode
---

# 任务

前置（硬性）：

- 步骤 4.3a（规格 019，迁移 `0018_service_roles.sql`）与 4.3b（规格 020，迁移 `0019_envelope_encryption.sql`、`0020_drop_plaintext.sql`）已合入，存量明文为零。
- 本规格与设计已批准；ADR-0026 为 accepted，其"对既有 ADR 的修订"已写入被修订的六个 ADR：ADR-0016、ADR-0019、ADR-0021、ADR-0023、ADR-0024、ADR-0025（与 spec.md 的硬前置一致）；ADR-0020 的修订记录已增加 `glm4_` 一行。

每项任务先写失败的测试，再实现；测试名以需求编号开头。草稿与原型只放在仓库内已忽略的 `.tmp/` 下。

- [ ] T001 清理与实测定稿：
  - 删除 `LegacyHandleOpener`、句柄回填子命令与对应的 dependency-cruiser 例外（规格 020 的约定）；发布说明写明"须先经 4.3b 版本升级"；
  - 在 CI 镜像中复核设计"现状盘点"：Node 的 SM 原语，数据库 `pgcrypto` 的 SM3、审计插入与检查点覆盖查询的耗时，OpenSSL 命令行版本，Transit 不支持国密，KV v2 对已有路径的 `create` 是否被拒（不成立则采用 `cas = 0`），`destroy` 后读取的返回，Transit 批量 HMAC 的 P95（只记录）；
  - 核对推荐曲线签名示例的标准出处；
  - 结果记入进展日志。

  验证：`pnpm check`；进展日志记录。
- [ ] T002 接口：`docs/04-api/openapi/internal.yaml` 新增 `GET /api/admin/crypto`（`getCryptoSuite`、`CryptoSuiteInfo`、授权说明）与 `AuditArchive.fingerprints[]` 的 `alg`、`fingerprintAlg`；`data-plane-internal.yaml`、`server-internal.yaml`、`model-gateway.yaml`、`docs/04-api/mcp/` 的说明；运行 `pnpm gen:contracts`（NFR-CMP-001、REQ-OPS-004）。

  验证：`pnpm gen:contracts:check`；`pnpm lint:api`；`apps/server/test/openapi-routes.test.ts`。
- [ ] T003 迁移 `0021_national_crypto.sql`——测试先行：
  - `crypto-suite.isolation.test.ts`（有 / 无租户两种数据卷、记录缺失时的拒绝、`crypto_suite_init('sm')` 在有租户时被拒）、`audit-sm3.isolation.test.ts`、`checkpoint-sm3.isolation.test.ts`（含覆盖规则）、`handle-scheme.isolation.test.ts`、`crypto-switch.isolation.test.ts`（从 `pg_roles` 枚举锁定名单、只恢复被改动的角色、`NOLOGIN`、过程内复查、故障注入、`--resume` 所需的 `switch_phase` 与 `switch_locked_roles`），`dek.isolation.test.ts` 增补；
  - 迁移按设计"数据改动"：`pgcrypto` 专用模式与 `guling_sm3`、`platform_crypto_suite`、各列与约束、触发器与函数（含 `ops_model_key_versions()` 按算法返回）、审计守护、授权矩阵增量；每个新列注释标注数据级别与是否加密。

  验证：`pnpm test:isolation`（两种模式）；`pnpm db:docs`；`pnpm docs:check`。
- [ ] T004 依赖与对称原语——测试先行（`sm-primitives.test.ts`、`aead2.test.ts`）：引入 `@noble/curves@2.4.0`（精确版本，提交说明写明理由与被否决的方案）；dependency-cruiser 规则 `noble-only-in-crypto`；`sm-primitives.ts`、`aead2.ts`。

  验证：`pnpm test`；`pnpm lint`。
- [ ] T005 SM2——测试先行（`sm2.test.ts`、`sm2-interop.test.ts`）：国标向量、反例矩阵、对冲 `k`、私钥范围、导出集合、PEM / DER 读入；OpenSSL 双向互操作（CI 中缺少即失败）；实现 `sm2.ts`、`sm2-internal.ts`；**单独一轮安全审查**，意见处理完再进入 T006。

  验证：`pnpm test`；安全审查记录。
- [ ] T006 套件、自检与模式选择——测试先行（`suite.test.ts`、`crypto-startup.test.ts`、`crypto-usage.test.ts`、`verifiers.test.ts`）：`suite.ts`、`selftest.ts`、`Verifiers`；各服务组合根核对平台记录（含 `finalized_at`）、运行自检、注入套件；server、data-plane、网关 60 秒复读；`tools/stack` 在新数据卷上于第一个租户之前调用 `crypto_suite_init`。

  验证：`pnpm test`；`pnpm test:isolation`。
- [ ] T007 审计链、检查点 `v: 3` 与会话事件摘要——测试先行（`audit.test.ts`、`archive-checkpoint.test.ts`、`archiver-sm.test.ts`、`checkpoint-signer.test.ts`；`archive-kat.ts` 与 `tools/forensics/test/kat.json` 增加 SM3 向量）：核心链校验（`alg-switch-missing`、`alg-downgrade`）与覆盖规则；`v: 3`、`hashAlg`、`-sm3` 版本字符串；`audit-ack.ts` 按套件；`Sm2CheckpointSigner` 与双算法 `CheckpointKeyring`（`peer-public-keys` 中的 SM2 服务令牌公钥）。

  验证：`pnpm test`；`pnpm test:isolation`（两种模式）。
- [ ] T008 取证包 v2 与离线校验工具——测试先行（`verify-sm.test.ts`、`sm2-parity.test.ts`；规格 018 的篡改用例在 v2 包上重做；切换后 Ed25519 v2 检查点；`P = G`、`P = −G`、无穷远点、压缩与混合 SPKI、非规范 base64url）：`package-seal.ts` 与 `archive/forensic.ts` 的 v2；`verify.ts` 的纯 `BigInt` SM2、SPKI 与 base64url 规范性、算法分派、单调性与覆盖规则、运行时检查；仍只引用 `node:` 内置模块。

  验证：`pnpm test`；`pnpm lint`（`forensics-node-only`）。
- [ ] T009 列加密 `alg = 2` 与 `CryptoProvider`——测试先行（`column-cipher.test.ts`；`provider-contract.ts`、`soft-sm-provider.test.ts`、`fake-hsm-provider.test.ts`、`soft-kek-gate.test.ts`；`openbao-policies.isolation.test.ts` 增补）：
  - `column-cipher.ts` 按 `alg` 分派；`provider.ts`、`SoftSmProvider`（按版本分路径、`state` 在条目数据中、不读 metadata）、`FakeHsmProvider`、`ProviderDekWrapper`；
  - 独立的指令 HMAC 密钥与 `hmacSm3`；
  - OpenBao 策略：`intl` 策略集的增量（每条新模式写出完整能力，见设计策略表）与 `sm` 策略集（`deploy/compose/openbao/policies/sm/*.hcl`）；策略矩阵测试断言各主体对自身条目的 `read`；
  - 轮换遇到已存在的 `v<N+1>` 即中止告警（`secrets-cli.test.ts`）；
  - `pnpm secrets:init-sm`、`secrets:rotate tenant-kek-sm|instruction-hmac-sm`、`secrets:retire tenant-kek-sm`（`destroy`）、`secrets:retire model-token-sm2`、`crypto:rewrap` 软件路径；规格 019 的 `secrets:retire model-token` 按 `model_key_alg = 'ed25519'` 过滤；
  - 软件 KEK 闸门。

  验证：`pnpm test`；`pnpm test:isolation`。
- [ ] T010 句柄方案 2——测试先行（`handles.test.ts`、`handles-sm.test.ts`）：`HandleKeyring` 按方案；两个指纹；`handle_scheme_pin`；解析时校验方案。

  验证：`pnpm test`；`pnpm test:isolation`。
- [ ] T011 凭据与口令——测试先行（`crypto.test.ts`、`identity.test.ts`、`auth-service.test.ts`、`sessions-credentials.test.ts`、`oidc-login.test.ts`、`service-token.test.ts`、`model-token.test.ts`、`token-transition.test.ts`）：
  - `Sm2TokenSigner`、`mcp-kit` 与连接器的 `suiteFromEnv`；
  - `glm4_`、网关分类与 `model_key_alg` 核对、server 写 `model_key_alg`；
  - `gws2_` / `gls2_` 与过渡查询；
  - 口令按前缀分派、`scrypt$` 情形的伪 PBKDF2-SM3 时间均衡（三种账户 KDF 工作量相同的测试）、`needsRehash` 与登录后重算、`pnpm crypto:legacy-report`；
  - OIDC 状态 Cookie `v2.`、主体 HMAC-SM3 与存量绑定改写。

  验证：`pnpm test`；`pnpm test:isolation`；`pnpm test:contract`（`sm`）。
- [ ] T012 单向切换与过渡——测试先行（`tools/stack/test/crypto-switch.test.ts`；`crypto-switch.isolation.test.ts`；`openbao-policies.isolation.test.ts` 的 `sm` 策略集用例）：`pnpm crypto:switch-sm`（前置检查、数据库阶段存储过程、OpenBao 阶段与验证、`crypto_suite_finalize`、`--resume`）；server 的滚动重启任务；冒烟 `cryptoSuiteCheck` 与 `cryptoSwitchCheck`。

  验证：`pnpm test`；`pnpm test:isolation`；`pnpm stack:smoke`。
- [ ] T013 控制台——测试先行（`apps/server/test/crypto-info.test.ts`、`apps/workbench/test/console/AuditPage.test.tsx`、`apps/workbench/test/console/console.test.tsx`）：server 实现 `GET /api/admin/crypto` 与授权（`provider` / `softKek` 只返回给平台管理员）；`ArchivePanel.tsx` 的指纹算法与套件；`TenantSettingsPage.tsx` 的密码套件卡片；`api/admin.ts`、`i18n/zh.ts`。

  验证：`pnpm test`；`pnpm e2e`（两种模式）。
- [ ] T014 全套测试在 `sm` 下运行：测试辅助经 `testSuite()`，断言改为套件能力的函数；`tools/stack/src/zero-skip.ts` 与 `zero-skip.test.ts`；CI 矩阵 `crypto: [intl, sm]`；`GULING_CRYPTO=sm pnpm stack:up` 自动执行 `secrets:init-sm` 与 `crypto_suite_init('sm')`。

  验证：`GULING_CRYPTO=sm pnpm check`、`pnpm test:contract`、`pnpm test:isolation` 零跳过。
- [ ] T015 性能：`pnpm bench:crypto` 增加 SM 各项；`pnpm bench:pep` 两种模式同机比较；口令校验、审计插入与检查点覆盖查询的测量。

  验证：满足 AC14，数值记入进展日志。
- [ ] T016 文档同步：设计"需要同步的文档"的全部条目（合规对照、运维手册、风险 R30 与 R10 / R14 / R19 修订、术语表、ADR-0020 的修订记录；对规格 018 / 019 / 020 修订记录的同步由协调者安排）。

  验证：`pnpm docs:check`；文档一致性审查。
- [ ] T017 国密模式全套测试通过（4.3c 完成标准，AC15）：
  - `GULING_CRYPTO=sm`：`pnpm check`、`pnpm test:contract`、`pnpm test:isolation`、`pnpm stack:reset && pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`，零跳过；
  - `intl`：同一组命令全部通过；
  - 从 `intl` 数据卷执行 `pnpm crypto:switch-sm` 后 `pnpm stack:smoke` 通过；切换前与跨切换点导出的取证包都经校验工具通过；
  - 安全审查与文档一致性审查通过；更新路线图 4.3c 状态、拆分说明与进展日志。

  验证：上述命令的 CI 结果与本地记录。

## 修订记录

- 2026-11-15 初稿。
- 2026-11-15 按安全审查与文档审查修订：前置列出六个被修订的 ADR；新增控制台任务 T013；迁移与切换任务覆盖记录缺失、`NOLOGIN`、覆盖规则与 OpenBao 阶段；KV 任务改为按版本分路径与销毁。
- 2026-11-15 按复审修订：策略完整能力与 `read` 断言；口令时间均衡；锁定名单枚举；轮换冲突中止；接口字段按角色。
