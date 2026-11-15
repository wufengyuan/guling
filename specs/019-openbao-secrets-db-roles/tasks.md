---
spec: 019-openbao-secrets-db-roles
---

# 任务

前置（硬性）：

- 步骤 4.2（迁移 0015、0016）与步骤 4.5（规格 018，迁移 `0017_audit_archive.sql`、archiver、SeaweedFS 4.53）已合入；
- 本规格与设计已批准，ADR-0024 为 accepted。

- [x] T001 实测（`experiments/openbao-4.3a/`，只用合成值）。设计"待决问题"第 1 条全部项目，每项结论写回设计，不符即先修订设计。

  验证：实验脚本退出码与记录。
- [x] T002 授权语句清单——测试先行（REQ-OPS-004 / NFR-SEC-001）：
  - 以所有者开启 `log_statement=all` 跑 data-plane、网关、server、archiver 的集成测试，提取各服务实际访问的表、列与函数，与设计授权矩阵比对，差异回到设计；
  - 写 `packages/db/test/grants.isolation.test.ts`（允许、拒绝、矩阵外无授权、data-plane 逐列读不到 L3 列）与 `roles.isolation.test.ts`（`guling_bao` 自授予 + `SET ROLE`、`pg_auth_members` 基线、迁移不改校验值），此时应失败。

  验证：`pnpm test:isolation` 中两个文件失败且失败原因正确。

  实现偏离：语句清单改为按代码路径逐个仓储提取（在共享本地栈上开启 `log_statement=all` 会把参数值写进日志，被拒绝），由各服务角色下的隔离测试、冒烟与 `pnpm e2e` 验证（设计修订记录）。
- [x] T003 迁移 `0018_service_roles.sql`：
  - 角色幂等创建与属性校正（不触碰口令）、`guling_bao` 的 `ADMIN OPTION`；
  - 授权与收回按矩阵（列级）；
  - `kernel_instances.model_key_version`（L1 注释）、`ops_model_key_versions()`；
  - data-plane 读取方法写出列名；
  - `pnpm db:docs`；`docs/05-database/design.md`。

  验证：T002 测试通过；`pnpm docs:check`。
- [x] T004 `packages/secrets`——测试先行（假 OpenBao，HTTPS）：
  - `OpenBaoClient`（`node:https`、只信任 OpenBao CA、TLS 1.3、不跟随重定向）；
  - 令牌续期、重新登录、访问器日志；
  - 探测与 `sys/health` 全状态归类、`lookup-self`、不可达上限、致命回调；
  - 配置校验（默认 openbao、生产拒绝文件后端、`SECRETS_MAX_STALENESS` 范围）；
  - `FileSecretSource`；core 端口；dependency-cruiser 规则。

  验证：`pnpm test`（`fail-closed.test.ts`、`tls.test.ts`、`file-backend.test.ts`、`approle.test.ts`）。
- [x] T005 `packages/db` 连接池：
  - 函数式口令、`28P01` 重读一次、`maxLifetimeSeconds`；
  - `roles.isolation.test.ts`：持续请求下强制轮换 0 失败、pg_hba 来源（IPv4 / IPv6 / 套接字）、语句日志无明文口令、`.env` 旧口令失败。

  验证：`pnpm test:isolation`。
- [x] T006 实例模型凭据 v3——测试先行：
  - v3 铸造与校验；`glm_` 前缀拒绝（含 MAC 有效者）；
  - **同一改动中**删除 v2 与 `MODEL_TOKEN_KEY` 的全部用法；
  - server 实例启动经 `TransitSigner`、写 `model_key_version`、启动对账重启无版本实例；
  - 网关公钥集合每 60 秒整体替换。

  验证：`pnpm test`；`pnpm test:contract`（经 runtime-host）。
- [x] T007 模型网关——测试先行：
  - `ModelKeySource`（只取 RLS 下本租户目录行的 `key_ref`、前缀校验、按（租户、路径）缓存、失败 503 与告警）；
  - 后端请求 `redirect: 'error'`（修复现有缺陷）；
  - 外部 TLS 不信任本地 CA；
  - `model-gateway.yaml`、`internal.yaml`；`pnpm gen:contracts`。

  验证：`pnpm test`；`redirect.test.ts`、`tls-trust.test.ts`；隔离泄漏扫描。
- [x] T008 组合根接线：
  - server、data-plane、网关、archiver 改从 OpenBao 读取；OIDC `clientSecretRef`（配置校验与规格 016 修订）；
  - server 创建租户时创建 `guling-tenant-<id>`（失败即 503）；
  - archiver 的 Transit `CheckpointSigner`（返回值先验证）与公钥集合（含历史包）。

  验证：各应用单测与 `config.test.ts`；`archiver-transit.test.ts`；`pnpm test:isolation`。
