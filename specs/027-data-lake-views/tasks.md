---
status: approved (autonomous, 2026-11-15)
spec: 027-data-lake-views
---

# 任务

前置与顺序（规格"顺序与前置"）：

- 本规格、设计与 ADR-0032 须先批准。
- **连接器、目录与数据湖替身**（T003–T007）可在批准后开始。
- **总线、mcp-kit、data-plane 与迁移**（T001、T002、T008）只在 4.3b（规格 020）合入后开始。若 4.4 / 4.11 / 4.10 已先合入，在其版本上实现。
- **执行者与披露列**（T011、T012）分别在 4.10、4.11 合入后进行（路线图 4.10 / 4.11 行已注明）。
- **迁移编号**：`0026`；若已被占用，取下一个空闲编号。
- 每项任务先写失败的测试，再实现；测试名以需求编号开头（见设计"验收标准 → 测试"）。草稿只放在 `.tmp/`；测试数据只用合成数据。

- [x] T001 总线测试（先写，失败）。
  - `packages/core/test/tool-policy.test.ts`：`aggregate` 收录校验（`grid` 结构与参数引用、键名不重复、读工具、与 `identifiers` / `handleParams` 互斥、`minCell` / `base` 范围、**`minCell % base === 0`**、上限）；`revision` 格式；统计型连接器的 L1 工具缺 `aggregate` 不收录；统计型连接器的 L0 工具不在 `l0Tools` 中不收录（`REQ-DP-002 统计型连接器只收录部署清单中的 L0 工具`）。
  - `packages/core/test/tool-bus.test.ts`：设计"聚合复核表"逐行（含格数、重复组合、取值域、月份越界、多余键）；`sourceRole` 缺失与越级；令牌 `level`；`tool.called` 的 `revision`、`connectorError`、`level`、`sourceRole`、`aggregate`。
  - `packages/core/test/statistical-budget.test.ts`：成员与租户上限、过窄暂停只作用于聚合工具、计数失败即拒绝、`<连接器>-narrow` 计数。
  - `packages/mcp-kit/test/connector.test.ts`：`level` 必需；错误码与 `sourceRole` 元数据；`definitionProblems` 校验 `aggregate` / `revision`。
  - REQ-DP-002、REQ-AUD-001、REQ-TEN-005、NFR-SEC-003。验证：`pnpm test`（预期失败）。
- [x] T002 迁移与总线实现。
  - `packages/db/migrations/0026_connector_usage.sql`（设计"数据改动"：逐列标注级别与是否加密、RLS、只授予 `guling_dataplane`）；`pnpm db:docs`；规格 019 授权矩阵测试增加一行。
  - `tool-policy.ts`、`tool-bus.ts`、`statistical-budget.ts`（新）、`apps/data-plane/src/catalog.ts`（`statistical`、收录）、`connectors.ts`（错误码、`sourceRole`）、data-plane 组合根（计数存储）、mcp-kit。`synth` 不改行为。
  - `packages/db/test/connector-usage.isolation.test.ts`（RLS、`guling_app` 无权限、只有 data-plane 可读写）。
  - 修改 `docs/04-api/mcp/guling-tools.md` 与 `packages/mcp-kit/README.md`。
  - 验证：`pnpm test`；`pnpm test:isolation`；`pnpm bench:pep` 默认与新场景 `BENCH_SCENARIO=statistical` P95 < 20 ms。
- [x] T003 连接器包与目录自检。
  - 新包 `apps/connectors/data-lake`：依赖锁定精确版本（`pg` 8.16.3）；`.dependency-cruiser.cjs` 只对该包另允许 `pg`、`@guling/secrets`。
  - `test/catalog.test.ts`（先写）：每条检查的负例（类别下限、视图规则、过滤与排序列不高于服务级别且非 `special` / `free_text` / 非标识 `identity`、维度取值域、`topCode` 必需、`minCell % base === 0`、格表上限）与合成目录通过；`toolMeta`（含 `grid`）与 `expectedGrants` 的输出。
  - 实现 `src/catalog.ts`；`catalog/synthetic.json`。
  - REQ-DP-007、NFR-SEC-003。验证：`pnpm test`；`pnpm lint`。
