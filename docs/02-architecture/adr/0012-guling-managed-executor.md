---
status: proposed
date: 2026-11-13
related: [REQ-KER-003, REQ-KER-002]
---

# ADR-0012 执行者（executor）由古灵托管的关联会话承担

## 背景
架构要求 orchestrator（可用云端模型）只见句柄与脱敏事实，executor（本地模型）在域内取数。实验 V2 表明：DSH 进程内子 agent 不继承会话挂载的 MCP 工具与身份头；ACP 可按会话选择模型。

## 考虑过的方案
1. **DSH 进程内子 agent**：配置简单；但子 agent 无数据工具、无身份，且审批固定拒绝，无法承担取数。
2. **古灵托管的关联会话**：工具总线提供 `delegate_executor` 工具；被调用时会话代理在同一实例中开一个关联会话，选择执行模型，挂载由父会话派生的令牌，执行完把摘要作为工具结果返回。
3. **静态 MCP 配置 + 进程级身份**：每用户一个实例，成本不可接受。

## 决策
选方案 2。空间实例关闭 DSH 子 agent 工具（`tool-subagent`、`tool-subagent-fork`、`tool-subagent-control`）。执行者令牌带 `parentSessionId`，范围不超过父会话；执行者结果回到 orchestrator 后，下一次发往云端的请求仍经出域网关判定。

## 后果
- 正面：模型选择与身份完全由古灵掌控；与 DSH 子 agent 实现解耦，升级风险低。
- 负面：一次委派多一个会话的开销（V5：约 20–30 ms 内核开销）；需要会话代理处理嵌套调用的超时与取消。

## 验证方式
`experiments/src/v2b-executor.ts`；阶段 3 隔离套件中的执行者用例。
