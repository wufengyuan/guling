---
status: accepted
date: 2026-11-14
related: [REQ-SES-002, NFR-AVL-002, ADR-0009, ADR-0010, ADR-0011, ADR-0014, ADR-0016]
---

# ADR-0017 实例崩溃后原地重启并恢复会话：只保留内核声明的状态目录

## 背景

规格 003 在实例异常退出时把其上的会话全部标为中断，用户必须新建会话、丢失上下文；NFR-AVL-002 要求可恢复会话恢复率 ≥ 95%。DSH 0.2.2 的 ACP 提供 `session/resume`（ADR-0011），但会话状态由内核自己保存在 `DSH_HOME` 中——我们不读不写这些文件（硬规则"不碰 DSH 内部"），只能让新进程看到同一份目录。

另一方面，`packages/runtime-launcher` 的启动代码要求"每次启动都用全新的实例目录"（目录已存在即拒绝），以免上一个进程在目录里预埋符号链接等内容影响下一个进程；ADR-0014 的启动基线也以"每次启动 `DSH_HOME` 为空"为前提（DSH 启动时读取 `$DSH_HOME/AGENTS.md` 与 `$DSH_HOME/.credentials.yaml`）。

实验 V6（`experiments/src/v6-resume.ts`，结果 `experiments/results-archive/v6-resume.json`，DSH 0.2.2-rc.1）：进程被杀后，保留 `dsh-home` 一个子目录、其余全部重建并重新启动，`session/resume` 成功（约 0.8 秒），模型请求中带有崩溃前的历史，工具调用使用恢复时传入的新凭据；全新目录或未知会话 id 恢复失败。只保留 `dsh-home` 与保留全部三个目录结果相同。

## 决策驱动因素

- 恢复会话上下文（NFR-AVL-002），且不读取、不解析内核的会话文件。
- 内核无关：runtime-host 与运行时池不认识 DSH 的目录结构。
- 尽量少保留上一个进程留下的东西。
- 失败即降级：恢复不了的会话照旧中断并告知（规格 003）；授予访问权的动作审计失败即拒绝（ADR-0016）。

## 考虑过的方案

1. **新实例 + 由古灵重放对话历史**：不复用任何目录。缺点：重放的不是内核的真实上下文（工具结果、压缩摘要、子 agent 状态都会失真），等于古灵自己实现一份会话持久化。
2. **原地重启，整个实例目录原样复用**：最简单。缺点：补丁文件、启动目录、HOME 中上一个进程可能写入的任何内容都被下一个进程读取。
3. **原地重启，只保留内核在启动计划中声明的状态目录**（选定）。
4. **把会话迁移到另一个已有实例**：需要跨实例搬运内核状态，DSH 不支持。

## 决策

选择方案 3。

- **kernel-port**：`LaunchPlan.stateDirs`（缺省空；每项必须是单段路径、属于 `dirs`、不与启动目录重叠、不包含任何 `files` 路径）。`KernelCapabilities.resume` 的含义明确为"保留 `stateDirs` 原地重启后 `resumeSession` 可恢复会话"，由契约测试验证（假内核、本机 DSH、经 runtime-host 的 DSH）。方言为 DSH 0.2.2 声明 `['dsh-home']`。
- **runtime-host**：新增"原地重启"操作：终止仍在运行的进程、删除实例根下除状态目录以外的一切、按创建时已校验并保存的启动计划重建并启动（调用方不能换计划），返回新的一次性 attach 令牌；实例 id 不变。状态目录顶层是符号链接或非目录时拒绝；不存在时创建为空目录（内核随后无法恢复会话，会话按失败处理）。
- **运行时池**：实例退出或健康检查判定挂起后，若内核声明 `resume` 且计划有 `stateDirs`，原地重启（每次崩溃最多 3 次尝试，退避 1 s / 4 s / 16 s）。崩溃预算：实例在成功恢复后保持就绪不足 60 秒又崩溃，计入连续崩溃数；连续崩溃数达到 3 时不再尝试，直接放弃；保持就绪满 60 秒清零。放弃时停止实例、中断全部会话并告警（REQ-SES-002）。
- **会话层**：恢复每个会话前先吊销旧凭据、签发新凭据（ADR-0010），再以新凭据挂载调用 `resumeSession`；`session.recovered` 审计与"会话仍为 active"的复核在同一事务提交——恢复是授予访问权的动作，不适用 ADR-0016 的例外：审计失败即中断该会话（吊销新凭据、关闭内核会话）。单个会话恢复失败只中断该会话。

## 后果