- [x] T004 模板编译、统计披露控制与小时预算。
  - `test/compile.test.ts`：SQL 快照（L1 / L2 / L3）、投影、范围条件、注入形态只作为参数值、月份区间 > 12 被拒、截顶平均、全集查询。
  - `test/sdc.test.ts`：设计"统计披露控制表"（完整格表、0 人格、互补、取整、总数、截顶）。`test/budget.test.ts`：会话与成员上限、过窄暂停、LRU。
  - 实现 `src/compile.ts`、`src/sdc.ts`、`src/budget.ts`。
  - REQ-DP-007、REQ-TEN-005、REQ-TEN-006、NFR-PRIV-001。验证：`pnpm test`。
- [x] T005 驱动、授权自检、绑定与凭据。
  - `test/driver.test.ts`：事务内 `SET LOCAL` 与读回核对、不符即不执行、超时销毁、错误映射、非合成数据源缺 TLS 1.3 即不启用。
  - `test/grants.test.ts`：每个 `problem` 码（含 `membership`、`database`、`extension`）；数据源初始停用、首次通过后启用、失败后停用与恢复。
  - `test/bindings.test.ts`：通配与合成只在 `LAKE_ALLOW_SYNTHETIC=1` 时允许；非合成数据源只能 `none` 且独占；`space-only` / `synthetic-team` 只限合成。
  - `test/main.test.ts`：假 OpenBao（专用地址）取口令、失败即停用、环境变量与文件中无口令。
  - 实现 `src/driver.ts`、`src/grants.ts`、`src/bindings.ts`、`src/main.ts`。
  - REQ-OPS-004、REQ-TEN-006、NFR-SEC-003。验证：`pnpm test`。
- [x] T006 工具与"判定正确"期望表（根会话）。
  - `test/decision-matrix.expected.ts`（与实现分开，须安全审查）与 `test/decision-matrix.test.ts`：根会话部分、范围列、`rowScope` 列；断言判定、原因、`level`、`scope`、`sourceRole`、投影、可见字段、句柄命名空间、连接器是否被调用、`tools/list`。
  - `test/bus.test.ts`：`RegistryCatalog`（`lake` 为统计型）收录全部 5 个模板，无跳过。`test/tools.test.ts`：参数校验文本不含输入、角色选择与 L3 降级、结果 ≤ 2000 字。
  - 实现 `src/tools.ts`。
  - REQ-DP-007、REQ-DP-001、REQ-DP-008、REQ-DP-002、REQ-DP-004、REQ-TEN-005 / 006 / 007、NFR-SEC-001。验证：`pnpm test`。
- [x] T007 合成数据湖。
  - `deploy/compose/lake/init/`：`00-zones.sql`（撤销 `PUBLIC`）、`10-seed.sql`（假名为种子化排列）、`20-views.sql`、`30-roles.sh`（每个数据集独立三个角色、无成员关系、列级授权按 `expectedGrants`，测试比对两者）、`pg_hba.conf`。
  - `test/synthetic-data.isolation.test.ts`：两次初始化相同；数据集不相交；姓名"测试"开头、病历号 `SYN\d{8}`；无身份证号、手机号模式（复用出域规则）；聚合模板在合成数据上有 ≥ 10 的格；未安装 `dblink` / `postgres_fdw` / `file_fdw`。
  - REQ-DP-007、NFR-PRIV-001。验证：`pnpm stack:up` 后 `pnpm test:isolation`。
