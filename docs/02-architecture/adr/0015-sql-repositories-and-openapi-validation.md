---
status: accepted
date: 2026-11-13
related: [ADR-0007, ADR-0008]
supersedes-part-of: 实施方案 §5.2 中"Drizzle ORM 负责查询"（ADR-0007 未涉及 ORM 选择）
---

# ADR-0015 手写 SQL 仓储 + 以 OpenAPI 文档直接驱动接口校验

## 背景
实施方案 §5.2 曾计划用 Drizzle ORM 写查询（ADR-0007 只决定了 PostgreSQL 与手写迁移，未涉及 ORM）。实际设计中：RLS 策略、`set_config` 租户上下文、security definer 函数都必须手写 SQL；迁移已是手写 SQL（唯一事实来源）。接口文档同理：若再维护一份 zod 定义，就有两份接口事实。

## 考虑过的方案
1. **Drizzle ORM + zod 接口定义**：类型友好，但表结构与接口各有两份定义，需要同步机制。
2. **`pg` + 手写仓储 SQL；Fastify 按 operationId 从 OpenAPI 文档加载 JSON Schema 做请求 / 响应校验；openapi-typescript 只生成类型**。

## 决策
选方案 2。迁移 SQL 与 OpenAPI YAML 各是唯一事实来源；运行时校验直接使用文档中的 Schema，文档与实现不可能漂移。仓储只使用参数化 SQL（禁止字符串拼接）。OpenAPI 3.1 的 Schema 方言是 JSON Schema 2020-12，Fastify 默认 Ajv 为 draft-07：文档限定在两者的共同子集（不用 `prefixItems`、`$dynamicRef`、`dependentSchemas` 等 2020 专有关键字），由 Spectral 自定义规则检查。

## 后果
- 正面：少一个依赖；无双份定义；RLS 与 SQL 完全可见、可审查。
- 负面：查询类型需手写接口（仓储层集中，数量可控）。

## 验证方式
`apps/server/test/openapi-routes.test.ts` 断言文档中每个 operationId 都有处理器、每个处理器都在文档中。

## 补充（2026-11-22，工具环境决定：Spectral 改为本地 CLI）

- **决定**：`pnpm lint:api` 改用以精确版本固定的根 devDependency `@stoplight/spectral-cli@6.15.0`（`node_modules/.bin/spectral`），不再运行容器 `stoplight/spectral:6.15.0`。版本、规则集（`.spectral.yaml`）、参数（`lint --ruleset .spectral.yaml --fail-severity warn <全部 OpenAPI 文档>`）与退出码处理不变。用户选择（2026-11-22）。
- **原因**：本机上该镜像已不在，Docker Hub 不可达，`lint:api`（`pnpm check` 的一步）无法运行；本地 CLI 经已配置的 npm 镜像安装，随锁文件的完整性值固定。
- **被否决的更简单方案**：等待 Docker Hub 可达后按摘要重新拉取镜像（期间 `pnpm check` 一直不完整）；在可联网的机器上拉取、核对摘要后 `docker save` / `docker load` 导入镜像（需要额外的人工搬运，且下次清理镜像后会再次缺失）。
- **供应链**：新增传递依赖约 196 个，全部满足 `minimumReleaseAge`；其中只有 `@scarf/scarf`（安装遥测）带安装脚本，在 `pnpm-workspace.yaml` 的 `allowBuilds` 中显式拒绝。
