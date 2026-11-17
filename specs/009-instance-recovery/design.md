---
status: approved (autonomous, 2026-11-14)
spec: 009-instance-recovery
adrs: [ADR-0017, ADR-0009, ADR-0010, ADR-0011, ADR-0014, ADR-0016]
---

# 实例崩溃后原地恢复会话 设计

## 方案

```
当前代驱动的 instance.exited / 健康检查连续失败
  └─ RuntimePool.recover(live, reason)            幂等：live.recovering 存在即返回
       ├─ 能力 resume 且 plan.stateDirs 非空？否 → 规格 003 原路径 fail()
       ├─ 崩溃预算（连续崩溃数 ≥ 3 → 放弃）
       ├─ 状态 starting；代号 +1（旧驱动的事件此后一律忽略）；通知 recovering → 会话层写 session.recovering
       ├─ 最多 3 次：launcher.relaunch(host, id, plan)（终止旧进程、保留状态目录、重建其余、启动）+ adapter.connect
       │     退避 1 s / 4 s / 16 s；每次受 relaunchTimeoutMs 约束
       ├─ 成功 → 状态恢复为 ready / draining；通知 recovered → 会话层逐会话恢复
       └─ 失败 → alert instance.recover-gave-up；stop + notifyFailure（全部中断）
```

### kernel-port

- `LaunchPlan.stateDirs: RelativePath[]`（缺省 `[]`）。schema 级约束（`superRefine`）：每项是单段路径（不含 `/`）、属于 `dirs`、不等于启动目录的首段、任何 `files[].path` 的首段都不等于它。单测 `packages/kernel-port/test/kernel-port.test.ts`。
- `KernelCapabilities.resume` 注释改为"保留 `stateDirs` 原地重启后可 `resumeSession`"（类型不变）。

### kernel-dsh

- 方言 `launch.stateDirs: ['dsh-home']`（实验 V6）；`plan()` 输出 `stateDirs`。rc2 方言经展开继承；只在 rc.1 上做过实验，rc.2 由契约测试与 `kernel:check` 覆盖。
- `DshAcpDriver.resumeSession` 已存在（ACP `session/resume`），不改。
- DSH 专属测试（`packages/kernel-dsh/test/dsh.contract.test.ts`）：一个实例开会话、对话后终止进程并原地重启，再对**同一保留的 `DSH_HOME`** 运行 `--dump-config`，断言全部禁用行仍为禁用（ADR-0017 R16 缓解的验证；只运行 DSH，不读其文件）。

### kernel-contract

- `ContractFactory` 增加：
  - `crash(instanceId)`：只终止进程、保留实例目录（本机工厂：本机通道的 `kill()` 本就不删目录；经 runtime-host 的工厂：在测试进程内终止 host 持有的子进程 `host.instances.get(id).channel.kill()`——不能用远程通道的 `kill()`，它会 `DELETE` 实例并删除目录）；
  - `relaunch(plan, secrets)`：本机 `relaunchLocal`，经 runtime-host 为 `relaunchRemote`。
- 三个工厂都实现：`packages/kernel-contract/test/fake.contract.test.ts`、`packages/kernel-dsh/test/dsh.contract.test.ts`、`e2e/kernel/remote-dsh.contract.test.ts`。
- 新增契约测试（能力声明 `resume` 时；各自使用独立实例 id，不影响共用实例的其他用例）：
  - `REQ-SES-002 原地重启后恢复会话`：开会话、发一条含标记的消息，记下模型可见工具集与指令内容 → `crash` → `relaunch` + `connect`（断言 ≤ 30 秒）→ 以新凭据 `resumeSession` → 再发消息调用 `whoami`：模型请求含旧标记、工具收到新凭据、工具集与指令内容与重启前相同；对未知会话 id `resumeSession` 失败。
  - `NFR-AVL-002 同实例 20 个会话恢复率 ≥ 95%`：20 个会话各对话一轮 → `crash` → 原地重启 → 逐个恢复并再对话一轮，成功数 ≥ 19。
- 假内核：`idle-process.mjs` 启动时读取 `state/sessions.json`，在 stdout 输出一行 `{"type":"state","sessions":[…]}`；驱动在会话创建与每轮结束后经 stdin 发送 `{"type":"save","session":…}`，由占位进程写回该文件。计划 `dirs: ['home', 'state']`、`stateDirs: ['state']`。驱动等待状态行最多 3 秒（测试用内存通道不输出时，恢复失败）。这样假内核的会话状态真实地存放在实例目录里，原地重启能恢复，全新目录不能——与 DSH 一致。