- [x] T008 部署、OpenBao 与工具。
  - compose：`lake-synthetic`、`connector-lake`（profile `dev`，副本 1，`LAKE_ALLOW_SYNTHETIC=1`）、网络 `lake`、`connsecrets`；`dev-ports` 转发数据湖端口（仅本地）；data-plane `CONNECTORS` 增加 `{ name: 'lake', statistical: true, l0Tools: ['icd_lookup'] }`（4.10 已合入时另加 `domain: 'in-domain'`）。
  - **T001 核实项**：OpenBao 2.4 能否按监听限制可访问的路径（专用监听不应暴露 `sys/unseal`、`sys/init`、`sys/generate-root`）；结论写入规格 027 设计 R50 与规格 019 设计修订记录；不能限制时，审计设备对这些端点的调用告警。
  - OpenBao：`connsecrets` 上的专用监听与证书（PKI 角色允许 SAN 加 `172.30.71.73`）；策略与 AppRole `connector-lake`（绑定 `172.30.71.20/32`）；`tools/stack` 引导与播种清单增加合成数据源口令；泄漏扫描（`cmdline-leak.isolation.test.ts` 与冒烟）覆盖数据湖口令；`packages/secrets/test/openbao-policies.isolation.test.ts` 增加 `connector-lake` 一行（只能读自己的前缀、不能读其他服务路径、不能经 app 网络监听认证）；新命令 `pnpm secrets:lake-source put|show-version <数据源>`。
  - `tools/stack/test/compose-secrets.test.ts`：登记 `lake-synthetic` 的 `/run/secrets` 例外（所有者与六个角色口令，仅 profile `dev`）。
  - vitest：isolation 项目增加 `apps/connectors/*/test/**/*.isolation.test.ts`。
  - Helm（若 4.6 已合入；否则写入规格 025 的实现清单）：`connectors[]` 的 `lake` 配置、ConfigMap（`LAKE_SOURCES`、`LAKE_TENANTS`、目录文件）、服务账号与 Kubernetes 认证角色、OpenBao 专用端口 `8203` 与 NetworkPolicy、副本 1、`statistical` 按名称强制；values schema 拒绝 `synthetic: true` 与 `*`，`ci/invalid/` 补负例。
  - 验证：`pnpm stack:up`；`pnpm check`；4.6 已合入时 `pnpm chart:check`。
- [ ] T009 （已编写，运行待栈）隔离测试。
  - `test/lake.isolation.test.ts`：规格 AC14 第 1–8 组。
  - REQ-DP-007、REQ-TEN-006、NFR-SEC-001、NFR-SEC-003。验证：`pnpm test:isolation`。
- [ ] T010 （已编写，运行待栈）冒烟。
  - `lakeBusCheck`（research 完整格表、clinical 行级句柄、反向断言无合成姓名与病历号）；`lakeNetworkCheck`（kernel、合成连接器到不了数据湖与专用监听；`connector-lake` 到不了外网、平台数据库、server、OpenBao app 网络监听）；`lakeHardeningCheck`（非 root、只读根文件系统、无口令文件与口令环境变量）；`lakeSecretsCheck`。
  - 验证：`pnpm stack:up && pnpm stack:smoke`。
- [ ] T011 披露列（4.11 合入后）。
  - 期望表增加披露断言；`handle_disclosures` 隔离测试覆盖 `lake:` 命名空间与显示复核。
  - REQ-DP-004。验证：`pnpm test`；`pnpm test:isolation`。
  - **状态（2026-11-22，随步骤 4.11）**：单元部分完成——`apps/connectors/data-lake/test/disclosures.test.ts`（`encounter_list` 根会话为每个新生成并交出的 `lake:` 句柄登记披露，`discharge_notes`、聚合与字典不登记；提交 0733460）；`lake:` 命名空间的显示复判由规格 023 的 `RevealService` 统一处理（连接器路径，`packages/core/test/handle-reveal.test.ts`），真实数据库部分随 4.11 的隔离测试待栈。勾选待栈上验证通过后进行。
- [ ] T012 执行者列（4.10 合入后）。
  - `CONNECTORS` 中 `lake` 为 `domain: in-domain`；期望表增加执行者部分；规格 024 的期望表增加 `lake_*` 行；冒烟增加域内执行者调用 `lake_discharge_notes`。
  - REQ-DP-002、REQ-DP-007。验证：`pnpm test`；`pnpm test:isolation`；`pnpm stack:smoke`。
- [x] T013 遥测与告警（与 4.7 先合入者协调）。
  - `apps/data-plane/test/lake-telemetry.test.ts`：依据错误码、`Server-Timing` 与调用上下文生成设计"遥测"表中的指标与事件；`guling_lake_narrow_bursts_total` 每成员每 10 分钟至多加一。
  - 规格 026 的 data-plane 指标名白名单、事件清单与 vmalert 规则（`lake-narrow-burst`、`lake-source-disabled`、`pep-aggregate-violation`）；哨兵测试流量含一次 `lake` 调用。
  - REQ-OPS-005。验证：4.7 已合入时 `pnpm stack:up --profile obs && pnpm stack:smoke`；否则单测。
- [ ] T014 （已编写，运行待栈）文档同步与收口。
  - 设计"需要同步的文档"逐项完成；ADR-0032 改 accepted 并把修订文本写入 ADR-0018 / 0024 / 0030，ADR-0031 补充。
  - 完成的定义：`pnpm check`、`pnpm test:isolation`、`pnpm stack:up && pnpm stack:smoke`、`pnpm bench:pep`；`pnpm test:contract` 复跑。
  - 更新路线图 4.8 状态与进展日志（含未完成的 T011 / T012 与原因）。

