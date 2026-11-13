---
status: approved (autonomous, 2026-11-13)
spec: 007-console
adrs: [ADR-0006, ADR-0015, ADR-0016]
---

# 管理控制台 v0 设计

## 方案

```
apps/workbench（同一 Web 应用）
  src/console/   控制台各页（React.lazy 拆包：普通成员不下载）：成员、空间、模型目录、实例、审计
  入口：顶栏"管理"（具备任一管理权限时显示），路由 #/console/<页>；工作台保持 #/
server（新增或修改）
  GET/PUT  /api/admin/spaces/{spaceId}/config        空间配置（带版本号，乐观并发）
  GET      /api/admin/spaces/{spaceId}/members       响应增加 login、displayName
  GET      /api/admin/models、PUT/DELETE /api/admin/models/{name}   模型目录
  GET      /api/admin/kernels                         可用内核版本（支持矩阵 ∩ 已配置运行时）
  GET      /api/admin/audit、POST /api/admin/audit/verify   审计查询与链校验（auditor、平台管理员）
```

### 为什么并入同一 Web 应用（偏离 arc42 的 `apps/console`）

同一技术栈、同一登录 Cookie、同一源、同一 edge 镜像；拆成两个应用需要第二套构建、路由与部署，而受众只是同一批用户中的管理角色（宪章 5）。控制台代码放在 `src/console/`，只经 `api/client.ts` 访问接口，用 `React.lazy` 单独成包，日后可原样迁出。路由用 `location.hash`，不引入路由库（宪章 5）。依赖规则 `workbench-only-contracts` 自动覆盖 `src/console/`。

### 数据（迁移 0007_model_catalog）

`model_catalog`（RLS、列注释均为 L1）：

| 列 | 说明 |
|---|---|
| tenant_id, name | 主键 (tenant_id, name)；name 匹配 `^[a-z0-9][a-z0-9._-]{1,63}$` |
| backend | `sim` / `ollama` / `deepseek` / `openai-compatible` |
| backend_model | 1–128 字 |
| egress | 布尔；检查约束：`sim`、`ollama` 必须为 false，`deepseek` 必须为 true |
| key_ref | 可空；检查约束（与 OpenAPI pattern 同一规则）：`^openbao:(?!(?:[^/]*/)*(?:sk-|sk_|ak-|AKIA|ghp_|gho_|xox[abp]-|eyJ))(?:[A-Za-z0-9_-]{1,64}/){0,7}[A-Za-z0-9_-]{1,64}$`——每段 ≤ 64 字、任一段不得以常见密钥前缀开头（大小写不敏感：数据库用 `~*`，OpenAPI pattern 列出大小写变体）；只存指向 KMS 的路径，不接受密钥本身 |
| updated_by, updated_at | 处理人、时间 |

应用角色 select / insert / update / delete。`openai-compatible` 后端所需的地址字段推迟到 3.4（模型网关）。

空间配置沿用 `spaces.config`（jsonb）与 `spaces.config_revision`（迁移 0001 已有；应用角色已有 `spaces` 整表 update 授权，无需补授权）。不新增历史表：每次修改的前后版本号与变更键进入审计链（ADR-0016）。

**保留键 `kernelVersion`**：空间内核版本已存在 `spaces.config.kernelVersion`（`repos.ts` 以 `jsonb_set` 写），只能由 `setSpaceKernel` 修改。GET 配置不在 `config` 中返回它（另以只读字段 `kernelVersion` 返回）；PUT 的 `config` Schema 不含该键（`additionalProperties: false`，带上即 400）；写入 SQL 保留原值：`config = $1::jsonb || jsonb_strip_nulls(jsonb_build_object('kernelVersion', config->'kernelVersion'))`。`setSpaceKernel` 同样使配置版本号加一，此时正在编辑配置的人提交会得到 409，属预期行为。

### 校验（ADR-0015）

`SpaceConfig` 的结构、正则与数量上限写在 `internal.yaml`，由 Fastify/Ajv 按文档校验：`presets`（≤ 20，`^[a-z0-9][a-z0-9_-]{0,47}$`）、`modelRoute`（`orchestrator` / `executor` 可选，模型虚拟名格式）、`toolAllowlist`（≤ 64 个角色，`maxProperties: 64`；键为空间角色格式 `^[a-z][a-z0-9_-]{1,31}$`，值为工具名数组，每角色 ≤ 100，工具名 `^[A-Za-z0-9_.:-]{1,96}$`）、`defaultScope`（own / space）、`defaultPurpose`（clinical / qc_audit / research）。core 只用普通 TypeScript 做语义检查（模型虚拟名必须存在于目录），不引入 zod。

### 领域（packages/core）

