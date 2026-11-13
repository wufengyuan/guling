---
status: approved (autonomous, 2026-11-13)
spec: 001-kernel-adapter
requirements: [REQ-KER-001, REQ-KER-002, REQ-KER-003, REQ-KER-004, REQ-KER-005, REQ-KER-006, REQ-KER-008, REQ-SES-006, NFR-SEC-002]
roadmap-step: 1.7–1.9
---

# 内核适配层：kernel-port、kernel-contract、kernel-dsh、runtime-launcher、runtime-host

## 目标

把阶段 1 实验验证过的 DSH 接入方式产品化：古灵业务只依赖古灵自有的内核契约；DSH 的一切细节集中在按版本组织的适配器里；DSH 进程由与版本无关的 runtime-host 在无外网的内核网络中托管。

## 用户故事

- 作为平台研发，我希望业务代码只面对 `KernelAdapter` / `KernelDriver` / `HarnessEvent`，DSH 升级时业务代码不改。
- 作为运维，我希望 DSH 实例运行在无外网出口的网络里，由 runtime-host 按启动计划拉起和回收。
- 作为安全负责人，我希望每个空间实例都以安全基线启动，并能自动证明不安全能力不可用、身份凭据不外泄。

## 验收标准

- **AC1（REQ-KER-001）** kernel-port 只依赖 zod，定义 `KernelAdapter`、`KernelDriver`、`KernelCapabilities`、`KernelDescriptor`、`KernelProfile`、`ToolMount`、`LaunchPlan`、`StdioChannel`、`HarnessEvent`、`KernelError`；`pnpm lint` 证明没有其他依赖。
- **AC2（REQ-KER-006）** kernel-contract 提供可对任意 `KernelAdapter` 运行的契约套件与假内核；假内核全部通过。
- **AC3（REQ-KER-002）** 同一实例两个会话各自挂载带不同会话凭据的工具服务，工具侧收到各自凭据；模型请求中不出现凭据值。
- **AC4（REQ-KER-003）** 按会话切换模型后，模型网关收到新模型名；同一实例中两个会话可同时使用不同模型。
- **AC5（REQ-KER-005）** 安全基线：
  1. 模型可见工具 ⊆ 方言白名单（`mcp__<挂载名>__*` + 方言列出的只读类原生工具）；`tool-subagent*`、bash、文件、网络、技能工具不存在；尝试调用 bash 得到"工具不存在"。
  2. 启动计划中安全层是最后一个 patch；在它之前的层重新开启 bash 无效（以内核自身的组合结果检查，DSH 为 `--dump-config`）。
  3. 进程隔离：独立 `HOME` 与 `DSH_AGENTS_HOME`、关闭遥测、空启动目录；宿主 `~/.agents/skills` 不可见。
  4. AGENTS.md 指令链以 `.guling-root` 标记为上界：同空间用户各自只读到租户、空间、本人三级。
- **AC6（REQ-KER-004）** 内核发起的权限请求一律拒绝（无论有无处理器、处理异常或超时），并以 `permission.requested`（decision=rejected）事件上报。
- **AC7（REQ-SES-006）** 未知内核通知被归一化为 `kernel.unknown`，保留原始载荷；原始载荷与内核错误中的请求头、凭据字段被脱敏。
- **AC8（REQ-KER-008）** runtime-host 不引用 kernel-dsh 与任何 DSH 包（依赖规则强制）；只执行可执行程序白名单内的命令；只接受环境变量名白名单内的变量；子进程环境从空开始，不继承 runtime-host 自身环境；密钥按名字由宿主注入；文件路径不能越出实例根目录；经 Bearer 认证的 WebSocket 中继 stdio，不记录帧内容；进程退出时上报。
- **AC9（REQ-KER-006）** kernel-dsh 对 DSH 0.2.2-rc.1 通过全部契约用例（`pnpm test:contract`）。
- **AC10（NFR-SEC-002）** 契约运行结束后扫描：全部 `HarnessEvent`、驱动日志、模型网关收到的请求中，会话凭据出现次数为 0。
- **AC11（REQ-KER-008）** 运行时镜像 `guling-dsh-runtime:0.2.2-rc.1` 以非 root 运行，只接入 kernel 网络，`/healthz` 正常；从该容器访问外网失败。

## 边界情况

- 不支持的 DSH 版本：适配器拒绝创建驱动，返回 `unsupported-version`；内核缺少平台要求的能力：`missing-capability`。
- DSH 进程启动失败或中途退出：驱动所有挂起请求以 `closed` 失败，并产生 `instance.exited` 事件。
- runtime-host 认证失败：拒绝连接，不启动任何进程。

## 不做（及其后续步骤）

- REQ-KER-002 中"子 agent 沿用父会话令牌"：由 ADR-0012 的古灵托管执行者会话替代，在步骤 3.1 实现委派工具；本规格只断言 `tool-subagent*` 不存在。
- REQ-KER-003 的退化路径（按模型分实例 / 全域内）：本版本 DSH 支持按会话选模型，退化路径在步骤 2.4 运行时池中按能力实现。
- REQ-KER-004 中的 `ask_user` 与写操作审批：步骤 2.7、3.1（ADR-0013）。
- REQ-KER-008 中的两个内核版本并存与实例内核描述记录：步骤 1.10、2.4。
- 工作区目录 `/data/ws/<tenant>/<space>/<user>` 与 `.guling-root` 标记由会话代理创建（步骤 2.5）；本规格的契约测试自行创建。
- 运行时池调度、会话代理、preset 编译（步骤 2.4、2.5、阶段 6）；kernel:check 工具（步骤 1.10）。