### runtime-launcher

- 现有规则（代码中）：每次启动要求实例目录不存在。保持不变。
- 新增 `relaunchLocal(plan, options)`：
  1. 实例根必须已存在且是真实目录（`lstat`，不是符号链接）；
  2. 每个 `stateDirs` 项：存在时必须是真实目录（`lstat`），否则拒绝（`launch-failed`）；不存在时创建为空目录；
  3. 删除实例根下除 `stateDirs` 以外的全部顶层条目；
  4. 与 `launchLocal` 相同：创建 `dirs`、启动目录、`O_EXCL` 写文件、按策略校验参数与环境、启动进程。
- `launchLocal` 与 `relaunchLocal` 共用校验与启动代码（重构，不改 `launchLocal` 行为）。
- 远程：`relaunchRemote(host, instanceId)`：`POST /instances/{id}/restart`，用新 attach 令牌连接；`listRemote(host)`：`GET /instances` 返回实例 id 列表（启动对账用）。

### runtime-host（`docs/04-api/openapi/runtime-host.yaml`）

- `LaunchPlan` Schema 增加 `stateDirs`。
- 新操作 `restartInstance`：`POST /instances/{instanceId}/restart`，无请求体。
  - 使用创建时校验并保存的计划（调用方不能换计划）；
  - 进程仍在运行：按删除时的方式终止（关闭 stdin、宽限后 SIGTERM / SIGKILL）并等待退出；
  - 旧连接以关闭码 4002 关闭；新建 `Instance` 对象（旧通道的退出回调只作用于旧对象，不会改写新实例）；
  - 容量：按"除自身外的运行中实例数 ≥ 上限"判断（429）；
  - `relaunchLocal` 失败 → 422，实例记录保留为已退出（可再次重启或删除）；未知实例 → 404；
  - 成功 → `201 { instanceId, startedAt, attachToken }`。

### 运行时池（core）

- `RuntimeLauncher` 端口增加：
  - `relaunch(host, instanceId, plan): Promise<StdioChannel>`：终止仍在运行的进程、保留状态目录并重新启动；
  - `list(host): Promise<string[]>`：该 host 上的实例 id。
  生产组合根只有远程启动器（`relaunchRemote`、`listRemote`，忽略 plan）；测试中的本机启动器用 `relaunchLocal`，并在重启前终止该实例的旧本机通道。
- `Live` 增加 `adapter`（启动时解析的绑定，原地重启与连接都用它）、`plan`、`generation`、`unsubscribe`（当前驱动事件监听的解除函数）、`recovering?: Promise<boolean>`、`crashStreak`、`readySince`、`drainRequested`。
- 事件监听带代号：`driver.onEvent` 的回调先比较代号，只处理当前代；替换驱动时先解除旧监听。远程通道因 4002 关闭产生的 `relay-closed` 退出属于旧代，被忽略。
- `recover(l, reason)`：
  1. `l.recovering` 已存在 → 返回它（幂等；健康检查杀进程与进程退出事件只计一次崩溃）；
  2. 内核没有 `resume` 或 `plan.stateDirs` 为空 → 原 `fail()`；
  3. 崩溃预算：`readySince` 距今不足 `stableMs`（默认 60 秒）→ `crashStreak + 1`，否则 `crashStreak = 1`；`crashStreak ≥ 3` → 放弃；
  4. 状态 `starting`（库与内存）；`restarts` 写为 `crashStreak`（列语义"同路由键连续重启次数"不变，新增仓储方法 `setRestarts`）；代号 +1，解除旧监听；通知 `recovering`；
  5. 最多 3 次：`relaunch` + `adapter.connect`，每次受 `relaunchTimeoutMs`（默认 20 秒）约束，失败后按退避等待；成功即替换 `driver`、`channel`，挂当前代监听，`healthFailures = 0`，`readySince = now`，状态恢复为 `drainRequested ? 'draining' : 'ready'`（排空中且已无会话则随即停止），记 `instance.recovered`（含耗时），通知 `recovered`；
  6. 全部失败 → alert `instance.recover-gave-up`，`stop(l, 'failed')`，`notifyFailure`（会话层中断全部会话并清理恢复中集合）。
  7. 恢复期间：`drain` 只设置 `drainRequested`；`shutdown` 设置停止标志，进行中的尝试结束后不再继续，实例停止。
