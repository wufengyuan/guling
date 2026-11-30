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
| P0-3 | **活动与群聊第一步**：D3——`space_activities` / `activity_members` / `activity_messages`（正文 L3 加密）/ 收藏，LEAD 与秘书长，只邀请本空间已激活成员；「分享 AI 产出到活动」；秘书长在本人会话里「让古灵汇总」后确认发回；活动记录与回放；成员栏按组织架构分组 | P0-1（空间类型、组织单元、职称） | 已实现（2026-11-30），待部署 | 本工作 |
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

## P0-3 任务与验证

1. 迁移 0073：`space_activities`、`activity_members`、`activity_messages`（正文只有密文列 `body_enc`，租户列密钥、行键为消息 id，L3；只增）、`activity_summary_sessions`（汇总会话与提示词中的随机标记；数据面只读两列）、`activity_favorites`；触发器兜底「活动成员须是空间成员」「作者须是未结束活动的成员」，部分唯一索引「一份汇总只发回一次」。加密列登记 `ACTIVITY_MESSAGE_BODY`（与 `SESSION_IMAGE_DATA` 同样从第一次写入起加密，不在回填清单）。
   验证：`packages/db/test/space-activities-migration.test.ts`（无数据库）；`packages/db/test/space-activities.isolation.test.ts`（RLS、密文与行键绑定、只增、兜底触发器、数据面列级授权）——**本机与共享服务器都不跑**，里程碑在临时库跑。
2. 领域：`packages/core/src/activities/service.ts`（`ActivityService`：只有仍是空间正式成员的活动成员可见，其他 404；只邀请状态正常的正式空间成员；LEAD / 秘书长邀请与结束；分享取自本人同空间、同用途会话的事件；汇总在秘书长本人新会话中按空间缺省模型发起，先登记与审计再发送；每条消息经敏感标识检测并审计；每人每活动每分钟 20 条、每活动 5000 条）。汇总会话的工具调用一律拒绝：`ToolBusService` 与 `KernelPermissionService` 新增可选 `toolFreeSession`；`SessionService.create` 新增 `spaceDefaults`；`sessionTurnSource` 多给出会话用途。
   验证：`packages/core/test/activities.test.ts`、`activity-tool-free.test.ts`。
3. 接口：`docs/04-api/openapi/space-activities.yaml`（新，18 个操作）→ `pnpm gen:contracts`；server `handlers/activities.ts`。
   验证：`apps/server/test/activity-routes.test.ts`（主体来自会话、分享的客户端正文被丢弃、响应不含来源会话 id）、`auth-order.test.ts`；`pnpm lint:api`。
4. 界面：工作台 `space/SpaceWorkspace.tsx`（三栏：成员按组织单元分组 | 活动胶囊、群聊、秘书长汇总栏、插件坞占位与「进入本空间资料库」| 进行中 / 既往活动与收藏内容）；路由 `#/space/<id>`；侧栏展开的空间下「活动与群聊」入口（`SpaceTree` / `Sidebar` 可选属性）。
   验证：`apps/workbench/test/space-activities.test.tsx`。
5. 演示种子：`tools/stack/src/demo-seed-activities.ts`（由 `demo-seed-hospital.ts` 调用）：心内科「心衰 MDT · 合成病例讨论」，doctor 为 LEAD、admin 为秘书长，3 条合成发言。
6. 安全审查（2026-11-30，security-reviewer）：H1（其他成员的文字作为提示词进入秘书长有工具的个人实例）——汇总会话登记为「无工具」，工具总线与内核权限一律拒绝（查询失败也拒绝），消息逐条经注入规则替换；会话中只要出现工具调用事件，该汇总即不能发回（`tools-used`）。复查：数据工具与需审批的工具已拦住，但 DSH 缺省不询问的本地读与工作区内写仍可能发生（只影响秘书长本人工作区，且此时汇总不能发回）——**残余高危，待用户决定**（见下方待办）；M1（汇总走成员自己的缺省模型 / 个人提供方）——`spaceDefaults`；M2（正文可伪造发言人或结束标记）——每条一行 JSON、标记带每次随机数；M3（发回的可能不是汇总提示词那一轮）——核对首条消息带有本次请求的随机标记，发送失败即解除关联；M4（全量轮询与解密、无发言上限）——增量轮询、汇总只读最近 300 条、发言限速与上限；M5（分享不看会话用途）——只收同用途会话。低危记入下方待办。
7. 部署（需用户同意）：执行迁移 0073、重建 server、data-plane 与 workbench、运行 demo-showcase。`pnpm db:docs` 需本机 Docker，里程碑统一生成。

## 待办（低风险，记录不在当步修）

- L1：团队空间的会话仍把数据插件的挂载地址交给内核（`sessions.ts` 按 `acquired.dataMounts` 生成，该文件由其他工作在改）；调用已被拦住（无挂载行），但工具名会出现在会话里。改为按实际写入的挂载生成。
- L2：空间名租户内唯一，成员自建时 409 可探测其他空间名；名称是自由文本（界面已提示勿填患者信息）。
- L6：租户管理员向团队空间做空间范围的数据插件安装时服务层不拒绝（挂载已兜底，会留下无效安装）。
- L7：组织单元并发互相移动可能绕过服务层的防环判断（数据库触发器在读已提交下也可能都放行；递归有上限，无安全影响）。
- 团队空间负责人可写空间指令，被拉进团队空间的成员是否需要本人同意。
- 组织架构 CSV 批量导入、未激活成员邀请（需 IM 写出）；科室空间成员按组织单元自动同步（开关）。
- P0-3 L1：汇总提示词带成员真实姓名（工作人员姓名会随出域模型请求离开本域，出域规则不识别姓名）；可改为角色 + 化名并在 server 侧映射回。
- P0-3 L2：`activity_messages.seq` 是全库共用的序列并经接口返回，可粗略推知其他租户的消息量；改为按活动的序号或不外露。
- P0-3 L3：分享与汇总是会话内容的副本（租户密钥），来源会话到期、清除或密钥擦除不影响副本；保留期与擦除（规格 032）须覆盖 `activity_messages`。
- P0-3 L4：读取 L3 消息正文（消息、收藏、汇总预览）不写审计。
- P0-3 L5 / L6：任何正式成员都可指定他人为 LEAD / 秘书长并拉人进活动（无需本人同意）；首次进入时间写入失败被忽略。
- **P0-3 残余高危（待用户决定）**：汇总会话里 DSH 缺省不询问的本地读（秘书长本人沙箱内任意文件）与工作区内写仍可被注入的发言驱动；读到的内容因 `tools-used` 不能作为古灵汇总发回，但写入的文件会留在秘书长工作区。彻底解决需二选一：（a）经模型网关的无工具补全（新的模型调用路径，需用户批准）；（b）内核适配层为汇总会话关闭本地工具（kernel-dsh 改动，需内核边界审查）。
- P0-3：回复中的患者句柄在活动里只显示句柄，不能按各自权限揭示（揭示接口以会话为单位）；活动内揭示与「返回医院空间」入口留到第二步。