- `space-config.ts`：
  - `SpaceConfigService.get(p, spaceId)`：`space.config.read`（租户管理员、该空间负责人、auditor 只读）→ `{ revision, kernelVersion, config }`（缺省值补齐：`{ presets: [], modelRoute: {}, toolAllowlist: {}, defaultScope: 'own', defaultPurpose: 'clinical' }`）。
  - `put(p, spaceId, { revision, config })`：`space.update`（租户管理员或该空间负责人）；在 `inTenant` 内依次：① `select config, config_revision from spaces where id = $1 for update`（查不到——含他租户空间被 RLS 隐藏——返回 404；版本号不等返回 409）；② 对被 `modelRoute` 引用的模型行 `select … for share`（不存在 → 400）；③ 写入（保留 `kernelVersion`），版本号加一；④ 以新旧配置的顶层键比较得出 `changedKeys`，审计 `space.config`（`before: { revision }`, `after: { revision, changedKeys }`，不含完整配置）。删除模型只锁模型行、不锁空间行，两者不会互相等待成死锁。
- `models.ts`：`ModelCatalogService.list(p)`（`model.list`：租户管理员或任一空间负责人）、`put(p, entry)` / `remove(p, name)`（`model.manage`：租户管理员）。删除在 `inTenant` 内先对模型行 `select … for update`，再检查是否被任一空间的 `config->'modelRoute'` 引用（409）。加锁顺序（配置写入取共享锁、删除取排他锁）保证两者并发时不会留下悬空引用。审计 `model.upserted` / `model.removed`（名称、后端、是否出域、key_ref——仅路径，L1，有助于追查）。
- `audit-query.ts`：`AuditQueryService.search(p, filter)`（`audit.read`）与 `verify(p)`（复用 db 的 `PgAuditReader.rows` 与 core 的 `verifyAuditChain`，与 `pnpm audit:verify` 同一套）。筛选语义：
  - `type`：前缀匹配，用 `starts_with(type, $1)`（不用 LIKE：类型名含 `_`）；
  - `actor`：成员 UUID 或 `system`（其他值 400）；
  - `sessionId`：`target = $1 or (payload::jsonb -> 'after' ->> 'sessionId') = $1`；
  - `from` / `to`：ISO 8601 时间，`from` 含端点、`to` 不含；
  - `before`：序号严格小于（分页游标）；`limit` 1–100，默认 50；按序号倒序；
  - 载荷以原文（JSON 文本）返回。
- 会话筛选的完整性：本步起 `approval.decided`、`approval.expired`、`approval.cancelled` 的审计载荷补 `after.sessionId`（只影响新记录，不影响链校验；此前的记录按会话查不到，开发库数据可接受），同步规格 004 设计。
- authz 新增动作：`model.list`、`model.manage`、`space.config.read`；权限矩阵测试登记。

### 数据库实现（packages/db）

`PgModelCatalogStore`、`PgSpaceConfigStore`、`PgAuditQueryStore`（参数化 SQL；过滤值长度上限 64）。

### 接口（internal.yaml）

| operationId | 方法与路径 | 说明 |
|---|---|---|
| getSpaceConfig | GET /api/admin/spaces/{spaceId}/config | `{ revision, kernelVersion, config }` |
| putSpaceConfig | PUT /api/admin/spaces/{spaceId}/config | body `{ revision, config }`；200 新版本；400 / 403 / 404 / 409 / 503 |
| listSpaceMembers（修改） | GET /api/admin/spaces/{spaceId}/members | `SpaceMember` 增加 `login`、`displayName` |
| listModels | GET /api/admin/models | `ModelEntry[]` |
| putModel | PUT /api/admin/models/{name} | 新增或修改；400 / 403 / 503 |
| deleteModel | DELETE /api/admin/models/{name} | 204；404 / 409（被引用）/ 503 |
| listKernels | GET /api/admin/kernels | `{ production, versions }`（`instance.list` 权限，取自 `kernels.versions()` 与 `productionVersion()`） |
| searchAudit | GET /api/admin/audit | 见筛选语义；`AuditEntry[]`（seq、at、type、actor、target、payload） |
| verifyAudit | POST /api/admin/audit/verify | `{ ok, count?, head?, seq?, reason? }`；页面点按钮才校验（大租户较慢，4.5 起增量） |

Schema 新增：`SpaceConfig`、`SpaceConfigVersion`、`ModelEntry`、`AuditEntry`、`AuditVerification`、`KernelVersions`；`SpaceMember` 增加字段。`pnpm gen:contracts`。

### 前端（apps/workbench/src/console）

- `ConsoleApp.tsx`（`React.lazy`）：菜单按 `Me.member.tenantRoles`、`Me.member.platformAdmin`、`Me.spaces[].roles` 显示——成员 / 全部空间 / 模型目录 / 实例 → 租户管理员（或平台管理员）；"我负责的空间" → 空间负责人（来自 `Me.spaces` 中带 `space_owner` 的启用空间）；审计 → auditor / 平台管理员。界面只是方便，服务端是唯一裁决（403 显示中文提示）。
- 审计员只读配置只经接口使用，界面不提供入口（审计员菜单只有"审计"）。审计员查询与校验审计链本身是否记审计，推迟到 4.5（与取证包一并定义）。
- 页面：`MembersPage`、`SpacesPage`（空间成员抽屉、配置抽屉 `SpaceConfigForm`、内核版本选择）、`ModelsPage`、`InstancesPage`、`AuditPage`。表格用 antd `Table`。
- 空间成员：v0 只有租户管理员能把新成员加入空间（需要成员列表）；空间负责人可查看本空间成员（含姓名）并修改其空间角色。
- 初始密码：浏览器用 `crypto.getRandomValues` 生成，只在创建成功的弹窗中显示一次，关闭后不保留在任何状态或查询缓存中。