- 两个阶段的边界（审查 C1）：实例在第 5 步就绪时清除 `l.recovering`，此后 `driverOf` 立即返回新驱动；会话级恢复由会话层自己的恢复中集合表示，与实例状态无关。`recovered(tenant, instance, driver)` 把新驱动作为参数传给监听器。`isRecovering(instanceId)` 与 `whenRecovered(instanceId, timeoutMs)`（恢复中则等待：就绪 → true，放弃或超时 → false）只表示**实例**级。
- `onInstanceRecovery({ recovering, recovered })` 监听器（与 `onInstanceFailure` 同样逐个 try/catch，失败记告警）。
- 健康检查：连续失败达到阈值 → `recover(l, 'health-check')`（不再先调用 `channel.kill()`：远程通道的 `kill()` 会删除实例目录；原地重启操作自己终止进程）。不支持原地恢复的内核仍走 `channel.kill()` + `fail()`。
- 原 `restartRoute`（失败后预热新实例）只用于不支持原地恢复的内核。
- 待清理：`remove` 失败的实例记入 `pendingRemovals`（首次 alert），每轮 `checkHealth` 重试，成功记 `instance.removed-after-retry`；`shutdown` 时最后再试一次。
- 启动对账 `reconcileOnStartup`：原有逻辑（库中存活的实例标为 failed 并通知中断）之外，对注册表中每个 host 调用 `list` 并删除其上全部实例（server 重启后不存在仍被使用的实例；单 server 部署的前提，阶段 8 多副本时改为按归属删除）。`list` 失败（host 不可达）记 alert `instance.host-unreachable` 后继续启动，该 host 记入待清理，在后续健康检查轮次重试列举与删除。

### 会话层（`SessionService`）

- 恢复中集合 `recovering: Map<sessionId, { done: Promise<boolean> }>`：`isRecovering(sessionId)`；`whenSessionRecovered(sessionId, timeoutMs)`——等待该会话级恢复的结果（恢复成功 → true，中断、超时 → false；不在集合中则立即返回会话当前是否可用）。
- `recovering(tenant, instance)`：该实例上 `active` 会话加入集合，各写事件 `session.recovering { reason: '内核实例异常，正在恢复会话' }`。
- `recovered(tenant, instance, driver)`：用传入的新驱动，逐会话（失败互不影响）：
  1. 复核主体：`tenancy.principal(tenant, memberId)`、`assertCanEnterSpace`；
  2. `credentials.revokeSession`；`workspace.prepare`（重新渲染指令）；`credentials.issue`（同一实例 id）；构造工具挂载（与建会话共用 `mountsFor`）；
  3. `driver.resumeSession(kernelSessionId, …)`；
  4. 同一事务（`tx.inTenant`）：复核会话仍为 `active`（仓储 `get`），写审计 `session.recovered`（`after: { instanceId }`，普通审计——授予访问权，不适用 ADR-0016 例外）；复核失败或审计失败即抛错；
  5. 成功：事件 `session.recovered { reason: '会话已恢复；中断时进行中的一轮未完成，如需请重新发送' }`；
  6. 任一步失败：`interruptSession`（见下）；会话已被关闭的只吊销凭据。
  7. 从集合移除并兑现 `done`。
- `interruptSession(tenant, session, { instanceAlive })`：从 `interruptInstance` 抽出（吊销凭据、状态 `interrupted` + 审计例外路径、事件、清理映射与队列、`notifyEnded`）；实例仍存活时另外 `closeSession`（忽略错误）并 `pool.release` 释放名额。`interruptInstance` 改为逐个调用它（`instanceAlive: false`），并从恢复中集合移除。
- `prompt`、`cancel`：会话在恢复中集合 → 503"内核实例正在恢复，请稍后再试"。
- `enqueue`：保持入队时捕获驱动——崩溃前排队的消息绑定旧驱动，执行时随旧进程失败各得到一条 `turn.failed`，不会在新进程上执行（AC3）。
- `deliver`：会话在恢复中 → 返回 false（不阻塞）。

### 待办（`ApprovalService.finish`）

- 会话在恢复中（`sessions.isRecovering`）：处理结果照常提交并立即返回；投递转入后台：`sessions.whenSessionRecovered(sessionId, 60_000)`（会话级，不是实例级：实例就绪后会话可能仍在恢复）后调用 `deliver` 并写 `approval.resolved`（`delivered` 如实记录）。清扫同样不被阻塞。后台任务在事务提交之后派生（ADR-0016：事务内不派生后台任务）。

### 事件（`docs/04-api/asyncapi/session-events.yaml`）

新增 `session.recovering`、`session.recovered`（载荷 `{ reason }`，非终止事件）。工作台 `EVENT_TYPES` 与时间线模型：进入 `notices`，不设 `ended`（AC7）；事件清单对照测试随之更新。