修订记录：2026-11-15 按复审收尾——`l0Tools` 测试、OpenBao 专用监听端点限制的核实项。2026-11-21 规格修订（阶段 9 之后，P2 准备）：前置更新，T002 / T008 / T014 改动，新增 T015–T018，见下一节。**修订已批准（2026-11-21，文档一致性复审通过）**。2026-11-21 按审查意见修改：T002 登记 `statistical-nonprod`；T015 改为允许清单；T017 定为选项 a 并写入选项 c 与允许清单核对项；写明执行顺序。

## 规格修订（2026-11-21，阶段 9 之后）

前置更新：4.3a、4.3b 已完成；4.3c 第一部分已合入；P1 已完成。本步与 4.4 并行（DP 连接器部分 ∥ GW），在 4.11 之前（两者都改数据平面）。迁移号合入时由协调者分配（不是 0026）。`ACCESS_POLICY` 仍为 v1（4.11 → v2、4.10 → v3），期望表按当时版本书写。T011 随 4.11、T012 随 4.10 不变。

**执行顺序**：T001 → T002 → T015 → T003–T009 → T016 → T017 → T018 → T010 → T013 → T014；T011 随 4.11、T012 随 4.10（新增的 T015–T018 在原来的冒烟与收尾任务 T010、T013、T014 之前完成）。

改动的既有任务：

- T002：迁移取下一个空号；`grants.isolation.test.ts` 断言阶段 9 的服务角色对 `connector_usage` 无权限；拒绝原因 `statistical-nonprod` 登记到 OpenAPI（`docs/04-api` 的工具总线拒绝原因与错误码表）后 `pnpm gen:contracts`。
- T008：OpenBao `connsecrets` 专用监听按规格 044 的数据运行器监听同一做法（共用证书、SAN 增加该地址、SAN 变化即重签）；compose 网络地址复核。
- T014：完成的定义另加 `pnpm e2e`、`pnpm runtime-personal:image:check`；`pnpm bench:pep` 在 T018 修复之后运行。

新增任务：

- [x] T015 实例类别（AC17）——测试先行：期望表增加实例类别维度（个人 / 共享 / 创作 / 试跑 / 评测 / 类别缺失）；统计型连接器按允许清单（`personal`、生产 `space`、`executor`）开放，其余 `statistical-nonprod` 且不在 `tools/list`；`REQ-DP-007 实例类别缺失即拒绝统计型连接器`、`REQ-DP-007 评测实例不能访问统计型连接器`、`REQ-DP-007 统计型连接器只对个人、生产空间与执行者实例可用`；个人实例令牌 `level` ≤ L2、L3 角色从不被选。

  REQ-DP-002、REQ-DP-007。验证：`pnpm test`。
- [x] T016 个人实例路径（AC18）——`lake.isolation.test.ts` 第 10 组：经个人监听与中继标注调用，回合外拒绝、按会话限速、`egress-flag-stale`。

  REQ-DP-001、NFR-SEC-001。验证：`pnpm test:isolation`（`COMPOSE_PROFILES=isolation`）。
- [x] T017 与数据插件的边界（AC19，选项 a，已决定）：运维手册写明数据湖服务视图不得登记为数据插件数据源；同一条目写入选项 c（数据湖只向 `lake` 登录授服务视图权限，凭据只在 `connsecrets`、从不交给租户管理员）；`docs/07-operations/data-plugins.md` 的允许清单检查表增加"没有 CIDR 或主机项覆盖数据湖主机"；不做 server 校验（选项 b 不采用）；残余风险 R163 由协调者写入第 11 章。

  验证：`pnpm docs:check`；文档一致性审查。
- [ ] T018 （已编写，运行待栈）`bench:pep` 基线修复（AC20）：plain 场景改为以个人监听凭据直接驱动 PEP；记录修复后同机基线（默认、`handles`），再测 `statistical`。若 4.4 已先完成同一测试辅助，复用之。

  NFR-PERF-002。验证：`pnpm bench:pep`（三个场景）数值记入进展日志。

## 实施状态

（实施代理维护；新代理从这里接续。最近更新：2026-11-22）

### 已完成并提交

