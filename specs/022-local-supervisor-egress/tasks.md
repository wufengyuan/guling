---
status: approved (autonomous, 2026-11-15)
spec: 022-local-supervisor-egress
---

# 任务

前置与顺序（规格"顺序与前置"）：

- 本规格、设计与 ADR-0027 已批准。
- **可与 4.3b / 4.3c 并行**：T001、T002（不含密钥）、T004–T008、T011。
- **只在 4.3a（规格 019）合入后开始**：T003、T009，以及 T010 中涉及令牌、密钥的部分。
  - 本步不挂载任何密钥或公钥文件。
  - OpenBao 策略行 `model-gateway | platform/data/model-gateway/* | read` 已列在规格 021 中，由 4.3c 与 4.4 中先合入者在 4.3a 之后加入。
- **只在 4.3b（规格 020）合入后开始**：T012（基准租户经正常的租户创建流程建立）。
- **`CryptoSuite`**：
  - 4.3c 未合入时，T005 / T008 / T009 按规格 021 的接口提供 intl 实现（`hash`、`hmac`、`serviceTokens`）；
  - 4.3c 合入后改用其完整实现，并以 `GULING_CRYPTO=sm` 重跑本规格的测试。

每项任务先写失败的测试，再实现；测试名以需求编号开头（见设计"验收标准 → 测试"）。草稿与原型只放在 `.tmp/`。不得打开 `packages/core/test/fixtures/injection/blind/*`。

- [ ] T001 实测与定稿。
  - 真实 DSH 经网关时：工具结果文本是否原样出现在下一次请求的 `tool` 消息中，助手消息（内容与工具调用参数）是否原样回放。只通过 sim-model 记录的请求体观察。
  - compose 中网关能否访问宿主 Ollama；`host.docker.internal` 的解析结果是否落在私有网段。
  - Ollama 的 OpenAI 兼容端点是否支持 `response_format: json_object`。
  - `node:http(s)` 自定义 `lookup` 的钉住行为：一个主机名解析出多个地址时，连接只使用校验过的地址。
  - 结论写入进展日志与 DSH 接触面清单的观察项。
  - 验证：进展日志条目。
- [x] T002 模型后端按名称配置。
  - 接口：改 `internal.yaml` 与 `model-gateway.yaml`，新建 `model-gateway-internal.yaml`，运行 `pnpm gen:contracts`。
  - 数据：迁移 `00NN_model_backend_names.sql`，运行 `pnpm db:docs`。
  - 实现：`parseModelBackends`、`backend-address.ts`（域内地址与 DNS 钉住）、网关改用 `node:http(s)`、server 与控制台。
  - 需求：REQ-MOD-001 / REQ-MOD-002。
  - 验证：设计表中 AC1 的各项测试。
- [x] T003（4.3a 之后）后端密钥与对端公钥。
  - `auth: none | tenant | platform`。
  - `tools/stack` 的 OpenBao 引导写入 `platform/model-gateway/peer-public-keys`（字段 `ed25519`；4.3c 之后另有 `sm2`）。
  - 运维命令 `pnpm secrets:peer-keys model-gateway` 在轮换数据平面密钥时更新该条目。
  - 引导在安装时生成 `platform/model-gateway/canary-seed`（N1）；在它就绪之前，T006 的单测用测试种子。
  - 若 4.3c 尚未加入策略行 `platform/data/model-gateway/*`（read），由本任务加入，并补策略矩阵测试。
  - 验证：
    - `backend-auth.test.ts`；
    - `tools/stack/test/secrets-cli.test.ts` · `REQ-MOD-002 peer-public-keys 写入与轮换`；
    - `test/isolation/openbao-policies.isolation.test.ts` · `REQ-MOD-002 网关可读 platform/data/model-gateway/*、不可读其他平台子树`；
    - 泄漏扫描覆盖新变量。
- [x] T004 出域规则改为线性扫描，并加入 worker 池（AC9，REQ-EGR-002）。
  - 先写测试：对抗语料生成器，以及 B1 / B2 / B5 单测。当前代码下 B5 应因 `RangeError` 失败、B2 应超时。
  - 再实现：线性扫描、候选窗口与数字映射记忆、`scan-pool.ts`（队列上限、故障处理）。
  - 验证：
    - `egress-guard.test.ts`：规格 013 / 015 的回归全部通过；
    - `scan-pool.test.ts`；
    - `redteam.isolation.test.ts`。
