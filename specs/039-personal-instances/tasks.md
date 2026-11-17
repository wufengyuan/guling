---
status: approved (autonomous, 2026-11-17)
spec: 039-personal-instances
---

# 任务

## 前置

- 规格 039 的 spec 与 design 已批准；ADR-0044、ADR-0045 已接受（开发阶段）。
- 不依赖暂停的步骤：4.3c、4.10、4.12、5.3、6.1、阶段 7–8。
- 执行者范围已由协调者决定（规格"决定"第 1 条）。

## 实现代理的简报

- 不读取 `deploy/compose/.env`。
- 不执行宿主级 Docker 清理，只操作 `guling` 项目的容器、卷与 slice。
- 临时文件放 `.tmp/`。
- 测试与夹具只用合成数据。
- 原型目录 `experiments/px-gates*` 只读参考，产品代码不引用它们。

## 任务

- [x] **T001** 实测（设计 R113、第 3.2 节与第 11 节）：
  - 在 `experiments/px-gates` 的宿主容器中验证 `--file-access-mounts=shared`：宿主在运行中写入只读绑定目录的新文件，以及用 `rename` 替换的文件，沙箱能否读到；
  - 用 strace 得到个人宿主相对 `plugin-runner.json` 需要增加的系统调用；
  - 测量数据 tmpfs 的页计入哪个 cgroup（启动器、沙箱，还是容器根），据此确定 `mem_limit` 与 `HOST_DATA_BUDGET_MIB`；
  - 验证 `setpriv` 以非 root、无能力启动宿主进程后，宿主进程仍能监听自己的 Unix 套接字与中继套接字；
  - 验证 Node `child_process` 的 IPC 通道能把 socketpair 的一端（`runsc` 的 stdio）交给降权后的宿主进程，且 runsc 在 socketpair 作为 stdio 时正常运行（N1）。
  - 结论写入设计"实测"一节；不成立的项按风险表的备选方案修订设计，并重新评审。
  - 关联：REQ-SES-010；验证：脚本输出与结论记录。
- [x] **T002** 接口 YAML（设计"接口改动"），改完运行 `pnpm gen:contracts`。
  - 关联：REQ-SES-010、REQ-EGR-005；验证：`pnpm gen:contracts:check && pnpm lint:api`。
- [x] **T003** 迁移 `0023_personal_instances.sql`，迁移注释标注级别与加密，改完运行 `pnpm db:docs`。先写 `packages/db/test/personal-instances.isolation.test.ts`，覆盖：
  - 部分唯一索引：同键已有 `ready` 或 `draining` 的行时，插入第二行失败；`stopped` 的行不阻挡；
  - 身份列（`instance_class`、`member_id`、`space_id`、`purpose`、`host_id`）不可修改；
  - `personal_host_release` 把原租户的实例标为 `stopped`、`data_retained = false`，会话标为 `interrupted`，删除登记，且只授予 `guling_app`；个人实例四元组与 `host_id` 的检查；
  - 执行者放置触发器：插入、改 `instance_id`、实例行缺失三格；
  - `runtime_host_pins` 的 RLS；登记函数不接管另一租户的有效固定；
  - `auth_tool_context` 的 `turn_active`：30 分钟后为假；
  - 全部新函数固定 `search_path`、对 public 撤销执行，按设计授予（授权矩阵测试）；
  - `personal_instance_counts` 拒绝不属于当前租户的参数。
  - 关联：REQ-SES-010、NFR-SEC-008、REQ-TEN-001；验证：`pnpm test:isolation -- packages/db/test/personal-instances`、`pnpm docs:check`。
- [x] **T004** 抽出 `packages/gvisor`：
  - 移入 `apps/plugin-runner/src/{runsc-args,cgroup,hardening,residue,selfcheck}.ts`，期望掩码与父 cgroup 改为参数；plugin-runner 改为从新包导入，行为不变；
  - 新增 `personalOciSpec` 与内核探测（用户命名空间、Yama、`nsdelegate`）；
  - 在 `.dependency-cruiser.cjs` 中加入本包的规则；
  - 先写 `test/personal-oci.test.ts`。
  - 关联：NFR-SEC-008；验证：`pnpm lint`、`pnpm test -- packages/gvisor apps/plugin-runner`、`pnpm plugin-runner:image:check`。