### 冒烟

`tools/stack/src/smoke.ts` 新增 `recoveryCheck`（在会话与待办检查之后、审计链检查之前串行执行）：演示租户建会话并得到一次回复 → 经控制台接口 `GET /api/admin/instances` 选中目标实例：`status = ready` 且 `activeSessions > 0` 的实例必须恰好 1 个（演示租户此时只有本检查的会话处于活动状态；不是恰好 1 个即判检查失败；不为冒烟扩大会话接口）→ 在 runtime-dsh 容器内用已有的 `nodeEval` 写法扫描 `/proc/*/cmdline`，只向命令行中含该实例 id（`--patch` 路径含实例目录）的进程发 `SIGKILL`（运行时镜像没有 `ps` / `pkill`）→ 事件流出现 `session.recovered`（≤ 60 秒）→ 再发消息得到回复 → 关闭会话。

## 接口改动

- `docs/04-api/openapi/runtime-host.yaml`：`LaunchPlan.stateDirs`；新操作 `restartInstance`。
- `docs/04-api/openapi/internal.yaml`：`sendMessage`、`cancelSession` 响应登记 503（`unavailable`，"内核实例正在恢复，请稍后再试"）；`pnpm gen:contracts`。
- `docs/04-api/asyncapi/session-events.yaml`：`session.recovering`、`session.recovered`。

## 数据改动

无迁移：实例状态沿用 `starting` / `ready` / `draining`；`kernel_instances.restarts`（迁移 0003，"同路由键连续重启次数"）语义不变，本步开始在原地重启时写入连续崩溃数。

## 安全与隐私影响

| 项 | 措施 | 验证 |
|---|---|---|
| 凭据 | 恢复前复核主体、先吊销旧凭据再签发新凭据（同一实例 id）；恢复失败的会话吊销全部凭据 | 隔离测试（旧凭据被拒、新凭据可用、停用成员不恢复） |
| 审计 | `session.recovered` 与 active 复核同事务；审计失败即中断该会话（不适用 ADR-0016 例外） | 单测 + 隔离测试（审计失败 → 会话中断、凭据吊销） |
| 实例目录 | 只保留单段 `stateDirs`，其余重建并 `O_EXCL` 写入；状态目录顶层为符号链接时拒绝；计划只取创建时保存的版本 | kernel-port、runtime-launcher、runtime-host 单测 |
| 跨重启持久化（R16） | 安全 patch 仍为最后一层；重启前后工具集与指令不变；保留的 `DSH_HOME` 上 dump-config 禁用行仍禁用 | 契约测试 + kernel-dsh 测试 |
| 不碰 DSH 内部 | 古灵不读写状态目录内容，只决定保留与否 | kernel-boundary-reviewer |
| 租户隔离 | 实例 id 与路由键不变，实例仍不跨租户 | 现有隔离测试 + 池单测 |
| 拒绝服务 | 每次崩溃最多 3 次尝试；连续崩溃 3 次放弃并告警；恢复幂等 | 池单测 |
| 遗留进程 | 删除失败重试；server 启动时删除各 host 全部实例 | 池单测 |
| 敏感数据 | 日志只含实例 id、会话 id、原因与耗时 | 代码审查 |

## 被否决的更简单方案

- 古灵重放对话历史到新实例：上下文失真且等于自行实现会话持久化（ADR-0017 方案 1）。
- 整个实例目录原样复用：上一个进程写入的补丁、启动目录内容会被下一个进程读取（ADR-0017 方案 2）。
- 恢复期间把新消息排队而不是 503：队列跨越恢复失败的边界会让"排队成功"变得不可信；恢复通常只需数秒，明确提示更简单。
- `enqueue` 改为执行时取驱动：恢复先完成时崩溃前排队的消息会在新进程上执行，与"进行中与排队的消息各得到 turn.failed"冲突。
- 待清理集合持久化：server 启动时删除各 host 全部实例已覆盖，不新增表。

## 需要同步的文档

- ADR-0017 定稿为 accepted；ADR-0014 后果中互相引用；`docs/02-architecture/kernel-surface.md`（`session/resume` 与 `dsh-home` 状态目录）；arc42 `06-runtime.md`（实例恢复场景）、`11-risks.md`（R16）。
- `docs/04-api/README.md`（runtime-host 新操作）；`docs/07-operations/README.md`（`instance.recover-gave-up`、`instance.remove-failed` 告警）。
- `specs/003-runtime-sessions/design.md` 遗留项收口；`PRD-session.md` REQ-SES-002 注记；`experiments/README.md` V6（已写）。
- 路线图 2.12、进展日志。