- [x] T005 复核单元与分作用域缓存（AC5）。
  - 抽出 `walkStrings`；实现 `reviewUnits`（原文视图、单字符合并）与 `ScopedCache`；规则判定改为增量。
  - 杂凑经 `CryptoSuite.hash`。
  - 验证：
    - `review-units.test.ts`；
    - `review-cache.test.ts`，含 `NFR-CMP-001 原语清单：出域复核缓存键`；
    - 规则的增量与全量结果相等的性质测试。
- [x] T006 监督客户端、公平队列与脚本化监督（AC3）。
  - 实现 `supervisor.ts`、`supervisor-canaries.ts`（模板 + 部署种子，每次调用生成）、`supervisor-client.ts`，以及 sim-model 的监督模式。
  - `SUPERVISOR` 配置校验：后端必须在域内；生产环境拒绝 sim。
  - 验证：`supervisor.test.ts`、`supervisor-queue.test.ts`。
- [x] T007 出域复核与提供方来源（AC4、AC5）。
  - `checkEgress` 按新顺序执行；`originCache` 只记录出域成功的回复，按后端区分，只豁免参与杂凑的单元；审计载荷；`egress_review_failed`；任何异常即拒绝；计时钩子。
  - 验证：`model-gateway.test.ts`；隔离测试（审计、作用域隔离）。
- [x] T008 句柄别名（AC8）。
  - 实现 `egress-alias.ts`（锚点含实例；改写、出站复查、流式还原、异常即中止），并接入网关。
  - HMAC 与杂凑经 `CryptoSuite`。
  - 验证：
    - `egress-alias.test.ts`，逐个切点；含 `NFR-CMP-001 原语清单：出域句柄别名`；
    - `alias.isolation.test.ts`；
    - 契约测试：真实 DSH 收到的工具调用句柄可被数据平面解析。
- [x] T009（4.3a 之后）复核接口与数据平面接入（AC6）。
  - 网关：`internal.ts`——只在 app 网络监听，kernel 监听返回 404；服务令牌经 `CryptoSuite.serviceTokens` 校验；公钥来自 `peer-public-keys`；校验截止时间头。
  - 数据平面：`InputGuard` 改为异步（带 `spaceId`、`instanceId`）；新增 `createSupervisedInputGuard`、`ReviewClient`；`shape` 与目录接入；失败路径。
  - 验证：
    - `internal.test.ts`，含 `NFR-CMP-001 原语清单：复核接口服务令牌`；
    - `tool-bus.test.ts`、`catalog.test.ts`；
    - 合成连接器的红队夹具。
- [ ] T010 compose 与冒烟。
  - 配置：`model-backends.json`、`IN_DOMAIN_HOSTS`、网关与数据平面的新增配置、`GULING_SUPERVISOR=ollama`。令牌与密钥部分在 4.3a 之后完成。
  - 冒烟新增 4 项检查。
  - 验证：`pnpm stack:up && pnpm stack:smoke`。
- [x] T011 检出基准（AC7）。
  - 新增出域标识样本集（合成），以及针对监督模型本身的注入样本。
  - 实现 `pnpm bench:supervisor`：真实模型，记录量化方式。
  - 运行顺序：先用 `--print-hashes` 打印盲测集的 SHA-256 并记入进展日志，再运行 `--blind`。
  - 验证：命令的退出码，以及进展日志中的数值。
- [ ] T012（4.3b 之后）NFR-PERF-003 基准（AC10）。
  - 实现 `e2e/bench/egress.bench.ts` 与 `pnpm bench:egress`（含 `cold` / `adversarial` 变体）。
  - 结论须使用真实的本地监督模型；每次运行的摘要（含模型与量化方式）写入进展日志。
  - 验证：命令给出的结论。结论为"容量所限"时，按规格 AC11 的退出判据处理。
- [x] T013 文档同步。
  - 按设计"需要同步的文档"执行，包括 NFR-SEC-004 注记的改写与风险表。
  - ADR-0027 接受时，把"对既有 ADR 的修订"写入 ADR-0019、ADR-0020、ADR-0024。
  - 验证：`pnpm docs:check`。
