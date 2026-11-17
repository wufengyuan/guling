---
status: accepted
date: 2026-11-13
related: [REQ-KER-005, REQ-SES-005, NFR-PRIV-002]
---

# ADR-0014 空间实例启动基线

## 背景
实验 V4 与 DSH 文档表明：patch 层整体替换、可被后续层重新开启；`--patch` 是最后一层；DSH 会读取宿主 `~/.agents/skills`、`$DSH_HOME/AGENTS.md`、启动目录 `.env`、`$DSH_HOME/.credentials.yaml`；AGENTS.md 的项目根由 `projectRootMarkers` 决定，默认 `.git`，会一路向上读到含 `.git` 的目录。

## 考虑过的方案
1. **在 profile 的 cordis.patch.yml 中关闭能力**：可被 `--patch` 层重新开启。
2. **安全层作为 runtime-host 传入的最后一个 `--patch`，并隔离进程环境**。

## 决策
选方案 2。kernel-dsh 把安全基线编译进启动计划，runtime-host 只按计划执行，不理解其内容。每个空间实例：
- 安全 patch 永远是最后一层：禁用本地执行 / 文件 / 网络 / 技能 / 子 agent / 目标 / DeepSeek 官方外联 / 插件管理工具行；`agent-instructions` 配置为 `maxBytes: 65536`、`projectRootMarkers: ['.guling-root']`、`instructionFileCandidates: ['AGENTS.md']`、`localInstructionFileCandidates: []`。
- 进程环境：独立 `HOME`、独立 `DSH_AGENTS_HOME`（空）、`DSH_TELEMETRY_DISABLED=1`、`NARB_DISABLE_NATIVE_CACHE=1`（DSH 原生插件从只读镜像就地加载，运行时容器 `/tmp` 保持 `noexec`）、只注入模型网关凭据；启动目录为空目录。
- 工作目录树 `/data/ws/<tenant>/<space>/<user>`，租户目录放 `.guling-root` 标记。
- 契约测试以 `--dump-config` 断言最终组合，并断言模型可见工具 ⊆ 白名单（古灵 MCP 工具 + MCP 资源读取 + todo / goal 只读类）。
- patch 整体替换行配置：profile 编译器必须从方言提供的行默认配置合并，不能只写差异字段。

## 后果
- 正面：V4 实测——模型只见白名单工具；三级 AGENTS.md 按用户隔离；宿主技能不可见；前置层重新开启 bash 无效。
- 负面：方言需维护被禁用行清单与行默认配置；DSH 新增工具行默认会出现在模型可见工具中，必须由契约测试的白名单断言发现。

## 残余风险（步骤 1.9 安全审查）

- 同一运行时容器内，runtime-host 与所有 DSH 实例以同一 uid 运行：一个实例若被攻破（需要 DSH 自身漏洞，因为本地执行与文件工具已关闭），可读取同容器其他实例的 `dsh-home`（含会话记录与挂载头中的会话凭据）以及 runtime-host 的初始环境（`/proc/<pid>/environ`）。
- 缓解：会话凭据可即时吊销、只在数据平面有效且绑定实例（ADR-0010）；宿主启动后从进程环境删除密钥；容器非 root、只读根文件系统、无外网。
- 根治：Kubernetes 启动器改为每实例一个 Pod（步骤 4.6）；compose 单机形态保留此风险并在部署文档中说明。

- 实例原地重启（ADR-0017）保留 `dsh-home`，本基线"每次启动 `DSH_HOME` 为空"的前提在重启时不再成立，残余风险见 R16。

## 验证方式
`experiments/src/v4-baseline.ts`；kernel-contract 中的"不安全能力不可开启"与"工具白名单"用例。

## 补充（2026-11-15，ADR-0030，步骤 4.6，规格 025）

- "根治"一条改为：每实例一个 Pod 的启动器推迟到步骤 7.1（NFR-SEC-001）。
- 步骤 4.6 的 Kubernetes 形态为每个 DSH 版本一个运行时 StatefulSet。同容器同 uid 的残余风险（R11）在 compose 与 Kubernetes 中都保留，试点约束为一套部署一个租户。
- 缓解：运行时状态目录改为内存型（tmpfs / 内存型 `emptyDir`）；运行时池按年龄回收实例（≤ 180 天）。

## 修订记录

- 2026-11-13（规格 003 冒烟后，autonomous）：进程环境增加 `NARB_DISABLE_NATIVE_CACHE=1`。原因：DSH 的原生插件加载器默认把 `.node` 复制到 `os.tmpdir()` 再加载，运行时容器的 `/tmp` 为 noexec，实例启动即退出；该变量让插件从只读镜像就地加载，`/tmp` 继续保持 noexec（对安全是收紧而非放宽）。运行时镜像 `ALLOWED_ENV` 同步加入，单测 `runtime-images.test.ts` 保证镜像白名单覆盖方言环境变量。决策本身不变。

## 补充（2026-11-16，ADR-0041，规格 036，步骤 6.2 实施）

- 本 ADR 按 [ADR-0041](0041-agent-factory-per-session-presets.md)"对既有 ADR 的修订"中 ADR-0014 一条修订，随规格 036 实施生效；推迟到所属步骤恢复时生效的部分除外。

## 修订（ADR-0043，规格 038，2026-11-16）

- 非生产运行时宿主使用与空间实例相同的启动基线（同一镜像、同一白名单与 profile 编译，契约用例锁定）；同容器同 uid 的残余风险范围限于同一租户（R92）。

## 修订（ADR-0044 / ADR-0045，2026-11-17，开发阶段接受）

- 按 [ADR-0044](0044-personal-instances-gvisor-network-boundary.md)、[ADR-0045](0045-personal-instance-capabilities-and-profile-preparation.md)"对既有 ADR 的修订"写入。原决策正文保留供追溯；新决策随步骤 9.1、9.2 实施落地，落地前现有实现的行为不变。Linux / 生产形态的前提见上述 ADR 的"前提"一节。
- ADR-0044：启动基线只适用于共享实例（执行者池、评测、试跑池）；个人实例的组合见 ADR-0045；工作目录树增加用途一级。
- ADR-0045：个人实例与创作实例按其能力集（方言 `personalLayer`）重新开启本地文件与终端、工作流、skill、进程内子 agent（含 `agent-team` 行）与 `tool-goal`，联网与 DeepSeek 官方外联行仍禁用；"安全 patch 永远是最后一层"保留，但在个人实例中不是安全边界，安全只依赖 ADR-0044 的沙箱与网络边界。
