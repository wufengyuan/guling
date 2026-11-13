---
status: proposed
date: 2026-11-13
related: [REQ-KER-001, REQ-APR-001]
---

# ADR-0011 内核驱动协议：ACP 还是 SDK

## 背景
DSH 提供 SDK（`dsh --profile sdk`，stdio JSON-RPC）与 ACP（`dsh --profile acp`，Agent Client Protocol v1）两种自动化驱动方式。包文档显示：SDK 的模型与工作目录在进程级 `initialize` 确定，无回合中取消、无服务端向客户端的请求；ACP 有按会话 `cwd`、`session/cancel`、`session/request_permission`，并可能支持按会话 MCP 声明与模型选择（两份文档描述不一致）。

## 考虑过的方案
1. **ACP**：支持外部应答权限请求与取消，是标准协议。
2. **SDK**：DSH 自有协议，有官方 TS 客户端。

## 决策
待步骤 1.2–1.5 实验结论，在步骤 1.7 定稿；倾向 ACP。无论选哪种，协议细节都只存在于 kernel-dsh 方言中。

## 验证方式
实验脚本与契约测试。