## 接口改动
见上表（8 个新操作、1 个修改、6 个新 Schema）。

## 数据改动
迁移 0007_model_catalog：`model_catalog` 表（RLS、列注释、两条检查约束）。

## 安全与隐私影响

| 项 | 措施 | 验证 |
|---|---|---|
| 越权 | 服务端授权（新动作 `model.list`、`model.manage`、`space.config.read`；`space.update`；`audit.read`），前端只做显示 | 权限矩阵单测 + 隔离测试 |
| 跨租户 | RLS；他租户空间 / 模型 404 | 隔离测试 |
| 密钥 | key_ref 只存 KMS 路径，逐段拒绝常见密钥前缀与超长段（OpenAPI 与数据库各一处） | 单测 + 隔离测试（拒绝用例） |
| 并发 | 配置版本号乐观并发；模型删除与配置引用按锁顺序串行 | 单测 + 隔离测试（并发） |
| 内核版本 | 保留键，配置写入保留原值 | 隔离测试 |
| 审计 | 写操作同事务审计（ADR-0016） | 隔离测试（审计失败 503 且未生效） |
| 审计查询注入 | 参数化；`starts_with`；过滤值长度上限 | 单测 |

## 被否决的更简单方案
- 不做配置版本号、直接覆盖：违反 REQ-TEN-004，且并发修改会静默丢失。
- 配置历史表：审计链已保存每次修改的版本号与变更键。
- 模型目录放在 compose 配置文件或环境变量：改动需重启、无法按租户管理、无审计、无法被空间配置引用校验。
- zod 校验：与 ADR-0015 冲突（第二份接口事实）。

## 需要同步的文档
- arc42 `05-building-blocks.md` 第 59 行前端行（控制台并入 Web 应用）、`07-deployment.md`。
- `docs/04-api/README.md`：使用方 `apps/console` 改为 Web 应用控制台。
- `docs/05-database/design.md` 表清单 0007；数据字典。
- PRD 注记：`REQ-CH-002`（preset 编辑器 6.2、策略编辑器 4.2、路由生效 3.4）；`REQ-TEN-004`（默认范围 3.1 / 4.2，REQ-TEN-006；默认用途 4.2，REQ-TEN-005）；`REQ-MOD-002`（路由与出域 3.4）；`REQ-AUD-002`（本步全量校验，4.5 起增量）。
- `specs/004-approvals/design.md`：审计载荷补 `sessionId`。
- 路线图 2.10 状态；进展日志（偏离：控制台并入同一 Web 应用）。

## 验收标准 → 测试

测试名以 REQ 编号开头（如 `REQ-TEN-004 AC4 …`）。

| AC | 测试 |
|---|---|
| AC1 | `apps/workbench/test/console/ConsoleApp.test.tsx`：各角色菜单可见性、403 提示、503 提示 |
| AC2 | `apps/workbench/test/console/MembersPage.test.tsx`：列表、创建（初始密码只显示一次）、启停、角色；服务端规则已有隔离测试 |
| AC3 | `apps/workbench/test/console/SpacesPage.test.tsx`：列表、创建、启停、成员（含姓名）与角色；`apps/server/test/console.isolation.test.ts`：`listSpaceMembers` 返回姓名 |
| AC4 | `packages/core/test/space-config.test.ts`（版本冲突 409、模型引用 400、审计载荷只含版本号与 `changedKeys` 且内容正确）；`console.isolation.test.ts`（他租户空间 PUT 404、并发 409、保存配置后内核版本与路由不变、空间负责人改他人空间 403、auditor 只读、审计失败 503 且未生效）；`SpaceConfigForm.test.tsx`（409 提示刷新） |
| AC5 | `packages/core/test/models.test.ts`（授权、引用中删除 409）；`console.isolation.test.ts`（key_ref 拒绝用例、`sim` 出域被拒、删除与配置并发不留悬空引用）；`ModelsPage.test.tsx` |
| AC6 | `console.isolation.test.ts`（`listKernels`）；`InstancesPage.test.tsx`（重启、内核版本下拉只含可用版本） |
| AC7 | `packages/core/test/audit-query.test.ts`（筛选语义与授权）；`console.isolation.test.ts`（仅 auditor / 平台管理员、按会话命中会话事件与已处理 / 已超时的待办、链校验结果）；`AuditPage.test.tsx`（筛选、分页、点按钮校验） |
| 权限矩阵 | `packages/core/test/authz.test.ts` 新动作 |
| RLS | `packages/db/test/rls.isolation.test.ts`：`model_catalog` 跨租户 |
| 冒烟 | `tools/stack/src/smoke.ts`：演示管理员读取空间配置与可用内核版本 |