- 正面：实例崩溃后会话保留上下文继续；实例 id 不变，事件路由、待办（含进行中的 `ask_user`）不受影响；对没有 `resume` 能力或未声明状态目录的内核自动退回"中断并告知"。
- 负面 / 代价：
  - **新的跨重启持久化途径**：`dsh-home` 跨进程保留，上一个进程写入其中的内容会成为下一个进程的启动输入（例如 `$DSH_HOME/AGENTS.md` 指令、`$DSH_HOME/.credentials.yaml`），而 ADR-0014 的基线原本以空 `DSH_HOME` 为前提。前提条件：上一个进程已被攻破（需要 DSH 自身漏洞——本地执行、文件、网络工具在空间实例中均已关闭）或 DSH 自己写入了这些文件；影响范围限于同一实例（同一租户、同一路由）。缓解：安全 patch 仍是最后一个 `--patch` 层，`DSH_HOME` 中的配置不能重新开启被禁用的行；契约测试断言重启前后模型可见工具集与指令内容不变，kernel-dsh 测试对保留的 `DSH_HOME` 运行 `--dump-config` 断言禁用行仍为禁用。已调查能否在安全 patch 中关闭对 `$DSH_HOME/AGENTS.md` 的加载：DSH 0.2.2 的 `agent-instructions` 说明把用户全局链的位置定为进程策略而非行配置（`dsh-agent-instructions/README.md` 第 40 行），无法关闭；契约测试中"重启前后指令内容不变"能发现被预埋的全局指令，但不是运行期防线。登记为残余风险 R16，根治与 R11 一同在 4.6（每实例一个 Pod、只读挂载以外的状态目录加密或签名）评估。
  - 崩溃时进行中的一轮丢失（内核调用已失败），用户需重新发送；时间线明确提示。
  - server 重启后的恢复不在本决策范围：server 重启时进程内驱动与 attach 令牌丢失，仍按规格 003 对账为中断，并删除各 runtime-host 上的全部实例（阶段 8 高可用再议）。
  - runtime-host 自身重启后实例记录丢失，原地重启返回 404，池在 3 次尝试后放弃并中断会话。

## 验证方式

- 契约测试（`packages/kernel-contract/src/suite.ts`，工厂：`packages/kernel-contract/test/fake.contract.test.ts`、`packages/kernel-dsh/test/dsh.contract.test.ts`、`e2e/kernel/remote-dsh.contract.test.ts`）：原地重启后恢复会话（历史延续、新凭据生效、工具集与指令不变、≤ 30 秒）；20 个会话恢复率 ≥ 95%；未知会话 id 失败。
- `packages/kernel-dsh/test/dsh.contract.test.ts`：保留的 `DSH_HOME` 上 `--dump-config` 禁用行仍为禁用。
- 单测：`packages/runtime-launcher/test/launcher.test.ts`、`apps/runtime-host/test/host.test.ts`、`packages/core/test/runtime-pool.test.ts`、`packages/core/test/sessions.test.ts`。
- 隔离测试：`apps/server/test/recovery.isolation.test.ts`。冒烟：`recoveryCheck`。

## 补充（2026-11-16，ADR-0041，规格 036，步骤 6.2 实施）

- 本 ADR 按 [ADR-0041](0041-agent-factory-per-session-presets.md)"对既有 ADR 的修订"中 ADR-0017 一条修订，随规格 036 实施生效；推迟到所属步骤恢复时生效的部分除外。

## 修订（ADR-0043，规格 038，2026-11-16）

- 试跑实例放弃恢复后不做路由重启并进入冷却（`NONPROD_CRASH_COOLDOWN_MINUTES`）；健康检查按宿主单飞，挂起的非生产宿主不推迟生产健康检查；远程启动有超时（`RUNTIME_LAUNCH_TIMEOUT_MS`）。

## 修订（ADR-0044 / ADR-0045，2026-11-17，开发阶段接受）

- 按 [ADR-0044](0044-personal-instances-gvisor-network-boundary.md)、[ADR-0045](0045-personal-instance-capabilities-and-profile-preparation.md)"对既有 ADR 的修订"写入。原决策正文保留供追溯；新决策随步骤 9.1、9.2 实施落地，落地前现有实现的行为不变。Linux / 生产形态的前提见上述 ADR 的"前提"一节。
- ADR-0044：个人实例的 `DSH_HOME` 跨空闲停止保留，例外见下条。
- ADR-0045：可执行组合包以任何方式离开有效插件集，或准备时 `--dump-config` 发现漂移，即删除并重建该实例的 `DSH_HOME` 与 HOME，在所有层级隔离工作区中的项目配置（含 `.git/hooks` 与 `.git/config` 中可执行的键），该实例的会话不能再恢复；profile 在 `DSH_HOME` 之外准备、逐项只读挂载。删除整个目录不算读写其内容。