- [ ] T014 收口。
  - 运行完成的定义中的全部检查：`pnpm check`、`pnpm test:contract`、`pnpm test:isolation`、`pnpm stack:up && pnpm stack:smoke`。4.3c 已合入时，另以 `GULING_CRYPTO=sm` 各跑一次。
  - 送安全、内核边界、文档一致性三项审查。
  - 更新路线图与进展日志。

## 规格修订（2026-11-21，阶段 9 之后）

前置更新：4.3a、4.3b 已完成；4.3c 第一部分已合入（`CryptoSuite` 直接使用，不再提供临时实现；`GULING_CRYPTO=sm` 的重跑随 8.2，T014 中该项删除）；P1 已完成（9.6a 合入后才改数据网关的结果路径）。本步与 4.8 并行（文件集 GW ∥ DP 连接器部分）；T017 改 `packages/core` 的数据插件结果处理，与 4.8 / 4.11 无交叉，但须与协调者确认当时没有其他实施代理在改 `packages/core/src/data-plugins/**`。

**执行顺序**：T001–T011 → T015 → T016 → T017 → T020 → T012（基准，依赖 T020 的运维登记函数）→ T018 → T013 → T014 → T019（新增的 T015–T018、T020 在原来的收尾任务 T013、T014 与 T019 之前完成）。

改动的既有任务：

- T001 增加：个人监听与创作监听上真实 DSH 请求的回放行为（同 T001 原项，经 sim-model 记录观察）；宿主 Ollama `qwen2.5:7b` 是否仍可用（`ollama list`）。
- T002 增加：删除网关的 `BACKENDS` 环境变量，改读 `MODEL_BACKENDS_FILE`（个人与创作监听同用）；`DEFAULT_LOCAL` 作为 ADR-0045 改投域内的目标；迁移取下一个空号（不是 0022）。
- T009 增加：`/internal/review` 的实例查找接受 `personal`（及 4.10 之后的 `executor`）类别并校验租户。
- T012 按规格 AC15：负载生成器经个人监听（缺省）与生产监听各跑一次；测试宿主只经 T020 的运维函数登记。
- T014 删除"另以 `GULING_CRYPTO=sm` 各跑一次"；增加 `pnpm e2e` 与 `pnpm runtime-personal:image:check`（个人监听改动）。

新增任务：

- [x] T015 四类监听共用出域管线（AC12）——测试先行：`listeners.isolation.test.ts`；个人与创作实例的复核缓存只用实例作用域；四类监听 `/internal/*` 404；改投域内不复核。

  验证：`pnpm test`；`pnpm test:isolation`。
- [x] T016 preset 复核 `pr1`（AC14，R100）——测试先行：`review-preset.test.ts`、`presets.test.ts`；R100 改写（协调者登记风险表）。

  验证：`pnpm test`；`pnpm stack:smoke` 增加 `presetReviewCheck`（脚本化监督标记一个 preset 提交）。
- [x] T017 数据网关结果与元数据复核（AC13）——测试先行：`data-plugins-review.test.ts`、`data-gateway-review.isolation.test.ts`；冒烟增加 `dataSupervisorInjectionCheck`（合成数据插件返回含注入标记的值，被替换）。

  验证：`pnpm test`；`pnpm test:isolation`；`pnpm stack:smoke`；`pnpm plugin-runner:image:check`（运行器未改则 `--no-build`）。
- [x] T020 审查修订（spec AC12 / AC13 / AC15 的审查修订条目，协调者决定 3–5）——测试先行：
  - `REQ-EGR-003 创作/只限域内实例路由到出域后端即拒绝`、`REQ-EGR-003 实例事实查找失败即拒绝`、`REQ-EGR-003 跳过复核只取决于后端 egress 为 false`、`REQ-EGR-003 个人监听的出域复核与内容来源无关`（`listeners.isolation.test.ts`）；
  - `REQ-DP-005 模型上下文使用已确认的工具定义而非实时观察元数据`（`data-plugins-review.test.ts`）；
  - `ops_bench_host_pin` 迁移（与 T002 同一迁移；`host_class = 'personal'`、`supervisor_instance = 'bench:' || p_host`，不改检查约束）与 `tools/stack/src/bench-egress.ts`；`apps/server/test/openapi-routes.test.ts` · `REQ-EGR-003 server 不暴露测试宿主登记路由`；授权矩阵增补。

  验证：`pnpm test`；`pnpm test:isolation`；`pnpm db:docs`。