- [x] T009 部署：
  - `deploy/compose/openbao/config.hcl`、`config-bootstrap.hcl`、`policies/*.hcl`；
  - compose：openbao（`baodata`、`baoaudit`、健康检查）、postgres（`POSTGRES_PASSWORD_FILE`、`hba_file`、`password_encryption`）、migrate 固定地址 172.30.10.15、各服务 secret 与环境变量、`depends_on`；dev-ports 去掉 OpenBao 目标；
  - `deploy/compose/postgres/pg_hba.conf`；`01-roles.sh` → `01-extensions.sh`；
  - `tools/stack/src/openbao.ts`：设计"启动顺序"全部步骤，含存量数据卷分支、`skip_import_rotation` 拒绝、`guling_bao` SCRAM 校验值、迁移标记；
  - `tools/stack/src/env.ts`：不再生成已删除的键，`writeGenerated` 跳过已迁移项并删除其文件；
  - SeaweedFS `security.toml`（`pki-seaweed/`、`allowed_commonNames`、JWT）与续期。

  验证：`tools/stack/test/openbao.test.ts`、`env.test.ts`、`compose-secrets.test.ts`、`seaweed-security.test.ts`；`pnpm stack:reset && pnpm stack:up`。
- [x] T010 运维命令 `pnpm secrets:*`：
  - `rotate`（含 `approle` 按访问器吊销）、`retire`、`model-key`、`platform`、`snapshot`、`restore-drill`、`renew`；
  - `pnpm stack:dev-secrets`。

  验证：`tools/stack/test/secrets-cli.test.ts`、`snapshot.test.ts`；手动在本地栈执行每个轮换命令后请求照常。

  实现偏离：快照测试并入 `tools/stack/test/secrets-cli.test.ts`（`REQ-OPS-004 快照（规格 019 AC15）`）；轮换后请求照常由冒烟 `rotationCheck` 验证。
- [x] T011 冒烟扩充：
  - `openbaoCheck`、`openbaoAuditFailClosedCheck`、`approleBindingCheck`、`modelKeyRefCheck`、`openbaoSealCheck`、`seaweedGrpcMtlsCheck`、`pg_auth_members` 基线检查；
  - 网络检查加入 OpenBao 外网探测与 dev-ports 目标变更；
  - 日志与 `docker inspect` 扫描的秘密集合扩充（AC11）；
  - 执行 `pnpm secrets:restore-drill` 并记录。

  - `capabilitiesCheck`（AC16）；`cmdline-leak.test.ts`（AC11）。
  - 存量数据卷的可复现运行（AC1）：检出 4.3a 之前的提交 → `pnpm stack:reset && COMPOSE_PROFILES=sso pnpm stack:up` → 建立合成句柄与一个 SSO 绑定、生成一个检查点并记录指纹 → 切换到 4.3a 的提交（不清数据卷）→ `COMPOSE_PROFILES=sso pnpm stack:up && pnpm stack:smoke` → 断言句柄可解析、指纹不变、SSO 成员可登录、旧检查点可验证、`.env` 旧口令失效。步骤写成脚本 `tools/stack/scripts/pre-43a-upgrade.sh`，结果记入进展日志。

  验证：`pnpm stack:smoke` 从干净数据卷通过；上述存量数据卷运行通过。

  实现偏离：`cmdline-leak` 测试位于 `packages/secrets/test/cmdline-leak.isolation.test.ts`（需要本地栈）；存量数据卷运行以 git worktree（`.tmp/pre43a`）共享本检出的 `.env` 与 `.generated`。
- [x] T012 `packages/secrets/test/openbao-policies.isolation.test.ts`（规格 020 调整的路径，落入 isolation 项目的 include）：对本地 OpenBao 逐主体逐路径的允许与拒绝（规格 AC3 全部条目，含 Transit 锁定、租户 KEK 创建限制、运维参数白名单、默认策略缺席、KV 删除 / 销毁拒绝）。

  验证：`pnpm test:isolation`。
- [x] T013 文档同步（进展日志与路线图状态由协调者更新）：设计"需要同步的文档"全部条目（含 R19 备份措辞与新增风险）；ADR-0024 接受时把 `amends` 文本写入 ADR-0019 / 0020 / 0023；进展日志；路线图状态由协调者更新。

  验证：`pnpm docs:check`。
- [ ] T014 完成的定义（除安全审查、文档一致性审查与提交外均已执行，结果见实现报告）：
  - 运行 `pnpm check`、`pnpm test:contract`、`pnpm test:isolation`；
  - `pnpm stack:reset && pnpm stack:up && pnpm stack:smoke`；存量数据卷冒烟；封存演练；`pnpm secrets:restore-drill`；`pnpm e2e`；
  - `pnpm bench:pep`（默认与 `BENCH_SCENARIO=handles`）；
  - 安全审查与文档一致性审查；
  - 跳过的检查在提交说明中写明原因与风险。
