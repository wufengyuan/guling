---
status: accepted
date: 2026-11-13
related: [REQ-KER-001, REQ-APR-001]
---

# ADR-0011 内核驱动协议：ACP 还是 SDK

## 背景
DSH 提供 SDK（`dsh --profile sdk`，stdio JSON-RPC）与 ACP（`dsh --profile acp`，Agent Client Protocol v1）两种自动化驱动方式。包文档显示：SDK 的模型与工作目录在进程级 `initialize` 确定，无回合中取消、无服务端向客户端的请求；ACP 有按会话 `cwd`、`session/cancel`、`session/request_permission`，并可能支持按会话 MCP 声明与模型选择（两份文档描述不一致）。

## 考虑过的方案
1. **ACP**：支持外部应答权限请求与取消，是标准协议。
2. **SDK**：DSH 自有协议，有官方 TS 客户端。

## 实验结论（步骤 1.2–1.5，DSH 0.2.2-rc.1）

安装版本的 `@deepseek-ai/dsh-acp` 提供：`session/new`（绝对 cwd + 按会话 stdio / HTTP MCP 声明及请求头）、`session/list`、`session/resume`、`session/close`、`session/cancel`、`session/set_config_option`（按会话切换 `model` / `reasoning_effort`）、`session/request_permission`（仅根 agent；子 agent 审批固定为拒绝）。不支持 elicitation、`session/load`、fork。npm 页面上旧版 README 声称"拒绝非空 mcpServers"，与安装版本不符——**以安装版本实测为准**。

SDK 驱动：模型与 cwd 在进程级 `initialize` 确定，无取消、无服务端请求，不满足需求。

- V1：按会话 MCP 请求头携带身份（`experiments/results-archive/v1-token.json`）。
- V2：`set_config_option` 按会话切换模型生效；进程内子 agent **不继承**会话挂载的 MCP（`v2-models.json`）。
- V2b：古灵托管的执行者会话可行（`v2b-executor.json`，ADR-0012）。

客户端使用与 DSH 同版本的 `@agentclientprotocol/sdk`（0.2.2-rc.1 对应 1.4.0），版本由方言声明。

## 决策
采用 **ACP**。ACP 客户端、方法名、配置项 id（`model`）、模型值编码（`["<provider>","<model>"]`）只出现在 kernel-dsh 方言中。步骤 1.7 定稿为 accepted。

## 验证方式
实验脚本与契约测试。