- [x] **T005** `packages/relay-stamp`：
  - 先写 `test/stamp.test.ts`、`test/verify.test.ts`（AC5 的全部拒绝原因）与 `test/valkey.test.ts`。后者用假 RESP 服务器覆盖：OK、`$-1`、错误回复、错类型、多余字节、超时后迟到回复（不得被交给后续请求）、断线（全部未完成请求以 503 失败）；
  - 再实现；
  - 在 `.dependency-cruiser.cjs` 中加入本包的规则。
  - 关联：REQ-EGR-005；验证：`pnpm lint`、`pnpm test -- packages/relay-stamp`。
- [x] **T006** 核心领域（`personal-instances.ts`、`runtime-pool.ts`）：
  - 先写测试，覆盖设计"验证方式"AC1、AC3（驱逐）、AC6（策略）、AC7、AC10 的 core 部分：
    - `involvesPatientData` 的完整判定表；
    - `coalesce(last_turn_ended_at, started_at)`；
    - 名额与宿主容量的加锁；
    - 冷启动复用停止的实例行与宿主；
    - 回收优先选择没有保留数据的宿主；
    - LRU 驱逐。
  - 再实现。
  - 关联：REQ-SES-010、REQ-EGR-005；验证：`pnpm test -- packages/core`。
- [x] **T007** 启动器与个人宿主（`apps/runtime-host`）：
  - 先写 `test/launcher.test.ts` 与 `test/personal-host.test.ts`，覆盖：
    - 类型化请求、多余字段拒绝；
    - OCI 由启动器生成；
    - 路径逐级 `lstat`；
    - 宿主进程退出时清场并以码 70 退出；
    - 启动器不在宿主可写目录内创建、`chown`、`chmod` 或递归删除：`up/` 预置为符号链接、`up/` 内放置符号链接与非空内容时，启动器的建立与删除都不触及链接目标（N1）；
    - stdio 以描述符交付，文件系统上没有 stdio 路径；
    - 密钥由启动器读取、经继承通道交付（N6）；
    - 以新参数重启重新执行 `create` 的全部核对（N4）；
    - 只在宿主为空时接受固定；
    - 数据预算与 `statfs`；
    - 说明文件路径须属于本实例的空间与成员；
    - 内核探测与 `PERSONAL_FORM` 只能降低形态；
    - 自检。
  - 再实现 `src/launcher/`（含 fsops）、`src/personal/`、`sandbox/forwarder.ts`，并在 `.dependency-cruiser.cjs` 中加入 relay 与 launcher 互不依赖的规则。
  - 关联：REQ-SES-010、NFR-SEC-008、REQ-TEN-001；验证：`pnpm lint`、`pnpm test -- apps/runtime-host`。
- [x] **T008** 中继：
  - 先写 `test/relay-parse.test.ts`（PX-E13 的 24 个样本，另加 `Upgrade`、`Expect`，以及查询串、百分号编码、点段）与 `test/relay.test.ts`（AC4 全部用例，含逐跳头、`Host`、阈值告警）；
  - 再由原型改写实现。
  - 关联：REQ-EGR-005；验证：`pnpm test -- apps/runtime-host/test/relay`。
- [x] **T009** 镜像：
  - `runtime/dsh-<版本>/Dockerfile` 增加 `personal` 与 `redteam` 目标（uid 10010 用户、`setpriv`、pnpm 与 bubblewrap 固定、无 setuid 断言）；
  - 生成 `deploy/compose/seccomp/runtime-personal.json`；
  - 新增 `pnpm runtime-personal:image:check`，在真实 runsc 上运行 AC2 / AC3 的镜像用例。
  - 关联：NFR-SEC-008、REQ-SES-010；验证：`pnpm runtime-personal:image:check`。
- [x] **T010** 模型网关：
  - 先写 `apps/model-gateway/test/personal-listener.isolation.test.ts`，覆盖：
    - 标注核对，含 SAN、原始请求目标与实例行 `host_id`；
    - 宿主清单不一致即启动失败；
    - 跨副本重放；Valkey 停止即 503；
    - 只限域内改投。
  - 再实现。
  - 关联：REQ-EGR-005、REQ-EGR-004、NFR-SEC-001；验证：`pnpm test:isolation -- apps/model-gateway`。