- [x] T018 R99 重测（AC16）：在本地 `qwen2.5:7b` 上重跑规格 036 的 E1(f) C2，数值写入进展日志与 R99；生产编排模型上的重跑登记 external-verification（协调者）。

  验证：进展日志条目；external-verification 条目。
- [ ] T019 完成即 `done (emulated)`：生产推理硬件、生产监督模型、R99 生产重跑登记 external-verification；更大的本地监督模型（下载 > 5 GB）须先征得用户同意。

## 修订记录

- 2026-11-15 初稿与审查修订（见设计修订记录）。
- 2026-11-21 规格修订（阶段 9 之后，P2 准备）：前置更新，T001 / T002 / T009 / T012 / T014 改动，新增 T015–T019。**修订已批准（2026-11-21，文档一致性复审通过）**。
- 2026-11-21 按审查意见修改：新增 T020（跳过复核判据与两种拒绝、只用已确认工具定义、基准宿主运维登记）；写明执行顺序。

## 实施状态

（实施代理维护；新会话从这里恢复。）

- 2026-11-22：开始（路线图 4.4 doing）。迁移号 0034（`0034_model_backend_names.sql`，含 `ops_bench_host_pin`）；0035 未用；0036 起归 4.8。实施偏离见设计修订记录"2026-11-22 实施偏离"。
- **已完成（提交）**：
  - T004：线性扫描（2aaf268）、worker 池（6889a66）；B1 / B2 / B5 单测，B3 / B4 `bench:egress` adversarial 通过（最坏中位数 825 ms、事件循环延迟 13 ms）。
  - T005：`review-units.ts`、`review-cache.ts`、规则增量（a514d58、2aaf268）。
  - T006：`review-supervisor.ts`、`review-canaries.ts`、sim-model `sim-supervisor`（a514d58）、`supervisor-client.ts`（6b6c62e）；提示词 sv2（7c3e714）。
  - T002：后端按名称、域内地址钉住、接口、server 与控制台、迁移 0034（6b6c62e、d6d8ecf、11eea6f、428ad27）。
  - T003：`peer-public-keys` / `canary-seed` 引导、`pnpm secrets:peer-keys model-gateway`（d6d8ecf；env.ts / openbao.ts / composition.ts / package.json 的同批改动随并行提交 bb8cce4 / 2a7639d 进入 main）。
  - T007 / T008：出域管线、提供方来源、别名与还原（6b6c62e）。
  - T009：内部复核接口（0dc59a5）、数据平面接入与元数据复核（3fe3d2c）。
  - T010：compose 配置（2e1e5e4、428ad27）。冒烟新增检查**未编写**（见待做）。
  - T011：`bench:supervisor` 与合成样本集（7c3e714、0690630）；结果见进展日志（注入作者集通过；出域标识集与哨兵漏答率未达标）。
  - T012：`bench:egress`（0690630、a3fcd10）；生产监听进程内结果见进展日志（含复核部分在本机全部复核失败）。
  - T015 / T020：`listeners.isolation.test.ts`（进程内，ae3b365）、`openapi-routes` 测试与 `tools/stack/src/bench-egress.ts`（9680ed7）、授权矩阵增补（11eea6f）。
  - T016：pr1（0dc59a5）与 preset 提交接线（7c3e714）。
  - T017：数据网关结果复核、元数据复核、只用已确认定义（3fe3d2c、7c3e714）。
  - T013（部分）：NFR、运维手册、MCP 工具说明（aac71fc）。
