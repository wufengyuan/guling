---
status: approved (autonomous, 2026-11-13)
---

# PRD 总览

## 愿景

让医院、企业、政务等组织在数据不出域的前提下，安全地使用多智能体完成日常业务、质控审计、分析研究，并把好用的 agent 与产物沉淀为组织资产。

## 产品方向（2026-11-17，用户决定；相关需求已批准、ADR-0044–0047 已接受，开发阶段）

古灵是"带医疗数据的多用户 DSH"：用户看到的、用到的与 DeepSeek Harness 一样（工作台、插件、skill、在对话中创作插件），为 DSH 开发的插件原样可用；古灵只补上 DSH 没有的部分——多用户、数据接入（经数据插件与数据网关），以及由此需要的权限、审计与数据控制。需求见 [PRD-plugins](PRD-plugins.md) 与各 PRD 中标为 draft 的条目，架构见 ADR-0044 至 ADR-0047（proposed）。

## 用户角色

| 角色 | 代码 | 主要入口 |
|---|---|---|
| 平台管理员 | `platform_admin` | 管理控制台（租户开通、实例与版本） |
| 租户管理员 | `tenant_admin` | 管理控制台（成员、空间、模型、连接器、策略） |
| 空间负责人 | `space_owner` | 管理控制台 + 工作台（空间配置、审批、发布评审） |
| 成员 | `member`（业务角色如 `doctor`、`nurse`、`staff`） | 工作台、内嵌、移动端、IM |
| 审计员 | `auditor` | 管理控制台（审计、取证、紧急访问审查） |
| 开发者 | `developer` | 工作台（试跑新插件） |

## 范围与需求文档

| 域 | 文档 | 需求前缀 |
|---|---|---|
| 租户、空间、成员、身份 | [PRD-tenancy](PRD-tenancy.md) | TEN |
| 会话与运行时池 | [PRD-session](PRD-session.md) | SES |
| 内核接入与升级 | [PRD-kernel](PRD-kernel.md) | KER |
| 数据平面、模型、出域、代码执行 | [PRD-data-plane](PRD-data-plane.md) | DP、MOD、EGR、SBX |
| 知识库与记忆 | [PRD-knowledge-memory](PRD-knowledge-memory.md) | KB、MEM |
| 审批与审计 | [PRD-approval-audit](PRD-approval-audit.md) | APR、AUD |
| Agent 工厂、产物、评测 | [PRD-agent-factory](PRD-agent-factory.md) | FAC、ART、EVL |
| DSH 插件、市场与创作 | [PRD-plugins](PRD-plugins.md) | PLG |
| 接入渠道 | [PRD-channel](PRD-channel.md) | CH |
| 部署与运维 | [PRD-ops](PRD-ops.md) | OPS |
| 非功能需求 | [NFR](NFR.md) | NFR-* |

## 不做（当前范围外）

插件市场与跨租户共享（空间内的连接器插件开发、试跑与发布见规格 038）、多租户 SaaS、计费（合在配额与成本计量中）。

- 修订注记（2026-11-17，ADR-0047 已接受，本注记生效；实现见阶段 9）："插件市场"移出"不做"：平台市场与租户市场见 REQ-PLG-002。跨租户共享只限经平台审核的插件包本身，租户的数据、数据源登记与安装配置从不跨租户。
