# 古灵文档地图

古灵采用"文档即代码"：文档与代码在同一仓库、同一次提交里演进，由 `pnpm docs:check` 和 CI 门禁保证一致。

## 六类文档

| 类型 | 位置 | 编号 | 唯一事实来源 |
|---|---|---|---|
| 需求 | [01-requirements](01-requirements/) | `REQ-<域>-<序号>`、`NFR-<类>-<序号>` | PRD / NFR 文件 |
| 架构 | [02-architecture](02-architecture/) | `ADR-NNNN` | arc42 章节 + ADR |
| 设计 | [03-design](03-design/)、`specs/` | `DES-<模块>-<序号>`、`specs/NNN-*` | 设计文档 |
| 接口 | [04-api](04-api/) | OpenAPI `x-req` 标注需求 | YAML（代码由它生成） |
| 数据库 | `packages/db/migrations/` + [05-database](05-database/) | 迁移文件名 | SQL 迁移（数据字典自动生成） |
| 路线图 | [06-roadmap](06-roadmap/) | 步骤 `<阶段>.<序号>` | roadmap.md |

辅助：[07-operations](07-operations/)（部署、运维、升级、应急）、[08-compliance](08-compliance/)（合规对照与证据）、[templates](templates/)（全部模板）、[proposal](proposal/古灵-生产级实施方案.md)（实施方案）。

## 编号规则

- 需求域代码：`TEN` 租户与成员、`SES` 会话与运行时、`KER` 内核、`DP` 数据平面、`MOD` 模型、`EGR` 出域、`KB` 知识库、`MEM` 记忆、`APR` 审批、`AUD` 审计、`FAC` Agent 工厂、`ART` 产物、`EVL` 评测、`CH` 接入渠道、`OPS` 运维部署、`SBX` 代码执行、`PLG` DSH 插件、市场与创作。
- NFR 类代码：`SEC` 安全、`PRIV` 隐私、`PERF` 性能、`AVL` 可用性、`UPG` 可升级性、`OPS` 可运维性、`CMP` 合规。
- 编号只增不复用；废弃的需求标注 `废弃` 并说明原因。
- 测试名以需求编号开头，例如 `describe('REQ-SES-003 会话固定在实例上', …)`。

## 改什么，先读什么

| 要改的东西 | 先读 |
|---|---|
| 任何东西 | 本文件、[CLAUDE.md](../CLAUDE.md)、[路线图](06-roadmap/roadmap.md) |
| 与 DSH 交互的代码 | [ADR 索引](02-architecture/adr/README.md) 中内核相关 ADR、[DSH 接触面清单](02-architecture/kernel-surface.md)、[构件视图](02-architecture/arc42/05-building-blocks.md) |
| 权限、令牌、PEP、出域 | [横切概念](02-architecture/arc42/08-crosscutting.md)、[PRD 数据平面](01-requirements/PRD-data-plane.md)、[NFR](01-requirements/NFR.md) |
| 接口 | [04-api](04-api/README.md) 与对应 PRD |
| 表结构 | [数据库设计](05-database/design.md) |
| 部署 | [部署视图](02-architecture/arc42/07-deployment.md)、[运维](07-operations/README.md) |

## 文档状态

文档头部写 `status:`：`draft` → `approved (autonomous, <日期>)` 或 `approved (<批准人>, <日期>)` → `superseded by <编号>`。自主开发模式下，批准由 docs-consistency-reviewer 子 agent 把关，用户可随时复核。
