---
status: approved (autonomous, 2026-11-13)
---

# PRD 内核接入与升级（KER）

### REQ-KER-001 内核契约
- **优先级**：P0 · **来源**：ADR-0004 · **步骤**：1.7
- **验收标准**：kernel-port 定义五个接口的古灵自有类型、能力表、标准事件、错误码；业务代码只依赖 kernel-port。

### REQ-KER-002 上下文令牌穿过内核
- **优先级**：P0 · **来源**：ADR-0010 · **步骤**：1.2、1.9
- **验收标准**：同一实例内不同用户的工具调用分别以各自身份到达 PEP；模型无法读取或改写令牌；子 agent 的调用沿用父会话令牌。

### REQ-KER-003 双模型分工
- **优先级**：P0 · **来源**：架构 v0.5 模型网关 · **步骤**：1.3
- **验收标准**：同一会话中 orchestrator 与 executor 可路由到不同模型（云端 / 本地）；若内核不能按会话选模型，平台按能力表退化为"全域内"（父会话实例的模型路由全部在域内时执行者共用该模型，否则不提供执行者）并在控制台提示。
- **注**：古灵托管的执行者会话（ADR-0012）、L3 只对域内执行者开放与时间线子 agent 展示在步骤 4.10 实现（规格 010 推迟项）。
- **修订（2026-11-15，规格 024 / ADR-0029 起草时）**：验收标准中的退化形态"按模型分实例"移出本条，列入路线图 7.1。理由：目前没有按模型划分的实例池（实例按租户、内核版本与 profile 哈希复用），执行者凭据又绑定父会话所在实例（ADR-0010 / 0012），该形态需要先有按模型的实例池与跨实例的凭据派生。"全域内"退化在 4.10 实现。

### REQ-KER-004 外部应答提问与权限请求
- **优先级**：P0 · **来源**：架构 v0.5 审批 · **步骤**：1.4、2.7
- **验收标准**：内核的提问与权限请求能由古灵应答；不支持时以古灵 MCP 提问工具替代；能力表声明。

### REQ-KER-005 空间实例的安全基线
- **优先级**：P0 · **来源**：架构 v0.5 隔离规则 · **步骤**：1.5、1.9
- **验收标准**：编译出的 profile 关闭本地 bash / 文件 / run_code、跨会话引用、内置定时任务，且 preset 无法重新开启；契约测试断言这些工具不存在。

- 注记（2026-11-16，规格 036 实施）：preset 没有 patch 通路，kernel-dsh 删除了预留的 preset 层，启动组合与 preset 无关（契约测试锁定）。

- **修订注记（2026-11-17，ADR-0044 / ADR-0045 已接受，本注记生效；实现见阶段 9）**：本条的安全基线只适用于共享实例（执行者池、评测、试跑池，见 REQ-SES-001 修订注记），它们不加载第三方插件。个人实例与创作实例改按 REQ-KER-010：本地文件与终端、skill、进程内子 agent（含 `agent-team` 行）、工作流重新开启，安全不再依赖 patch 层，而依赖 gVisor 沙箱、网络边界与网关（ADR-0044）。跨会话引用与内置定时任务在所有实例中都不可用。

### REQ-KER-006 契约测试与支持矩阵
- **优先级**：P0 · **步骤**：1.8、1.10
- **验收标准**：契约套件对假内核与支持矩阵中每个 DSH 版本运行；新版本全绿才进入支持矩阵。

### REQ-KER-007 升级检查工具
- **优先级**：P0 · **步骤**：1.10
- **验收标准**：`pnpm kernel:check <版本>` 安装候选版本、探测能力、运行契约 / 隔离 / 评测，输出"可直接升级"或"需在方言补差异（失败用例 → 方言字段）"的 Markdown 报告。

### REQ-KER-008 运行时镜像与多版本并存
- **优先级**：P0 · **步骤**：1.9、1.10
- **验收标准**：每个 DSH 版本一个运行时镜像；同一部署可同时运行两个版本的实例；运行时池记录每个实例的内核描述。

### REQ-KER-009 草稿 preset 热加载
- **优先级**：P1 · **步骤**：1.5、6.2
- **验收标准**：草稿 preset 能加入运行中的空间实例而不影响已有会话；不支持时退化为试跑实例。

