---
status: accepted
date: 2026-11-13
related: [REQ-APR-001, REQ-APR-002, REQ-APR-003, REQ-KER-004]
---

# ADR-0013 人在回路（写操作审批、向用户提问）由工具总线异步处理

## 背景
实验 V3 / V4 与 DSH 文档表明：ACP 只把根 agent 的本地工具审批转为 `session/request_permission`，子 agent 审批固定拒绝；ACP 不支持 elicitation，提问工具不在 ACP 组合中；MCP 工具调用默认 60 秒超时；在 macOS 上 DSH 本地写工具未经审批即写到工作区之外。审批可能需要数分钟到数小时。

## 考虑过的方案
1. **依赖 DSH 本地审批（request_permission）**：只覆盖 DSH 本地工具，而这些工具在空间实例中已关闭；不覆盖 MCP 写工具。
2. **阻塞式 MCP 工具等待人工**：受工具超时限制，长时间占用会话。
3. **异步：工具总线立即返回"已提交"，人工处理后由会话代理把结果作为新消息推回会话**。

## 决策
选方案 3：
- PEP 判定 `needs_approval` 的写工具：立即返回结构化结果 `{ status: "pending_approval", approvalId }`；审批通过后由数据平面执行写操作，会话代理向会话发送"审批 #id 已通过，执行结果：…"；拒绝或超时同样推回。
- 古灵提供 `ask_user` MCP 工具：返回"问题已发送"；用户回答作为下一条用户消息进入会话。
- ACP `request_permission` 作为兜底：空间实例理论上不会出现；一旦出现一律拒绝并审计（失败即拒绝）。
- 会话代理为每个会话维护消息队列（ACP 每会话只允许一个进行中的 prompt）。

## 后果
- 正面：不受工具超时限制；审批与提问统一进入待办中心；与内核实现解耦。
- 负面：agent 需在提示中理解"待审批"状态；会话代理需要队列。

## 验证方式
阶段 2.7 审批测试；阶段 3 写操作端到端用例。

## 补充（2026-11-16，ADR-0041，规格 036，步骤 6.2 实施）

- 本 ADR 按 [ADR-0041](0041-agent-factory-per-session-presets.md)"对既有 ADR 的修订"中 ADR-0013 一条修订，随规格 036 实施生效；推迟到所属步骤恢复时生效的部分除外。

## 修订（ADR-0043，规格 038，2026-11-16）

- 试跑会话（草稿 preset 或草稿插件）中的写工具在 PDP 判定之后不执行、不建审批，审计 `tool.write-skipped-trial`。

## 修订（ADR-0045，2026-11-17，开发阶段接受）

- 按 [ADR-0045](0045-personal-instance-capabilities-and-profile-preparation.md)"对既有 ADR 的修订"写入。原决策正文保留供追溯；新决策随步骤 9.2、9.5 实施落地，落地前现有实现的行为不变。Linux / 生产形态的前提见上述 ADR 的"前提"一节。
- ADR-0045：个人实例与创作实例中，DSH 原生的 `session/request_permission` 不再一律拒绝：先过古灵的自动规则（要求恰好一个此前同 `toolCallId` 的 `tool_call` 并冻结其参数），再按 DSH 缺省交给成员，回合阻塞等待应答，超时与会话结束按拒绝（REQ-APR-005）；个人实例中 `plugin_manager` 一律拒绝，创作实例中对 DSH 一律答拒绝，只把"安装作者工作区内的本地目录"作为安装请求交给作者确认。工具总线上 MCP 写工具的审批仍按本 ADR 异步处理；共享实例保持一律拒绝。