| 任务 | 状态 | 提交 |
|---|---|---|
| T001 / T002 总线、mcp-kit、data-plane、迁移 0036 | 代码与单测完成；`connector-usage.isolation`（临时库）已通过 | ea6189f |
| T015 实例类别允许清单 | 总线实现与测试（`tool-bus-statistical.test.ts`、`decision-matrix.test.ts`）完成 | ea6189f、c86728a |
| T003–T006 连接器包、目录、编译、披露控制、预算、驱动、授权自检、绑定、凭据装配、工具、期望表 | 完成（单测 + 期望表） | c86728a |
| T007 合成数据湖（`deploy/compose/lake/`） | 脚本完成；静态测试 `synthetic-grants.test.ts` 通过；运行待栈 | bb8cce4 |
| T008 compose、OpenBao 专用监听、AppRole、播种、`secrets:lake-source` | 完成；`docker compose config` 通过；运行待栈 | bb8cce4 |
| T009 隔离测试 | 已编写；第 8 组（`aggregate-review.isolation`）与第 10 组（`lake-personal.isolation`）不需栈、已通过；第 1–7 组与 `synthetic-data.isolation` 待栈 | 265a870 |
| T010 冒烟 `lakeBusCheck` / `lakeNetworkCheck` / `lakeHardeningCheck` / `lakeSecretsCheck` | 已编写并登记；运行待栈 | 265a870 |
| T013 遥测 | 进程内（`apps/data-plane/src/lake-telemetry.ts`，4.7 之前不导出）；`lake-telemetry.test.ts` 通过 | ea6189f |
| T016 个人实例路径（第 10 组） | 总线层（`listenerContexts('personal')`）完成并通过 | 265a870 |
| T017 运维手册（方案 a + 方案 c + 允许清单检查表） | 完成：`docs/07-operations/data-plugins.md`、`README.md` | 本次文档提交 |
| T018 `bench:pep` 修复与 `statistical` 场景 | 代码完成；运行待栈 | 4be4a13 |
| 安全审查修订 H1、M1–M3、L1–L8；文档审查修订 1–7 | 完成（测试先行）：`tool-bus-statistical`、`statistical-budget`、`tool-context-evaluation`、`catalog`（data-plane / 连接器）、`tools`、`compile`、`aggregate-review.isolation`；L3 差分测试（`lake.isolation`）与 L5 冒烟待栈；迁移 0037 | 本次提交 |
| T014 文档同步 | 接口文档、mcp-kit README、连接器 README、运维、arc42 07、PRD 注记完成；见下"交协调者" | 本次文档提交 |

### 待执行（栈 / 磁盘；验证代理交还栈之后）

- `pnpm stack:up`（新服务 `lake-synthetic`、`connector-lake`；OpenBao 证书因 SAN 增加 172.30.71.73 重签）与 `pnpm stack:smoke`（含四个 lake 检查）。
- 迁移 0034（4.4）、0036 与 0037 应用到开发库后 `pnpm db:docs`（数据字典；`pnpm docs:check` 目前只因字典过期失败）；`connector-usage.isolation` 已在临时库通过（0036）；0037 的临时库校验待栈。
- `COMPOSE_PROFILES=isolation pnpm test:isolation`：重点 `apps/connectors/data-lake/test/lake.isolation.test.ts`、`synthetic-data.isolation.test.ts`、`packages/secrets/test/openbao-policies.isolation.test.ts`（connector-lake 一行）、`packages/db/test/grants.isolation.test.ts`（`connector_usage` 一行）。
- `pnpm e2e`、`pnpm runtime-personal:image:check`、镜像构建（`.tmp/p044/build-images.sh all`，新镜像 `guling-connector-lake:dev`）。
- `pnpm bench:pep`（默认 plain、`handles`、`statistical`），基线记入进展日志。
- `pnpm test:contract` 复跑（未改内核适配层）。
- 安全、文档一致性审查。

### 偏离（规格 / 设计 → 实现）