- [x] **T011** 数据平面与工具总线：
  - 先写 `personal-listener.isolation.test.ts` 与 `personal-tool-bus.isolation.test.ts`，覆盖：
    - 标注核对；
    - 回合门控三项与"回合外 `tools/list` 放行"；
    - 回合外 MCP `GET` 与 `DELETE` 放行、带请求体即拒且不携带工具结果（N8）；
    - ≤ L2；
    - 执行者放置（PEP）；
    - `delegate_executor` 不在列表中，调用即被拒；
    - `egress-flag-stale` 三格。
  - 再实现，包括 `GET /internal/v1/spaces/{spaceId}/data-profile`。
  - 关联：REQ-EGR-005、NFR-SEC-008、NFR-SEC-001；验证：`pnpm test:isolation -- apps/data-plane`。
- [x] **T012** server：
  - 先写 `personal-instances.isolation.test.ts`（AC1、AC9 回合部分、AC10、AC11、AC16）、`instructions.test.ts` 与 `config.test.ts` 的新用例（每宿主密钥不重复、`PERSONAL_ALLOW_DEV_FORM`、宿主清单）；
  - 再实现以下内容：
    - 个人会话路径；
    - 回合标记与 `clear_all_turn_markers`；
    - 空闲循环；
    - 固定与登记，`personal_host_release`，固定竞争 409 时重选一次、仍失败即 429（N5）；
    - 驱逐；
    - 保留期清理删除实例数据；
    - 管理、成员与租户设置接口；
    - 组合根。
  - 关联：REQ-SES-010、REQ-SES-002、REQ-SES-009、REQ-TEN-002、REQ-AUD-001；验证：`pnpm test:isolation -- apps/server`、`pnpm test -- apps/server`。
- [x] **T013** 内核契约与事件：
  - 假内核与真实 DSH 上的 `REQ-KER-005 ACP initialize 的 clientCapabilities 为空`；
  - `packages/kernel-dsh/test/normalize.fuzz.test.ts`（固定种子，不新增依赖）；
  - `REQ-SES-010 DSH 在回合门控下正常建会话、恢复与关闭`（真实 DSH 经个人监听的门控，N8）。
  - 关联：REQ-KER-005、NFR-SEC-008；验证：`pnpm test:contract`、`pnpm test -- packages/kernel-dsh`。
- [x] **T014** compose 与 `tools/stack`：
  - 网络 `kernel-p1`、`kernel-p2`，宿主与监督进程，网关、数据平面与 server 的改动；
  - Valkey 的 `noeviction` 与 ACL；
  - `isolation` profile 的 `runtime-dsh-prt` 与网络 `kernel-prt`（N3）；
  - 宿主密钥与 mTLS 私钥以 root 0400 的 secret 挂载；
  - 在 `deploy/compose/.generated/personal-tls/` 生成证书与 `personal-hosts.json`；
  - 每宿主的密钥播种到 OpenBao；
  - 冒烟 `personalHostCheck`（含宿主进程读不到密钥文件）、`personalNetworkProbe`（网关只开放 8093、数据平面只开放 8094、server 不开放端口、其他个人宿主不可达）、`valkeyStampAcl`、`personalHostManifest`（缺省与 `isolation` 两个 profile 下清单与 `RUNTIME_HOSTS_PERSONAL` 一致）。
  - 关联：REQ-EGR-005、NFR-SEC-008；验证：`pnpm stack:reset && pnpm stack:up && pnpm stack:smoke`。
- [x] **T015** 红队与 PX-E14 用例：
  - 探针改写到 `apps/runtime-host/test/redteam/`；
  - 写 `e2e/personal/redteam.isolation.test.ts`（NFR-SEC-008 用例 1–6、8，审查 C1（从 prt 与 p1 分别对其他每个个人宿主）/ H1 / H2 / H4，`safe-rm` 不跟随链接）与 `e2e/personal/px-e14.isolation.test.ts`（用例 1 的网关层端到端）；
  - `tools/docs-gate` 增加检查：红队文件中以名称引用的测试必须在仓库中存在。
  - 关联：NFR-SEC-008；验证：`pnpm stack:up --profile isolation && pnpm test:isolation`、`pnpm docs:check`。
- [x] **T016** 工作台 e2e 与基准：
  - `e2e/browser/personal-instance.spec.ts`；
  - `pnpm bench:personal`，结果写入设计"实测"。
  - 关联：REQ-SES-010、NFR-PERF-006；验证：`pnpm e2e`、`pnpm bench:personal`。