## 验收标准 → 测试

| AC | 测试 |
|---|---|
| AC1 | `packages/kernel-port/test/kernel-port.test.ts`（`stateDirs` 约束）；`packages/runtime-launcher/test/launcher.test.ts`（只保留状态目录、符号链接拒绝、缺失时创建、文件重写）；`apps/runtime-host/test/host.test.ts`（restart：保存的计划、先终止、新 attach 令牌、旧连接 4002、容量排除自身、404 / 422）；`packages/core/test/runtime-pool.test.ts`（退避、状态迁移含排空、同一适配器、一次崩溃只恢复一次） |
| AC2 | 契约测试 `REQ-SES-002 原地重启后恢复会话`（三个工厂）；`packages/core/test/sessions.test.ts`（顺序、单会话失败只中断该会话并释放名额、期间关闭的会话跳过、审计失败中断）；`apps/server/test/recovery.isolation.test.ts`（真实数据库：事件、审计、旧凭据拒绝 / 新凭据可用、恢复后对话继续带历史） |
| AC3 | `sessions.test.ts`（恢复中 503、排队消息 turn.failed）；`packages/core/test/approvals.test.ts`（恢复中处理立即返回、恢复后投递、实例已就绪而会话仍在恢复的窗口内等待会话级结果）；`recovery.isolation.test.ts` |
| AC4 | `runtime-pool.test.ts`（3 次失败放弃并告警、连续崩溃 3 次、无能力内核走原路径、恢复中排空与关停） |
| AC5 | 契约测试 `NFR-AVL-002 同实例 20 个会话恢复率 ≥ 95%` 与 ≤ 30 秒断言（本机与经 runtime-host 的真实 DSH）；`recovery.isolation.test.ts` 故障注入（5 次、窗口 1 秒、恢复率与就绪时间）；冒烟 `recoveryCheck` |
| AC6 | `runtime-pool.test.ts`（待清理重试、健康检查路径进入恢复且不删目录、启动时删除 host 上全部实例、保存的适配器） |
| AC7 | `apps/workbench/test/timeline.test.ts`（恢复提示不结束会话）；`event-types.test.ts`（清单对照） |
| R16 | `packages/kernel-dsh/test/dsh.contract.test.ts`（保留 `DSH_HOME` 后 dump-config 禁用行仍禁用）；契约测试中重启前后工具集与指令不变 |

## 验证方式

`pnpm check`、`pnpm test:contract`、`pnpm test:isolation`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`。

## 修订记录

- 2026-11-16 注记（规格 035，步骤 6.1，ADR-0040 对 ADR-0003 / 0017 的修订）：路由键增加可选维度 `pool`（缺省空串时不变）；`pool = 'eval:<runId>'` 的评测实例只尝试一次原地重启，失败即该评测运行失败，运行结束时停止并删除状态目录；空间实例的恢复不受影响。
- 2026-11-16 注记（规格 036，步骤 6.2；ADR-0041 对 ADR-0017 的修订，接受后生效）：恢复使用 preset 的会话之前，按会话的租户、空间、成员与 `sessions.preset_hash` 定位说明层文件，核对杂凑（T001 后改为成员目录的同级目录 `<tenant>/<space>/<member>~p<h>/AGENTS.md` 中的 server 合并文件，见下一条）。文件缺失时，只在来源（发布版本或草稿）重新渲染仍得到该杂凑时重写，否则该会话按中断处理（"preset 已变化，请新建会话"）。试跑池实例（`pool = 'trial'`）沿用本规格的原地重启，空闲后排空停止并删除状态目录。
- 2026-11-16 注记（规格 036 按 T001 修订，草稿）：preset 会话的说明文件改为成员目录的同级目录 `<tenant>/<space>/<member>~p<h>` 中一个 server 合并渲染的 AGENTS.md。恢复前按（租户, 空间, 成员, `preset_hash`）定位并核对；文件缺失时以来源与当前的三级说明重新渲染，杂凑相同才重写，否则会话中断。DSH 在 `resume` 时会重读 AGENTS.md 并告知变化（E1(d)），所以合并文件从不原地改写。试跑池实例的恢复与空闲停止以 ADR-0043 为准。
- 2026-11-16 注记（规格 038 / 步骤 6.4）：健康检查改为按宿主单飞（非生产宿主挂起不推迟生产宿主的健康检查），远程启动带超时。