1. 迁移号 0036（协调者分配；设计写 0026）。
2. 总线测试放在新文件 `packages/core/test/tool-bus-statistical.test.ts`、`statistical-budget.test.ts`（设计写在 `tool-bus.test.ts`）：与并行的 4.4 少冲突；`tool-bus.test.ts` 只为令牌与审计新增的 `level` 改了三处期望。
3. 去标识视图中个人级类别（`demographic`、`encounter`、`diagnosis`…）的下限按 L1（AC4"已泛化的值"），其他视图按原表。
4. 新增错误码 `lake-invalid`（起始月份晚于截止月份、月份格式不合法），设计错误码表没有。
5. 未声明的参数：连接器侧由 zod 丢弃；总线侧对统计型工具拒绝（`lake-invalid`，安全审查 L8）。
6. `svc_fault.slow` 不在初始化脚本中建立（否则 `lake_demo1_r1` 的 schema 自检永远不通过），由隔离测试第 7 组临时建立并删除。
7. 合成数据湖两个数据集在同一个库 `lake`（`svc_demo1` / `svc_demo2`），不是各自一库。
8. 本地 compose 没有 profile `dev`：`lake-synthetic` 与 `connector-lake` 在缺省 compose（只用于本地开发）；生产单机 compose 与 Helm 随 4.6。
9. 隔离测试以所有者登录后 `SET ROLE` 检验各分级角色（`pg_hba` 只允许角色从 connector-lake 地址登录）。
10. 第 10 组在总线层（`listenerContexts('personal')`）验证；监听层的 mTLS、标注与传输门控由 `apps/data-plane/test/personal-listener.isolation.test.ts` 对所有工具覆盖。
11. `bench:pep` 的 plain / handles / statistical 改在个人实例上下文上驱动 PEP：`auth_tool_context` 用缓存应答的替身（与 data 场景相同），PDP、审计链、句柄库与每日计数语句为真实数据库；statistical 场景执行真实计数语句但不应用计数结果（同一成员 5 500 次超过每日 300 的设计上限）。
12. OpenBao 2.4 的 tcp 监听没有按路径限制的选项（T008 核实项）：专用监听同样暴露未认证端点，以审计设备监控（写入 `config.hcl` 注释与运维手册）。
13. Helm（T008 后半）未做：4.6 尚未开始，写入规格 025 的实现清单由 4.6 承担。
14. 遥测：`Server-Timing` 时长直方图随 4.7；指标只在进程内。

15. 统计型连接器的错误文本由总线按错误码给固定文本（安全 M1）。
16. 互补保护的全集为同一时间段不带其他过滤（安全 L2）。
17. 格表顶层与中间层键名、度量 1 位小数（H1）；过窄计数失败暂停（L1；只在进程内存、重启即丢失，集合满时一律拒绝聚合）；统计型连接器只收录读工具、数据湖主机只能以 `lake` 登记（复审低项）；`lake` 必须为统计型（M3）；未声明参数拒绝（L8，取代偏离 5 的"丢弃"）；dev-ports 只绑定 devports 地址（L5）；迁移 0037 `auth_tool_context.instance_evaluation`（M2）。

### 交协调者（共享文档）

- 文档审查修订 3–6 已由本步写入（arc42 05 / 07 / 08 / 11，规格 019 / 025 / 026 注记，ADR-0018 / 0024 / 0030 补充、0031 注记、0032 修订记录）；CLAUDE.md 的命令行由协调者加入。
- 发现：`tools/stack/test/crypto-usage.test.ts` 与 `crypto-table-a.test.ts` 因 4.4 的 `packages/sim-model/src/server.ts`（提交 a514d58）新增 `node:crypto` 调用点而失败，非本步引入。
- **全栈验证（2026-11-23，验证代理；日志 `.tmp/verify-p1/logs/`）**：
  - `lake-synthetic` 初始化：pg_hba 不允许镜像初始化连 `postgres` 库，初始化失败、数据目录半成品而健康检查仍报健康；加 `local postgres lake_owner trust`（仅套接字），健康检查改为 TCP 监听 + 角色脚本最后一条授权存在（**ce3d75a**）。种子脚本以 pid = 0 占位违反 unique (dataset, pid)，改为负数占位（**2fa14be**）。
  - 冒烟：`lakeSecretsCheck` 未带令牌列 KV（403）、`lakeBusCheck` 按转义前的字面量匹配（**6ebad49**）；`plugins.isolation` 跟上 0037 的 `auth_tool_context`（**ce3d75a**、**21bb039**）；`lake.isolation` 故障用例的 void 视图列（**45e5cb6**）。
  - 全新栈上冒烟的四项数据湖检查、`lake.isolation` 与 `synthetic-data.isolation`（17 / 17）通过。
