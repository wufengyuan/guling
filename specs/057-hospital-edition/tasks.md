---
status: approved (2026-11-30，用户确认全部建议；原型期)
spec: 057-hospital-edition
---

# 规格 057 · P0 工作包

依据 [spec.md](spec.md) 决定 1 与 [design.md](design.md)。原型期验证从简：每包跑单元 / web / 契约测试与相关 e2e，部署后在测试服务器上看；隔离测试在里程碑集中跑（不在共享服务器数据库上跑）。

| 包 | 内容 | 依赖 | 状态 | 负责 |
|---|---|---|---|---|
| P0-1 | **组织架构 + 空间层级（含团队空间）**：D1、D2——迁移 0069–0071、`organization.yaml`、REQ-TEN-001 修订、控制台「组织架构」页与空间类型 / 层级、工作台侧栏分组与「新建空间」、演示种子 | — | 已实现（2026-11-30），待部署 | 本工作 |
| P0-2 | **工作台外壳**：D7——顶栏、医院版导航（租户开关，迁移 0072）、Ctrl K 搜索、长者模式 | 顶栏身份读 P0-1 的 `orgUnit` / `title` | 已实现（2026-11-30），见 [shell.md](shell.md) | 另一工作 |
| P0-3 | **活动与群聊第一步**：D3——`space_activities` / `activity_members` / `activity_messages`（正文 L3 加密）/ 收藏，LEAD 与秘书长，只邀请本空间已激活成员；「分享 AI 产出到活动」；秘书长在本人会话里「让古灵汇总」后确认发回；活动记录与回放；成员栏按组织架构分组 | P0-1（空间类型、组织单元、职称） | 待开始 | — |
| P0-4 | 第二步（P2，另写规格并做安全审查）：群内 @古灵 直接作答 | P0-3 | 推后 | — |

## P0-1 任务与验证

1. 迁移 0069（组织单元、成员单元与职称）、0070（空间类型与层级、租户开关函数）、0071（团队空间配置检查约束、团队空间不写数据插件挂载）。
   验证：`packages/db/test/hospital-org-migrations.test.ts`（无数据库，单元）；`packages/db/test/hospital-org.isolation.test.ts`（隔离套件：RLS、防环、层级规则、开关只经函数、团队配置约束、挂载触发器）——**本机与共享服务器都不跑**，里程碑在临时库上跑。
2. 领域：`packages/core/src/organization.ts`（规则与 `OrganizationService`，挂在 `TenancyService.org`）、`tenancy.ts`（`createSpace` 带层级、`setSpacePlacement`）、`console.ts`（团队空间配置拒绝）、`authz.ts`（`org.read`、`org.manage`、`space.placement`）。
   验证：`packages/core/test/organization.test.ts`、`tenancy.test.ts`、`authz.test.ts`。
3. 接口：`docs/04-api/openapi/organization.yaml`（新）与 `internal.yaml`（`Member`、`Space`、`Me`、`createSpace`）→ `pnpm gen:contracts`；server `handlers/organization.ts`、`admin.ts`、`auth.ts`。
   验证：`apps/server/test/organization-routes.test.ts`（主体来自会话、多余字段被丢弃、响应字段不丢）；`pnpm lint:api`。
4. 界面：控制台 `OrgPage.tsx`、`SpacePlacement.tsx`、`SpacesPage.tsx`；工作台 `shell/SpaceTree.tsx`（接入 `Sidebar.tsx`）。
   验证：`apps/workbench/test/hospital-org.test.tsx`。
5. 演示种子：`tools/stack/src/demo-seed-hospital.ts`（由 `demo-showcase.ts` 调用）。
6. 安全审查（2026-11-30，security-reviewer）：H1（团队空间负责人可按角色开放连接器工具）、M1（任何成员借团队空间获得负责人全部权力，可串通绕过插件双人审核）、L3（开关与上限的并发）、L4（触发器注释）、L5（审计员自建、模型目录）已修复并补测试；其余低危记入下方待办。
7. 部署（需用户同意）：执行迁移 0069–0071（与 0072 一起）、重建 server 与 workbench、运行 demo-showcase。`pnpm db:docs` 需本机 Docker，原型期不在本机运行，里程碑统一生成。

## 待办（低风险，记录不在当步修）

- L1：团队空间的会话仍把数据插件的挂载地址交给内核（`sessions.ts` 按 `acquired.dataMounts` 生成，该文件由其他工作在改）；调用已被拦住（无挂载行），但工具名会出现在会话里。改为按实际写入的挂载生成。
- L2：空间名租户内唯一，成员自建时 409 可探测其他空间名；名称是自由文本（界面已提示勿填患者信息）。
- L6：租户管理员向团队空间做空间范围的数据插件安装时服务层不拒绝（挂载已兜底，会留下无效安装）。
- L7：组织单元并发互相移动可能绕过服务层的防环判断（数据库触发器在读已提交下也可能都放行；递归有上限，无安全影响）。
- 团队空间负责人可写空间指令，被拉进团队空间的成员是否需要本人同意。
- 组织架构 CSV 批量导入、未激活成员邀请（需 IM 写出）；科室空间成员按组织单元自动同步（开关）。