- 注记（2026-11-16，规格 036 实施）：以按会话映射满足——草稿与新版本加入运行中的实例、不重启、不影响已有会话（kernel-contract 用例）；草稿按策略只放在试跑池实例上。

### REQ-KER-010 个人实例的能力集

- **状态**：approved (autonomous, 2026-11-17)
- **优先级**：P0
- **来源**：用户决定（2026-11-17，"与 DSH 一样"）；协调者决定（本地工具缺省开启、暂不联网）；ADR-0045
- **用户故事**：作为成员，我希望在个人实例中使用与 DSH 相同的本地文件、终端、skill、子 agent 与工作流，以便像单机 DSH 一样完成工作。
- **验收标准**：
  1. 个人实例的启动组合开启：`tool-bash`、`tool-pwsh`、`tool-jobs`、`tool-fs`、`tool-fs-search`、`tool-working-directory`、`tool-workflow`、`workflow-ptc`、`ptc-runtime`、`tool-skill`、`skill-filesystem`、`tool-subagent`、`tool-subagent-fork`、`tool-subagent-control`、`tool-goal`，以及方言列出的 `agent-team`、`tool-agent-team`（0.2.2-rc.2 起）。契约测试以 `--dump-config` 断言。
  2. 以下行保持禁用，契约测试断言：`tool-web`、`web`、`web-search-deepseek`、`web-deepseek-api`、`web-fetch-http`、`llm-deepseek`、`llm-deepseek-account`、`deepseek-account`、`session-log-deepseek`、`plugin-package-inventory-deepseek`、`tool-plugin-manager`（创作实例除外）；插件市场组合包不加入。
  3. 空间配置提供"本地工具"开关，缺省开启。关闭时该空间的个人实例恰好禁用 `tool-bash`、`tool-pwsh`、`tool-jobs`、`tool-fs`、`tool-fs-search`、`tool-working-directory`、`tool-workflow`、`workflow-ptc`、`ptc-runtime` 这 9 行（契约测试断言），代码执行改用 `code_run`（REQ-SBX-001）；开关变化按 REQ-SES-010 第 5 条生效。
  4. patch 层不是安全边界：契约测试另断言"插件重新开启被禁用的联网行后，个人实例仍连不到允许上游以外的地址"（NFR-SEC-008）。
  5. 驱动的 ACP `initialize` 中 `clientCapabilities` 为空（契约测试断言）。
  6. 业务代码按 `KernelCapabilities` 新增的能力（`personalComposition`、`profilePreparation`、`externalProfileDir`、`permissionForwarding`）分支，不按 DSH 版本号分支。
- **实现步骤**：路线图 9.2

### REQ-KER-011 profile 只经 DSH 文档化接口准备

- **状态**：approved (autonomous, 2026-11-17)
- **优先级**：P0
- **来源**：ADR-0045（对"不碰 DSH 内部"规则的精确修订）
- **用户故事**：作为平台运维，我希望插件只经 DSH 自己的命令行装进实例，古灵不读写 DSH 的内部文件，以便 DSH 升级时古灵不因内部格式变化而失效。
- **验收标准**：
  1. 插件的安装与卸载只经 `dsh plugin --profile acp add|remove <来源>` 在准备沙箱中完成，来源只能是内部包源视图中按完整性值固定的包（REQ-PLG-006）；由 DSH 自己写入。
  2. 古灵的其余配置只经启动参数 `--patch` 与环境变量下发。
  3. 古灵代码从不打开、读取、写入或解析 `DSH_HOME` 下的任何文件；删除整个目录（重建、实例销毁、保留期清理、擦除）不在此限，且删除不跟随链接。依赖规则与审查清单锁定：只有 `packages/kernel-dsh` 与运行时宿主的准备入口可以调用 `dsh plugin`。
  4. 准备后在**无网络**的准备沙箱中运行 `dsh --dump-config`，比较完整行清单（行 id、所属包、启用状态）与期望清单（ADR-0045），不一致即重建 `DSH_HOME` 后重新准备，仍不一致即该实例不启动并给出中文原因。这一比较是一致性检查，不是安全检查。
  5. 宿主侧不直接读取工作区：打包与索引在准备沙箱中进行；打包拒绝链接与特殊文件（PX-E15）。
- **实现步骤**：路线图 9.2