- [x] **T017** 文档同步：
  - kernel-surface、arc42 第 5、7 章、运维文档；
  - 在规格 023 与 024 中注明迁移编号顺延（0023 已被占用，恢复时取下一个空号）；
  - 在规格 024 中注明 4.10 须使用 `executor` 类别、交付执行者池、接入封装策略，并补 PX-E14 用例 2 的端到端测试；
  - 确认 CLAUDE.md 常用命令中已有 `pnpm bench:personal` 与 `pnpm runtime-personal:image:check`。
  - 关联：—；验证：`pnpm docs:check`。
- [x] **T018**（命令全部通过；安全、内核边界、文档三项审查及复审通过，2026-11-17） 运行完成的定义中的全部检查：
  - `pnpm check`、`pnpm test:contract`、`pnpm test:isolation`（含 `isolation` profile）；
  - `pnpm runtime-personal:image:check`、`pnpm plugin-runner:image:check`；
  - `pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`；
  - 安全、内核边界与文档一致性三项审查；
  - 更新路线图 9.1 状态与进展日志，跳过的检查写明原因与风险。
  - 关联：全部；验证：上述命令。

## 实施状态（实施代理维护，中断后从这里接续）

- T001 完成：结论与偏差见设计"实测"（说明目录整体挂到 `/data/ws`、seccomp 增量为空、`mem_limit` 5632m、宿主进程边界集不能清空、先 `fchmod` 后 `fchown`、stdio 两对 socketpair）。实验脚本在 `.tmp/p039/t001/`。
- T002 完成：`PersonalLaunch` 另加 `profileFiles`（见下），已写入 YAML。
- T003 完成：迁移 0023、`packages/db/test/personal-instances.isolation.test.ts` 通过；`grants` / `rls` / `plugins` 测试随新列与新函数更新。本地库曾以旧版 0023 迁移，`.tmp/p039/revert-0023.ts` 可撤销后重放（只用于开发库）。
- T004 完成：`packages/gvisor`；`pnpm plugin-runner:image:check` 6/6（镜像以去掉 `# syntax` 行的副本构建后 `--no-build` 运行；镜像测试的 `runsc-args.ts` 路径改到 `packages/gvisor`）。
- T005 完成。
- T006 完成（core 部分）：`packages/core/src/personal-instances.ts`（纯规则与端口）、`RuntimePool.acquirePersonal` / `stopIdlePersonal` / `stopPersonal` / `restartPersonal`、内存假实现与测试（`runtime-pool.test.ts` 个人实例一节）已通过；PostgreSQL 侧 `PersonalStore` 尚未实现（随 T012）。
- T007 完成（单元层）：`src/launcher-protocol.ts`、`src/launcher/{launcher,main,fsops,paths}.ts`、`src/personal/{link,host,main}.ts`、`sandbox/forwarder.ts`；`src/main.ts` 改为分发器（`HOST_CLASS=personal` → `personal/main.ts`，其他 → `classic-main.ts`）。`test/launcher.test.ts`（11）与 `test/personal-host.test.ts`（2）通过；真实 runsc / setpriv 的验证在 T009 镜像检查中。偏差：runsc 自检只核对版本（不跑探针沙箱），探针形态由 `runtime-personal:image:check` 覆盖；`exec.entry` 对照 `ALLOWED_COMMANDS`（`node`），`args[0]` 对照 `ALLOWED_ENTRIES`（沿用已有启动策略的含义）；空内容的 `AGENTS.md` 表示删除。
- T008 完成：`src/relay/{parse,upstreams,relay}.ts`，`test/relay-parse.test.ts`（24 + 8 样本）与 `test/relay.test.ts`（8）通过（测试 PKI 由 openssl 在 `.tmp/` 生成）。偏差：携带另一上游凭据头的请求直接 400 `credential-header-wrong`（原型是剥离后转发）。
- T009 完成：`runtime/dsh-<版本>/Dockerfile` 增加 `gvisor`（取自 `guling-plugin-runner:dev`，那里按 `gvisor.lock.json` 校验签名）、`sbxtools`（bubblewrap `0.8.0-2+deb12u1`、pnpm 12.11.2 按完整性值核对）、`sbxroot`、`personal`、`redteam` 目标，末尾 `FROM runtime` 使缺省目标不变；`deploy/compose/seccomp/runtime-personal.json` 由 `gen-seccomp.ts` 以 6 项能力生成（允许集与 plugin-runner 相同）；`pnpm runtime-personal:image:check`（`apps/runtime-host/image/check.ts`）在真实 runsc 上 7/7 通过。偏差：Docker Hub 不可达，检查脚本以去掉 `# syntax` 行的副本（`.tmp/p039/imgcheck/Dockerfile`）构建；启动器读取密钥后以空的 root 0700 tmpfs 覆盖密钥目录（compose 文件 secret 不能保证 root 0400）；探针 `apps/runtime-host/test/redteam/{probe,fill}.mjs` 已写。
- T010 完成：core `GatewayAuth` / `InstanceFacts` 增加类别、只限域内、宿主，`route()` 对只限域内实例改投默认域内模型并审计 `egress.rerouted`（审计失败 503）；`apps/model-gateway/src/personal.ts`（个人监听）、`http.ts` 拆出 `gatewayHandlers`、`ListenerGuard` 加 `personal`、`main.ts` 接线；`packages/relay-stamp/src/{config,manifest,dev-pki,tls-client}.ts`；`packages/db/src/personal.ts`（`PgHostRegistry`）。`apps/model-gateway/test/personal-listener.isolation.test.ts`（9）通过。偏差：服务器 EKU 的客户端证书在 TLS 握手即被拒（比 403 更早）。
- T011 完成：core `ToolBusService` 个人实例规则（服务层回合门控 `outside-turn`、执行者放置 `executor-in-personal-instance`、`egress-flag-stale`、≤ L2 截断、`spaceDataProfile`）；`PgToolContextSource` 读新列；`apps/data-plane/src/mcp.ts` 的 `listenMcpPersonal` 与 `transportGate`、`listener-class.ts` 加 `personal`、`internal.ts` 的 `GET /internal/v1/spaces/{spaceId}/data-profile`、组合根与 `main.ts`。`personal-tool-bus.isolation.test.ts`（7）与 `personal-listener.isolation.test.ts`（8）通过（假上下文源，不依赖数据库）。说明：无状态 MCP 传输上 `GET` 是长连接 SSE（从不携带工具结果），`DELETE` 交给 SDK 处理。
- T012 大部分完成：core `SessionService` 个人路径（`HostInstructionFs` 收集说明、工作目录加用途一级、`acquirePersonal`、只限域内判定、挂载 `127.0.0.1:18081`、恢复时推送说明、回合标记与 30 分钟超时、管理员停止 / 重启与成员重启）；`packages/db/src/personal.ts` 的 `PgPersonalStore`、`PgTurnMarkers`；`apps/server/src/personal-hosts.ts`（每宿主密钥的 HTTP 客户端）、`config.ts`（`RUNTIME_HOSTS_PERSONAL` 等检查）、`composition.ts`、`main.ts`（启动清除回合标记、每 60 s 空闲 / 组合 / 保留期循环）、`handlers/personal.ts`（管理员列表含名额摘要、停止、成员列表与重启、租户设置）；工作台实例页随 `listInstances` 新形状更新。测试：`apps/server/test/personal-instances.isolation.test.ts`（14）、`config.test.ts` 新增 3 个通过。未写：`instructions.test.ts` 新用例、`回合超过最长时长即取消` 与 `回合标记写入失败即不开始回合` 的测试（实现已在 `SessionService.runTurn`）。偏差：(1) 未配置个人宿主时，测试运行器（NODE_ENV=test）仍用共享实例，其他环境 503 `personal-unavailable`；(2) 回合标记写入失败表现为该轮 `turn.failed`（提示排队后异步执行），不是 HTTP 503；(3) 保留期清理不删除实例行（应用角色无删除权限），只清数据并置 `data_retained = false`；(4) 并发冷启动时同一宿主的固定流程在进程内串行（避免同租户请求互相回收）；租户行锁用 `for no key update`（与 `runtime_host_pin` 的外键锁不死锁）。
- T014 完成（`stack:smoke` 49 通过 / 1 跳过）：compose 增加 `kernel-p1/p2/prt` 与三个监督网络、`x-runtime-personal` 锚点、`runtime-dsh-p1/p2`（+`-sup`）与 isolation profile 的 `runtime-dsh-prt`（redteam 镜像）、网关 / 数据平面的个人监听与证书、server 的个人宿主环境与网络、Valkey `noeviction` + ACL 文件；`tools/stack/src/personal-tls.ts`（开发 CA、证书、清单、ACL，按 `COMPOSE_PROFILES` 生成 `PERSONAL_HOSTS` / `RUNTIME_HOSTS_PERSONAL` 等）、`env.ts` / `openbao.ts`（每宿主密钥与监督密钥播种）、`personal-checks.ts`（`personalHostCheck`、`personalNetworkProbe`、`valkeyStampAcl`、`personalHostManifest`）、拓扑白名单与 slice 清理。偏差：监督进程新增 `SUP_MODE: personal`（宿主容器内有启动器委派的 `launcher/` 与 `guling-personal/` 子 cgroup，`host` 模式会一直判为不干净），基线 3 个进程。
- T013 完成（契约跑过新增 3 项）：`runContractSuite` 增加 `REQ-KER-005 ACP initialize 的 clientCapabilities 为空`（记录写入内核 stdin 的内容；进程内假内核没有 ACP 流，断言什么都没提供）；`packages/kernel-dsh/test/normalize.fuzz.test.ts`（mulberry32 固定种子，每方言 5000 个输入）；`dsh.contract.test.ts` 的 `REQ-SES-010 DSH 在回合门控下正常建会话、恢复与关闭`（测试内的门控代理，与数据平面传输层规则相同）。实测发现：DSH 0.2.2 在 `initialize` 前发 `server/discover`，门控以 409 拒绝后 DSH 回退到 `initialize`，会话、工具调用、恢复与关闭均正常；测试断言除 `server/discover` 外没有被拒的方法。
- T015 部分完成（红队 12/12 已在 isolation profile 的栈上通过）：探针 `apps/runtime-host/test/redteam/probe.mjs`（另加标记文件与符号链接夹具）、`e2e/personal/prt-driver.mjs`（在红队宿主容器内经控制接口驱动）、`e2e/personal/redteam.isolation.test.ts`（用例 1–6、8，C1、H1、H2、H4，符号链接删除）；`tools/docs-gate` 新增"`// covers:` 引用的测试名必须存在"检查及单元测试。未写：`e2e/personal/px-e14.isolation.test.ts`（完整栈的 sim-model 不开放请求记录端点，需另行设计观察点），已从红队文件的引用中去掉。红队测试尚未在 isolation profile 的栈上运行。
- T016 完成（`pnpm e2e` 8 通过 / 2 跳过 sso；`pnpm bench:personal` 冷启动 P95 3372 ms、空闲 181 MiB，写入设计"实测"）：`e2e/browser/personal-instance.spec.ts`（`REQ-SES-010 成员会话在个人实例中完成对话`）、`tools/stack/src/bench-personal.ts`（`pnpm bench:personal`：冷启动 P50/P95、空闲内存、热会话）。
- T017 完成：kernel-surface（个人实例启动方式与 `server/discover` 的已知行为两行）、arc42 第 5 章 5.4a 代码位置、第 7 章网络表与个人宿主一节、运维文档"个人实例与个人运行时宿主"、规格 023 / 024 的迁移顺延与 4.10 注记、CLAUDE.md 两条命令去掉"实现后可用"。
- T018 结果（全部在本机运行）：`pnpm check` 通过（单元 1535）；`pnpm test:contract` 62/62；`pnpm test:isolation` 425/425（含红队 12）；`COMPOSE_PROFILES=isolation pnpm stack:up --no-build` + `pnpm stack:smoke` 49 通过 / 1 跳过；`pnpm e2e` 8 / 2 跳过；`pnpm runtime-personal:image:check` 7/7；`pnpm plugin-runner:image:check` 6/6（在 `stack:down` 之后运行：栈运行时宿主负载约 57，单次调用时延用例的短期令牌超时）。未做：安全、内核边界、文档一致性三项审查（本轮协调者要求不用辅助代理）；`stack:reset` 已在开始时执行。接续者：先做三项审查，再补 px-e14 与 T012 剩余测试。
- 三项审查后的修复（第二个实施代理，2026-11-17）：安全 H1、M1–M3、L1–L6，内核边界 1–5（6 为可选，未做），文档 H1、M1–M5、L1–L4 均已改，逐项见设计修订记录最后一条。新增测试：`runtime-pool.test.ts` H1 / M2 两项、`launcher.test.ts` 内核 2/3 与 M3 两项、`personal-host.test.ts` 的 healthz 不披露、`packages/db/test/personal-instances.isolation.test.ts` 的 release / unpin 守卫、`apps/server/test/instructions.test.ts`（4）、`personal-instances.isolation.test.ts` 的回合标记写入失败、回合超时、用量透传三项、`e2e/personal/px-e14.isolation.test.ts`、回合门控清单等值测试。迁移 0023 原地修改（`personal_host_drop` / `runtime_host_unpin` / `personal_host_release` 加观察到的登记参数），本地库须 `pnpm stack:reset` 后重新迁移再 `pnpm db:docs`。gVisor 二进制逐文件 SHA-512 在 `apps/plugin-runner/image/gvisor.binaries.json`（arm64；amd64 下载 GCS 超时未记录，amd64 构建会按设计失败并提示补记）。本轮插件运行器镜像以 `.tmp/p039/df/plugin-runner-reuse.Dockerfile` 构建（GCS 下载过慢：gvisor 阶段改为复用上一版已校验镜像中的文件，新增的逐文件 SHA-512 核对照常执行）。栈上发现并修正：沙箱 cgroup 在 runsc 写入上限之前就已出现，核对改为等待上限写入（最多 5 s）后再判定；宿主重启后多个并发请求同时注销过期登记时，后到者收到 `pin-changed` 即按当前状态重新放置，不再拒绝。
- 修复后全量验证（2026-11-17，本机）：`pnpm check` 通过（单元 1543 / 160 文件；首次运行一次 workbench `MembersPage.test.tsx` jsdom 卸载竞态 `window is not defined`，未改动该文件，重跑通过）；`pnpm test:contract` 62/62；`pnpm test:isolation` 430/430（53 文件，含红队与 px-e14；首次运行 1 项失败为测试自身数据冲突——同一成员 qc_audit 键已被前一用例占用，改用另一成员后通过）；`pnpm stack:reset` + `COMPOSE_PROFILES=isolation pnpm stack:up --no-build` + `pnpm stack:smoke` 49 通过 / 1 跳过；`pnpm e2e` 8 通过 / 2 跳过；`pnpm bench:personal` 冷启动 p50 2541 / p95 2622 ms（目标 5000），首次启动 2907 ms，运行中实例建会话 p50 32 / p95 53 ms，空闲内存 177 MiB（目标 400）；`pnpm plugin-runner:image:check --no-build`（`:dev` 重标为 `:check`，栈停止后运行）6/6；`pnpm runtime-personal:image:check` 7/7。剩余：复审。
- 复审修订（2026-11-17，同一实施代理）：内核复审合并条件（换内核版本不原地重启、同版本重启更新 `Live.plan`、`reserve` 复用要求同版本宿主）与安全复审 NL1–NL5 均已改，逐项见设计修订记录最后一条。新增测试：`runtime-pool.test.ts` 换版本重新放置、旧版本保留数据不复用、同版本重启更新计划、清除只删保留数据与释放失败后记为已清除；`launcher.test.ts` 核对失败时不交出 stdio；`personal-host.test.ts` `onlyIfRetained` 对运行实例 409。冒烟的 Valkey 检查增加缺省用户不能读写 `stamp:*`。
- 复审修订后的验证（2026-11-17，本机）：`pnpm check` 通过（单元 1547 / 160 文件，文档门禁通过）；相关单元测试 `runtime-pool.test.ts` 55/55、runtime-host 与 server 单元 24 文件 198 项通过；`pnpm test:isolation` 430/430（53 文件）；以 `.tmp/p039/build-images.sh` 重建 server、sim、runtime、personal、redteam 后 `COMPOSE_PROFILES=isolation pnpm stack:up --no-build`（另重启 valkey 以载入新 ACL）+ `pnpm stack:smoke` 49 通过 / 1 跳过；`pnpm e2e` 8 通过 / 2 跳过；`pnpm runtime-personal:image:check` 7/7（栈停止后运行）。剩余：协调者确认。
- 设计偏差（实施）：`PersonalLaunch` 增加 `profileFiles[]`（内核启动计划的 patch 文件，启动器写入 `<实例>/profile/` 只读挂到 `/inst/profile`；计划参数中的 `${INSTANCE_ROOT}/<文件>` 由 core 改写为 `${INSTANCE_ROOT}/profile/<文件>`）。原设计只有说明文件 `files[]`，没有放 patch 文件的位置。

## 修订记录

- 2026-11-17 初稿；按文档审查与安全审查修订；按安全复审 N1–N8 修订（T001、T003、T007、T011–T015）。批准（autonomous, 2026-11-17）。