- **2026-11-22 第二轮（协调者决定之后）**：AC7 / AC11 复核部分移到 4.9（规格修订记录偏离、external-verification 行，d3b4ae9）；review-3.5-fresh 的读取与既有 `injection-guard.test.ts` 一致（字符串或 `text` 字段），规则本身在该文件上误报 24/27，不是解析错误；六项冒烟检查已编写未运行（aa2503e，合成数据源加 W9 一行标记）；契约测试"还原后的工具调用句柄可被数据平面解析"通过（79e6667，真实 DSH）；T013：ADR-0027 接受并写入 ADR-0019 / 0020 / 0024，R19 (b) / R20 / R22 / R100 改写、新增 R164 / R165（5c9efbc），arc42 05–08、kernel-surface、PRD（d5578a4）；B1 / B2 改为进程 CPU 时间与不同切片（9bc97d4、4bcff2e）。`pnpm check`：只剩预期的"数据字典已过期"；`lint:api` 因 spectral 镜像不在本机且拉取超时未能运行（环境问题）。
- **审查修订（2026-11-22）**：安全 M1–M3、L1–L8，内核通过，文档 H1、M1–M5 与低项，全部已改（见设计实施偏离第 20 条与进展日志）。
- **未勾选的任务**：T001（需栈的观察项）、T010（冒烟检查已编写未运行）、T012（个人监听的 `bench:egress` 待栈）、T014（栈上的全部检查）、T019（`done (emulated)`）。
- **待执行（栈；协调者 2026-11-22：栈由验证代理占用，本代理不运行 `stack:*`、`test:isolation`、`e2e` 与镜像构建）**：
  - 迁移 0034 应用与 `pnpm db:docs`——在此之前 `pnpm docs:check` 报"数据字典已过期"（`pnpm check` 因此不通过）；
  - `COMPOSE_PROFILES=isolation pnpm test:isolation`（含 `model-backend-names`、`grants` 增补；进程内的 `listeners`、`data-gateway-review` 已单独运行通过）；
  - 镜像构建（`.tmp/p044/build-images.sh all`，`TRIVY_DIST_DIR=.tmp/p041/t001/e1/dl`）、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`、`pnpm runtime-personal:image:check`、`pnpm plugin-runner:image:check`；
  - `pnpm bench:egress`（个人监听，测试宿主经 `ops_bench_host_pin`；含 `model.requested` 的数据库写入）；
  - T001 需栈的观察项（真实 DSH 经网关的回放、compose 中 `host.docker.internal` 的解析结果）。
- **契约测试（2026-11-22）**：`pnpm test:contract` 113 通过、7 跳过、3 失败 + 1 文件加载失败，全部在 `packages/kernel-dsh`（规格 044 / 050 的插件行与数据挂载：`dsh plugin add @guling-sample/*` 失败与 120 s 超时，并行栈活动期间），本步未改动 kernel-dsh；待栈空闲时重跑确认。
- **需协调者决定**：本机 `qwen2.5:7b`（Q4_K_M）哨兵漏答率约 21–24%（> 1%：按 AC7 记为"该模型不适合作为监督模型"），出域标识集检出 73.9%（< 90%），NFR-PERF-003 含复核部分在本机因复核失败无有效样本——按 AC11 退出判据本步不能标记完成；换更大的本地监督模型需下载 > 5 GB，须用户同意。
- **全栈验证（2026-11-23，P2 栈由验证代理统一执行；镜像从 `main` 的干净 worktree 构建；日志 `.tmp/verify-p1/logs/`）**：
  - 迁移 0034 已在全新栈应用，数据字典重新生成（提交 4e15be3、1c90947）。
  - 冒烟修复：key_ref / 轮换检查改用 `auth: tenant` 的 `cloud-keyed` 并在检查期间开启演示租户出域（**51ffc50**）；`aliasCheck` 只检查出域路由（sim-orchestrator）的请求——sim-model 同时承担域内脚本化监督，其复核请求合法地含原文（**6ebad49**）；顺序检查后释放个人实例容量（**6ebad49**）。
  - 安全修复：sim-model 的哨兵种子不再经环境变量（`docker inspect` 可见，冒烟 NFR-SEC-002 失败），改为 compose secret 文件 `SIM_SUPERVISOR_SEED_FILE`（**41e1ad9**）。
  - 隔离测试跟上 0034：`console.isolation`（按名称的出域约束已删，改断言名称格式）、`rls.isolation` 的 ops_ 计数、规格 048 路由表加 `listModelBackends`（**21bb039**）。
  - **未解决（需决定）**：`supervisorInjectionCheck` 的前提不成立——合成临床连接器从不回显参数（枚举校验错误不带值；草稿备注按设计"保存但从不返回"），连接器结果里没有可带标记的字段；数据插件路径的同类检查 `dataSupervisorInjectionCheck` 通过。可选做法：在合成数据（如数据湖种子或合成临床数据的一个字段）加一个只在本地栈的标记行，交协调者决定。
