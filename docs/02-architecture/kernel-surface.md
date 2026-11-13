---
status: draft
dsh-version: 0.2.2-rc.1
---

# DSH 接触面清单

古灵对 DSH 的全部依赖点。每次 DSH 升级必须对照本表检查；新增依赖点必须先登记。步骤 1.1 实测后补全。

| 接触面 | 古灵用途 | 方言字段 | 实测状态 |
|---|---|---|---|
| 启动器 `dsh --profile <name>`、`--patch`、`--dump-config` | 启动实例、组合 profile、契约测试检查组合结果 | `launch` | 待 1.1 |
| profile（bundles 列表 + `cordis.patch.yml`） | 下发 preset、关闭不安全能力 | `compile`、`unsafeItems` | 待 1.1 |
| 驱动：SDK（stdio JSON-RPC）或 ACP（stdio） | 建会话、发消息、取消、应答 | `driver` | 待 1.2–1.4 |
| 会话事件 / 通知 | 时间线、审计、审批 | `normalizeEvent` | 待 1.1 |
| MCP 客户端 | 接入工具总线 | `mcpBinding` | 待 1.2 |
| OpenAI 兼容 provider | 指向模型网关 | `modelBinding` | 待 1.3 |
| 插件管理（`dsh plugin`、`engines.dsh`） | 加载上下文插件（如需要） | `contextPlugin` | 待 1.2 |
| AGENTS.md 指令链 | 偏好类记忆 | `instructionFiles` | 待 1.5 |
| 环境变量、DSH_HOME | 实例隔离 | `launch` | 待 1.1 |
| 会话持久化格式 | **不依赖**，只声明升级后能否恢复 | `sessionFormat` | 待 1.10 |

**明确不碰**：DSH 自带 Web 界面与实例 token、内置定时任务、跨会话引用插件、本地 bash / 文件 / run_code、实验性能力、DSH_HOME 内文件直接读写。
