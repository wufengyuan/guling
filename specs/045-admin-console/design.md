---
status: approved (autonomous, 2026-11-19)
spec: 045-admin-console
adrs: [ADR-0044, ADR-0045, ADR-0046, ADR-0047]
---

# 管理控制台 设计

## 方案

### 1. 总览

```
浏览器（apps/workbench，#/console/*）
  ├─ 租户区页面 ──► internal.yaml 既有接口（成员、空间、市场、安装、实例、审计）
  │                ├─► authoring.yaml（审核试用）
  │                ├─► data-gateway.yaml（数据插件、数据源、角色）
  │                └─► admin-console.yaml（新：安装列表、数据插件的空间视图）
  └─ 平台区页面 ──► internal.yaml /api/platform/market/*、/api/admin/tenants
                   └─► data-gateway.yaml /api/platform/data-*
server（apps/server）
  ├─ 新路由：listTenantInstalls、getDataPluginSpaces、listSpaceDataPlugins（只读）
  ├─ 既有只读接口的改动：searchAudit?category、GET /api/platform/market/package-decisions、MarketVersionMeta.origin、
  │   兜底审核人标识对他人为 null
  ├─ 既有写接口的改动：submitTenantMarketVersion / assignTenantMarketReviewer 的审核人接受 'platform-fallback'，
  │   租户调用者不能直接传平台管理员 id
  └─ core：MarketService.listTenantInstalls / listPackageDecisions / assignReviewer(…, string | null)、
      DataPluginService.spacesOf / forSpace、audit 类别表
db：迁移 0029（暂定）：platform_market_decisions_list(p_actor)；market_assign_reviewer 收紧
```

本规格不改运行时宿主、数据平面、内核端口、方言、包源、运行器与 compose 服务；不新增审计类型、不新增会话事件；除兜底审核人参数外不改写路径。

### 2. 核心领域（`packages/core`）

#### 2.1 安装列表（`market/installs-admin.ts`，由 `MarketService.listTenantInstalls(p, filter)` 调用）

- **授权先于查找**（安全 L3）：先由调用者的角色得到可见范围 `Visibility`——租户管理员 → `{ all: true }`；否则调用者负责的空间集合非空 → `{ scopes: ['space', 'tenant'], spaces: owned }`；否则 `DomainError('forbidden', 'market-forbidden')`。再校验筛选：空间负责人带 `scope = 'member'`，或 `spaceId ∉ owned`（不查该 id 是否存在）即 403。只有通过后才访问仓储。
- **可见范围作为查询谓词**：空间负责人的 `where` 中固定 `scope in ('space', 'tenant') and (scope = 'tenant' or space_id = any($owned))`，从不包含 `scope = 'member'`；这一谓词与游标无关，游标只提供排序键的下界（安全 L4）。
- **游标**（安全 L4）：`base64url(JSON { v: 1, list, f: 筛选参数的规范杂凑, k: [范围, 空间, 根包名, id] })`；解析严格：长度、字符集、JSON 结构与键集合、版本、`list` 与 `f` 必须等于本次请求，键的每一项按类型校验；任何一项不合即 400 `invalid`。游标不带权限信息，因此不需要签名：篡改只能改变起点，不能扩大可见范围。
- **两个列表**：`list = installs`（缺省）取 `plugin_installs where kind = 'install'`；`list = disables` 取 `kind = 'disable' and scope = 'space'`；各自每页 ≤ 100、读取 101 行判定是否有下一页。
- **查询**（仓储 `PgMarketInstallsRepository.listForAdmin`，`inTenant` 下、RLS 生效）：连接 `market_entries` / `market_versions`（租户来源）或既有平台投影函数（平台来源，标题只在条目已开放时取得，否则 `title = null`、`state = 'not-opened'`）、`spaces`、`members`（只取姓名）。
- **状态**：复用有效插件集的判定函数（规格 041 AC15），按 `revoked → blocked → not-opened → withdrawn → suspended → active` 取第一个成立者；撤回清单与阻断读取出错即整次失败（`plugin-set-unavailable`）。
- **`canManage`**：与 `me/plugins` 相同的纯函数（规格 042）；个人范围在控制台恒为 `false`。
- **`latestVersionId`**（安全 L2）：取自**成员目录同一可见集合**（本租户已发布的租户版本 ∪ 本租户已开放、未阻断的平台版本），比当前新、未暂停、不在撤回清单中的最新版本；条目未开放、当前版本被阻断或没有更新时为 null。不按空间内核过滤（更新前 `dryRun` 预览，预览与实际操作按空间内核判定）。

#### 2.2 使用中的实例数（`instancesInUse`）

仓储一次查询（每页的安装集合）：

```sql
select ins.id as install_id, count(ki.id) as n
from plugin_installs ins
join kernel_instances ki
  on ki.tenant_id = ins.tenant_id
 and ki.instance_class in ('personal', 'authoring')
 and ki.status in ('starting', 'ready')
 and (ins.scope = 'tenant'
      or (ins.scope = 'space' and ki.space_id = ins.space_id)
      or (ins.scope = 'member' and ki.member_id = ins.member_id))
 and ($owned::uuid[] is null or ki.space_id = any($owned))   -- 空间负责人只计其负责的空间（安全 L1）
join lateral (
  select p.plugins from profile_preparations p
  where p.tenant_id = ki.tenant_id and p.instance_id = ki.id
    and p.generation = ki.profile_generation and p.outcome = 'ok'
  order by p.attempt desc limit 1) cur on true
where ins.id = any($1)
  and exists (select 1 from jsonb_array_elements(cur.plugins) e where e->>'sha256' = encode(ins.archive_sha256, 'hex'))
group by ins.id
```

- 只读、RLS 下执行；"当前代"= 实例的 `profile_generation` 中最近一次成功的准备。没有当前代的实例不计。租户管理员 `$owned = null`。
- 快照：界面列名"使用中的实例（约）"并说明"读取时的快照"。撤回与停止从不使用此数（规格 041 按杂凑从准备记录跨租户定位，`instances_with_archive`）。
- 查询出错整次 503，不以 0 代替。T001 E2 以合成数据核对耗时（目标 P95 ≤ 200 ms），不达标时改为每页先取运行实例的当前代杂凑集合再在内存中计数（同一语义），不建计数表。

#### 2.3 版本来源（审核页"来源"）

- 租户版本：`market_versions.origin`（`upload` / `authoring`，迁移 0027）；平台版本：有晋升记录为 `promotion`，否则 `import`。
- 规格 043 合入后若 `MarketVersionMeta` 仍没有来源字段，T002 加只读 `origin`（需要同步的文档第 1 项）；平台版本的 `promotion` 只对平台管理员返回（与 `content.promotion` 一致）。

#### 2.4 平台包决定列表（`MarketService.listPackageDecisions(p)`）

- 新定义者函数 `platform_market_decisions_list(p_actor uuid)`（迁移 0029，暂定）：首句 `perform public.market_require_platform_admin(p_actor)`（失败 `42501`）；按 `decided_at desc, id` 返回至多 **1 001** 行（上限 1 000 + 1），server 见到第 1 001 行即 503 `result-too-large`，从不截断（安全 M2）。
- 返回列：`id, kind, name, version, integrity, detail, reason, compensating_control, severity, expires_at, decided_by, decided_at, second_approver, second_approved_at, revoked_at, status`。
- **状态在函数内计算**（安全 L8）：新的 `immutable` 内部函数 `market_decision_effective(kind, severity, expires_at, second_approver, revoked_at, lapsed_at, now)` 给出**决定级**状态，**只供本列表使用**；`status = case when revoked_at is not null then 'revoked' when <过期或 lapsed> then 'lapsed' when <待第二确认> then 'awaiting-confirmation' else 'effective' end`。入库判定 `platform_intake_decisions` 与 core 的 `acceptanceEffective`（按命中匹配决定）**不变**。交叉核对测试：对匹配某条命中的决定，列表的 `effective` 与 core `acceptanceEffective` 对该命中的结论一致（各状态各一例）。core 不重算列表状态。
- `detail` 本来只含规则、位置、次数（豁免）、漏洞编号与级别、脚本键（规格 041：命中文本从不入库），server 经 `PackageDecisionView` 只投影白名单字段。
- `guling_app` 对 `plugin_package_decisions` 没有任何直接表权限（db 隔离测试断言 `has_table_privilege` 全部为假）。
- 调用点只在 `packages/db/src/market.ts`；函数名已被 docs-gate 第 8 项的既有规则 `platform_(?:market|…)_[a-z_]*` 覆盖，T003 在其单元测试中加一个命中用例（文档"应修"5）。

#### 2.5 数据插件的空间视图（`DataPluginService`，规格 044 的服务上扩展）

- `spacesOf(p, installId)`：先判定租户管理员（否则 403 `data-plugin-forbidden`），再查找安装（须为数据插件且属本租户，否则 404）；覆盖空间 = 租户范围：本租户**全部**空间（含已停用，`spaceStatus` 标明）；空间范围：该空间。读取上限 500 + 1，超出 503（安全 M2）。每个空间读 `data_plugin_space_roles`（规格 044）与按根包名的空间禁用，`effectiveRoles` 用规格 044 的同一纯函数计算。
- `forSpace(p, spaceId)`：先判定（租户管理员，或调用者负责该 `spaceId`；否则 403，不查该 id 是否存在），再查找空间（租户管理员对不存在的空间 404）；列出覆盖该空间的数据插件安装（上限 200 + 1；每个安装的工具上限 200 + 1；超出 503）。工具只取"已确认 ∩ 签名一致"的（规格 044 的目录判定，同一函数），只投影名称、级别、用途；标题在平台条目未开放时为 null。
- **序列化**（安全 L5）：响应以生成的 Schema 序列化，所有对象 `additionalProperties: false`；server 隔离测试对两种角色**递归**比对键集合（含 `tools[]` 的元素），并比对错误体的键集合（只有 `code`、`message`、`details`、`traceId`）。
- 读取出错即 503 `data-plugins-unavailable`。

#### 2.6 审计类别（`audit/categories.ts`）

固定表（只读常量）：

| 类别 | 包含（前缀） | 包含（完整类型，相等匹配） | 排除 |
|---|---|---|---|
| `plugin`（插件） | `market.install-`、`market.row-`、`plugin.`（**含规格 038 连接器插件的事件**）、`authoring.` | — | — |
| `market`（市场） | `market.` | — | `market.install-`、`market.row-` |
| `data-plugin`（数据插件） | `data-source.`、`data-binding.`、`data-tool.`、`data-plugin.`、`data-allowlist.`、`data-runner.` | `data.called`、`data.calling`、`data.credential-leak` | `data.` 下的其他类型（如列级加密的 `data.reencrypted`）不属于任何类别 |
| `instance`（实例） | `instance.`、`workspace.` | `tenant.personal-settings-changed` | — |

- SQL 以 `starts_with(type, $n)` 与 `type = any($exact)` 组合（不用 `LIKE`，避免 `_` 通配），全部参数化；未知类别在 Fastify 校验层即 400（OpenAPI 枚举），core 再次核对。
- 与 `type` 前缀、`actor`、`sessionId`、时间、`before` 取交集；分页与上限不变（≤ 100）。
- **覆盖扫描**（core 单元，`audit-categories.test.ts`；文档 E、安全 L10）：扫描 `packages/core/src`、`apps/*/src`、`packages/db/src` 与 `packages/db/migrations` 中的审计类型字面量（TypeScript 的 `type: '…'` 与迁移 SQL 中写入 `audit_events.type` 的字面量）；凡属于 `market`、`plugin`、`authoring`、`data-*`、`instance`、`workspace` 类型族的都必须得到非空类别；`market.` 下每个类型恰属插件或市场之一；`data.` 下只允许上表三个完整类型与显式列出的"非类别"类型（`data.reencrypted`），出现新的 `data.` 类型即失败（须决定其类别）。审计类型若以模板字符串或拼接构造（扫描器识别 `type: \`…${`、`type: '…' +` 等形式），测试失败，除非列入扫描器的显式白名单并给出全部取值。
- **控制台写操作 → 审计 → 类别**（AC14 汇总测试的期望表，`apps/server/test/admin-console-audit.isolation.test.ts`）：

| 控制台操作 | 接口（既有） | 审计类型 | 类别 |
|---|---|---|---|
| 空间开关 | `putSpaceConfig` | `space.config` | —（按类型 `space.` 筛选） |
| 开放 / 全部开放 / 关闭平台条目 | `openPlatformEntry`、`closePlatformOpening` | `market.platform-opened` / `market.platform-open-all` / `market.platform-closed` | 市场 |
| 新建条目、上传（含兜底指派） | `createTenantMarketEntry`、`submitTenantMarketVersion` | `market.entry-created`、`market.version-submitted`（兜底时载荷 `fallback: true`） | 市场 |
| 改派、批准 / 退回、重新检查、撤回、晋升 | 规格 041 各接口 | `market.reviewer-changed`、`market.version-decided`、`market.version-rechecked`、`market.version-withdrawn`、`market.promotion-consented` | 市场 |
| 包决定、确认、撤销；撤回请求处理 | 规格 041 各接口 | `market.package-decision`、`market.package-decision-confirmed`、`market.package-decision-revoked`、规格 041 的撤回请求类型 | 市场 |
| 审核试用 | `createAuthoringReviewTrial` | `authoring.trial-added` | 插件 |
| 更新、卸载、空间禁用与撤销 | `updateMarketInstall`、`deleteMarketInstall`、`createMarketDisable`、`deleteMarketDisable` | `market.install-updated` / `-removed` / `-disabled` / `-enabled` | 插件 |
| 连接器插件的审核与停用（既有页面） | 规格 038 各接口 | `plugin.*` | 插件 |
| 数据源登记、刷新、删除；绑定；确认；角色；重新启动 | 规格 044 各接口 | `data-source.*`、`data-binding.changed`、`data-tool.confirmed`、`data-plugin.space-roles`、`data-plugin.restarted` | 数据插件 |
| 允许清单新增 / 删除 | `createDataAllowlistEntry`、`deleteDataAllowlistEntry` | `data-allowlist.changed`（目标租户的链） | 数据插件 |
| 停止、重启、重置工作区、个人实例设置 | 规格 039 / 040 各接口 | `instance.stopped`、`instance.restarted`、`workspace.reset`、`tenant.personal-settings-changed` | 实例 |
| 成员、角色、SSO、空间、开通租户 | 规格 007 / 016 各接口 | 既有类型 | —（按类型筛选） |

实施时以代码中的实际类型名核对此表（T001 E4），不一致即修表，不改审计类型。

#### 2.7 权限期望表（`packages/contracts/src/permission-matrix.ts`，手写常量，非生成）

- 行：能力（如"审核租户市场版本""以兜底审核人上传""安装到空间""安装到租户""维护允许清单""收窄数据插件角色""停止个人实例""检索审计""查看租户安装列表"）；列：`platform_admin`、`tenant_admin`、`space_owner`、`member`、`auditor`；值：`{ allow: 状态码 }` / `{ deny: 403 | 404 }` / `own`（只限本人或负责的空间，分别给出两种状态码）；每行附一个代表性的接口操作与合成请求的构造函数。
- 工作台"权限说明"页渲染此表（中文标签）；server 隔离测试按表逐格发请求，断言**确切的**状态码（安全 L9：如 `listTenantInstalls` 对租户管理员恰为 200、对成员恰为 403）。表与实现不一致时以服务端授权为准修表（表只是说明，不是授权来源）。

#### 2.8 兜底审核人（`MarketService.submitVersion` / `assignReviewer`）

- 接口层：审核人参数为 `ReviewerRef`（`成员 id | 'platform-fallback'`，与 `authoring.yaml` 同一模式）；`platform-fallback` 映射为 `null`。core 签名改为 `assignReviewer(p, versionId, reviewerId: string | null)`（上传在同一事务中调用同一函数）。
- 数据库（迁移 0029 中 `create or replace function market_assign_reviewer`，以 0027 的版本为起点）：
  - `p_reviewer is null`：0027 已有的兜底分支不变（本租户存在提交者以外的在职租户管理员 → `reviewer-invalid`；否则选出在职、非提交者、所属租户在职的平台管理员，没有 → `reviewer-invalid`）；
  - `p_reviewer` 非 null：**只接受本租户在职、非提交者的租户管理员**；是平台管理员但不是本租户租户管理员的成员 → `reviewer-invalid`（此前被接受为兜底，现收紧）。
  - 审计：server 在同一事务中读回 `market_versions.reviewer_id`，把**实际指派的审核人 id** 写入 `market.version-submitted` 与 `market.reviewer-changed`（兜底时另有 `fallback: true`，规格 041 既有字段）；审计只对审计员与平台管理员可检索。
- 平台侧的 `platform_market_assign_reviewer` 不变。
- 受影响的既有测试（把平台管理员 id 作为**租户**版本审核人直接传入的用例，改为 null / `platform-fallback`）：`packages/db/test/market.isolation.test.ts`（约第 232、237、249–261 行）、`apps/server/test/market.isolation.test.ts`（约第 217–260 行）、`e2e/market/market.isolation.test.ts`（约第 91–96 行）。断言属性而不是身份：`fallback_review` 为真；审核人是在职、非提交者的平台管理员（经属主连接读回）；流程需要以该审核人的会话继续时，经属主连接在测试准备中固定审核人。`e2e/market/harness.ts` 的 `publishPlatform` 是平台导入（`platform_market_assign_reviewer`），仍传成员 id，**不改**。
- 作者分支回归（T003）：对话创作版本的作者以 null 指派 → 成功（兜底）；作者传入平台管理员 id → `reviewer-invalid`。

#### 2.9 兜底审核人标识的隐藏（安全 M1）

- 兜底审核人的身份不在市场接口与控制台中显示；审计链保留其 id 以便追责（只有审计员与平台管理员可见）。
- 实现为**一个**租户版本元数据映射函数 `toTenantVersionMeta(row, caller)`（`market-service.ts` 中现有的 meta 组装，约第 219–237 行，改为经它），所有返回租户 `MarketVersionMeta` 的响应都经过它：`listTenantMarketVersions`、`getTenantMarketVersion`、`submitTenantMarketVersion` 的 201 与同一杂凑幂等重放的 200、改派后的读取，以及规格 043 的 `GET /api/authoring/submissions*`（若其返回审核人 id）。`fallbackReview = true` 且调用者不是该审核人时 `reviewerId = null`。兜底审核人本人经平台区 `listFallbackReviews` / `getFallbackReview` 看到自己的分配。静态检查：租户 meta 只在该函数中构造。
- 平台版本的 `reviewerId` 只对平台管理员可见（既有），不变。
- 这是既有接口的行为收紧，写入 `internal.yaml` 的说明（需要同步的文档第 1 项）；测试 `market-fallback-visibility.isolation.test.ts` 覆盖上列每一种响应与审计中的实际审核人。

### 3. server（`apps/server`）

- 路由（`admin-console.yaml` 生成的类型；`apps/server/src/handlers/admin-console.ts`）：三个只读处理器，只做传输与错误映射；组合根注册。
- `searchAudit` 处理器加 `category`；`PgAuditQuery.search` 加类别条件（2.6）。
- `GET /api/platform/market/package-decisions` 处理器在既有 `market-api.ts` 中（与同路径的 `POST` 相邻）。
- `submitTenantMarketVersion` / `assignTenantMarketReviewer` 接受 `platform-fallback`（2.8）；版本 DTO 的兜底隐藏（2.9）。
- 错误映射：`forbidden` → 403（`market-forbidden` / `data-plugin-forbidden`）；不存在 → 404；游标或参数不合 → 400 `invalid`；超出上限 → 503 `result-too-large`；仓储或派生读取异常 → 503（`plugin-set-unavailable` / `data-plugins-unavailable`），不返回部分结果；市场或数据插件服务未启用 → 503 `market-unavailable` / `data-plugins-unavailable`。错误体只有 `Error` 的键。
- 只读接口不写审计（与既有列表接口一致）。

### 4. 工作台控制台（`apps/workbench/src/console`）

- **外壳**：`ConsoleApp.tsx` 改为分组菜单（`Menu` 的 `type: 'group'`）与子路由解析（`console/route.ts`）。`consoleAccess` 增加 `platform`（`me.member.platformAdmin`）。"市场审核"**只对租户管理员**显示（安全 L12）；"兜底审核"只在平台区；普通成员不显示控制台。本规格不扩大任何服务端授权。既有"插件"页改名"连接器插件"（`e2e/browser/plugins.spec.ts` 等引用同步修改）；既有"内核实例"页改名"个人实例与名额"并扩展。
- **路由**（安全 L7）：`#/console/<page>[/<a>[/<b>]]`；页面名白名单；`source ∈ {tenant, platform, fallback}`；id 以 uuid 正则校验；不合格即"页面不存在"且不发请求；拼接请求路径一律 `encodeURIComponent`；路由只选择页面，任何写操作只由按钮点击与确认对话框触发（路由解析模块没有对写接口的引用，单元测试以静态导入检查锁定）。
- **共享的不可见字符处理**（安全 L6）：新模块 `apps/workbench/src/text/invisible.ts` 导出码位清单与两个函数：`escapeInvisible(s)`（以 `\u{…}` 显示，用于文件查看器与源码）与 `stripInvisible(s)`（删除，用于标题、说明等短文本）。清单覆盖：C0 / C1 控制字符（保留 `\t`、`\n`）、U+00AD、U+034F、U+061C、U+115F、U+1160、U+17B4、U+17B5、U+180B–U+180E、U+200B–U+200F、U+2028、U+2029、U+202A–U+202E、U+2060–U+206F、U+3164、U+FE00–U+FE0F、U+FEFF、U+FFA0、U+FFF9–U+FFFB、U+E0000–U+E007F、U+E0100–U+E01EF。`SafeMarkdown`（规格 042）、`FileViewer`、连接器插件审核页（替换其局部 `escapeInvisible`）与全部控制台第三方文本都调用它；单元测试逐码位断言，并静态检查三处导入同一模块。
- **新目录**：
  - `console/market/`：`ReviewQueue.tsx`、`ReviewPage.tsx`、`FileViewer.tsx`（`new TextDecoder('utf-8', { fatal: true })`、`escapeInvisible`、行号、虚拟滚动）、`UploadDialog.tsx`（审核人选项：其他在职租户管理员；没有时只有"平台审核（兜底）"）、`ReviewerSelect.tsx`（上传与改派共用）、`PromoteDialog.tsx`、`WithdrawDialog.tsx`、`PlatformOpenings.tsx`；
  - `console/installs/InstallsPage.tsx`（安装与空间禁用两个标签，各自游标分页；复用 `api/market.ts` 的 `preview()`）；
  - `console/data/`：`DataPluginsPage.tsx`、`DataPluginDetail.tsx`（确认表单的选项由纯函数 `tighteningOptions(declared)` 计算）、`DataSourcesPage.tsx`、`SpaceDataPlugins.tsx`；
  - `console/platform/`：`TenantsPage.tsx`、`PlatformReviewQueue.tsx`、`FallbackReviews.tsx`、`PackageDecisionsPage.tsx`、`RevocationRequestsPage.tsx`、`AllowlistPage.tsx`、`DataRunnersPage.tsx`；
  - `console/PermissionsPage.tsx`（渲染 2.7 的表）。
- **兜底审核人的显示**：`reviewerId` 为 null 且 `fallbackReview` 为真时显示"平台审核（兜底）"；控制台从不解析或显示兜底审核人的成员 id（即使是兜底审核人本人，在租户区也只显示"平台审核（兜底）"）。
- **接口客户端**：`api/admin.ts` 增补既有接口；新 `api/admin-console.ts`（类型来自生成的契约）；`api/data-gateway.ts`（规格 044 已建）复用。
- **轮询**：审核页 `checking` 时 5 s；实例页 15 s（既有）；离开页面即停止。
- **成员的空间与角色**：自写并发 ≤ 4（不新增依赖），任一失败即整体错误。
- **文案**：`i18n/zh.ts` 新增 `console.*` 键；错误码到中文说明的映射集中在 `console/codes.ts`，未知码显示原码与"未知原因"。

### 5. e2e 与夹具

#### 5.1 夹具（全部为合成内容）

- `e2e/fixtures/dsh-plugins/console-demo/`：一个 Host 工具行（返回合成文本）与一个 skill 行；依赖 `_deps/console-dep`（无安装脚本），其中一个测试数据文件含**一望即知为合成**的手机号形态字符串（取自仓库敏感数据规则测试已使用的合成样本，同一行注明 `SYNTHETIC-TEST-ONLY`），使入库产生一条依赖包敏感命中，由平台管理员豁免（演示豁免流程）。
- `e2e/fixtures/dsh-plugins/console-build/`：一个 skill 行；依赖 `_deps/console-build-dep`，`package.json` 带合成的 `install` 脚本（`node -e "process.exit(0)"`），使入库产生构建请求，由平台管理员批准后进入待审（文档 D）。
- 两个依赖包的公共注册表记录（名、版本、完整性值）以夹具清单给出，由测试准备经 `importRegistryRecords` 导入（豁免与构建批准都要求三元组在公共注册表记录中）。
- `e2e/fixtures/dsh-plugins/platform-demo/`：只有 skill 行的不可执行组合包（无依赖），用于平台导入与审核；按运行生成唯一版本见 5.3。
- 均与 `wb-demo` 分开，避免与规格 042 的 e2e 在同一租户中冲突；经 `pnpm plugin-fixtures:build --write` 生成归档与清单项。
- **合成命中不外泄**（安全 L11）：测试只以规则名与位置断言，不读取、不打印命中字符串；Playwright 的 trace 与截图只在失败时保留且写入已被 `.gitignore` 忽略的产物目录（`test-results/`、`playwright-report/`，T012 核对 `OUTPUT_DIR` 落在其中）；服务端本就不返回命中文本。

#### 5.2 `e2e/browser/admin-console.spec.ts`（AC15）

- 7 个用例对应 REQ-CH-009 第 1–7 条，共用 `global-setup.ts` 的租户与账号；新增账号：`e2e-owner`（空间负责人）、`e2e-padmin2`（第二平台管理员，经属主连接设置 `platform_admin`，只在测试准备中，同 `e2e/market/harness.ts`）。
- 第 2 条：`console-demo` 上传 → 待决定 → 平台豁免 → 重新检查 → 待审 → 第二租户管理员批准；`console-build` 上传 → 构建请求 → 平台批准构建 → 重新检查 → 待审。
- 第 5 条依赖规格 044 的合成数据插件与 `synth-pg` 数据源（compose 已有）；允许清单条目用 `/32`。
- CSP 违规计数与请求允许清单沿用 `fixtures.ts` 与规格 042 AC2 的断言。

#### 5.3 `e2e/browser/multiuser-demo.spec.ts`（AC16）

- 串行，一个 `test`，以 `test.step` 分 8 步；每名用户一个 `browser.newContext()`；超时 15 分钟（安全撤回 ≤ 5 分钟的等待以轮询 `GET /api/admin/instances` 断言实例停止）。
- **可重跑**：租户侧每次运行新租户；平台归档：测试准备以 `platform-demo` 的源码目录与运行标识生成唯一版本号（`1.0.<运行序号>`）后经既有打包路径生成归档并导入（T001 E1 确认）；不可行时退回"已发布即核对审核页记录"，并在测试输出注明。
- 第 3 步含平台豁免；第 5 步复用规格 043 e2e 的创作辅助函数；第 6 步复用规格 044 e2e 的数据插件准备函数。
- 只做租户级安全撤回，其登记的平台撤回请求由测试以"不处理"结束，避免影响其他租户。
- **全局清理**（安全 M3）：`global-setup.ts` 在授予任何 `platform_admin` **之前**把本次运行的成员 id 与租户 id 写入运行记录（`.tmp/e2e-runs/<运行标识>.json`，已忽略）；启动时先清扫被中断的旧运行：按运行记录与合成命名前缀（`e2e-` 租户代码）识别的、仍为平台管理员的合成账号撤销 `platform_admin`，其租户置为停用。`e2e/browser/global-teardown.ts`（在 `playwright.config.ts` 的 `globalTeardown` 注册）按本次运行记录经属主连接清除 `platform_admin`（`root` 与 `e2e-padmin2`），并把本次运行的合成租户置为停用，然后删除运行记录；清理失败即让运行失败。`e2e/market` 加入同样的平台管理员清理是 T012 的明确任务。

### 6. 里程碑 tag（安全 L13）

- 完成的定义全部通过后，协调者在最终提交上 `git tag -a v0.9.0-multiuser-dsh -F .tmp/p045/tag-message.txt`。
- 注释文件由脚本从规格编号、测试名与结果生成，不含主机名、地址、凭据或任何真实数据；列出偏离"REQ-CH-009 第 2 条：平台市场版本的审核试用推迟（用户 2026-11-19 确认）"与跳过的检查。
- 不推送：不使用 `git push --tags` / `--follow-tags`；打 tag 前核对 `git config --get push.followTags` 在仓库与全局均为空；推送只在用户要求时单独进行。

## 接口改动

**规格阶段已写入**：

- **`docs/04-api/openapi/admin-console.yaml`**（新；`x-req` 标注 REQ-CH-009 / REQ-PLG-003 / REQ-DP-009 / REQ-DP-003）：
  - `GET /api/admin/market/installs`（`listTenantInstalls`：`list`、`scope`、`spaceId`、`packageName`、`cursor` → `{ installs, disables, nextCursor }`）；
  - `GET /api/admin/data-plugins/{installId}/spaces`（`getDataPluginSpaces`）；
  - `GET /api/admin/spaces/{spaceId}/data-plugins`（`listSpaceDataPlugins`）；
  - 授权先于查找、严格游标、超上限 503、错误码见该文件说明。

**规格 043 / 044 合入后由 T002 写入 `internal.yaml`**（需要同步的文档第 1 项）：`searchAudit.category`；`GET /api/platform/market/package-decisions`；`MarketVersionMeta.origin`（如仍缺）与兜底审核人标识的隐藏；`submitTenantMarketVersion.reviewerId` 与 `assignTenantMarketReviewer`（`ReviewerInput.reviewerId`）接受 `platform-fallback`（**既有写接口的改动**）；`docs/04-api/README.md` 一行。

## 数据改动

- **迁移 `0029_admin_console.sql`**（编号暂定；规格 043 为 0027、规格 044 为 0028，被占用则顺延）：
  - `market_decision_effective(...)`（`immutable`，内部）：决定级状态，只供列表使用；`platform_intake_decisions` **不变**。
  - `platform_market_decisions_list(p_actor uuid)`：`security definer`、`stable`、`set search_path = pg_catalog, public, pg_temp`；首句核对平台管理员；至多 1 001 行；`revoke all ... from public; grant execute ... to guling_app`。
  - `create or replace function market_assign_reviewer(...)`：以 0027 的版本为起点，非 null 的审核人只接受本租户在职、非提交者的租户管理员（2.8）。
  - 不新增表与列（无新的数据级别标注；返回列的级别同 `plugin_package_decisions`：`reason` 与 `compensating_control` 为 L2，其余 L1，均不加密）。
- 其余读取全部在既有表上、`inTenant` 下经 RLS：`plugin_installs`、`market_entries`、`market_versions`、`kernel_instances`、`profile_preparations`、`spaces`、`members`、`data_plugin_space_roles`（规格 044）。
- `pnpm db:docs` 重新生成数据字典。

## 配置

无新增配置项。

## 审计

不新增审计类型；新接口只读、不写审计。兜底指派沿用 `market.version-submitted` / `market.reviewer-changed` 的 `fallback: true`。审计检索增加类别（2.6）。

## 安全与隐私影响

- **租户隔离**：三个新接口与 `category` 都在 `inTenant` 下经 RLS 查询；他租户的安装、空间与数据插件对租户管理员 404；平台包决定只经核对 `p_actor` 的定义者函数（R122 的既有模式），调用点限定在市场仓储（docs-gate 第 8 项），`guling_app` 无直接表权限。
- **授权先于存在性**：越权的筛选与对象在查找之前即 403；游标不能扩大可见范围。
- **最小可见**：空间负责人看不到成员个人安装、数据源、凭据引用与绑定，使用中实例数只计其负责空间；成员个人安装只对租户管理员可见（R144）；审核页内容沿用规格 041 的可见性；兜底审核人的身份不在市场接口与控制台中显示；审计链保留其 id 以便追责（只有审计员与平台管理员可见），租户调用者不能指定平台管理员（只能选不透明的兜底）。
- **令牌 / PEP / 出域**：不涉及。
- **审计**：全部写操作沿用既有接口的审计（授予性动作审计失败即不生效，保护性动作照常执行并重试，规格 041 / 044 规则不变）；类别筛选不改变审计员 / 平台管理员才可检索的职责分离。
- **敏感数据**：敏感扫描只显示规则、位置与次数，接口本就不提供命中文本；文件查看器对 `sensitive: true` 不显示内容；第三方文本经共享的不可见字符处理；e2e 夹具的合成命中不进入输出与产物；退回意见与撤回原因经服务端敏感数据检测（既有）。
- **界面不是安全边界**：菜单与按钮的隐藏只是显示；路由不触发写操作；每个授权由 server 判定，权限期望表测试以确切状态码锁定。
- **失败即拒绝**：读取失败一律 503；超上限 503 不截断；派生字段算不出时整次失败；未知审计类别与不合格游标 400；预览响应不带 `dryRun: true` 即停止；兜底条件不满足即 400。

## 被否决的更简单方案

- **新建一个独立的管理前端应用**：要重复认证、CSP、构建与 e2e 夹具；REQ-CH-002 已决定控制台并入工作台。否决。
- **在浏览器合并多次按前缀的审计查询代替 `category`**：多个游标合并分页易错，且不能与 `type` / 时间筛选一致地取交集。否决。
- **用各成员的 `me/plugins` 拼出租户安装列表**：需要以他人身份调用，或 N 次查询；且看不到其他成员的个人安装。否决。
- **建安装使用计数表（触发器维护）**：增加写路径与一致性问题；读时一次聚合查询足够。否决。
- **允许租户管理员卸载成员的个人安装**：改变规格 041 的数据库约束与授权，扩大管理员对成员个人环境的权力。否决（决定 5）。
- **为平台版本开放创作实例试用**：要扩大包源准备视图与 `review-trials` 的授权面；推迟（决定 6，用户确认）。
- **控制台上传继续接受平台管理员的成员 id 作为兜底**：租户管理员须知道其他租户平台管理员的身份，且能指定特定的平台管理员审核；改为不透明的 `platform-fallback`（决定 7）。
- **列表静默截断到上限**：管理员会以为看到的是全部；改为游标或 503（决定 14）。
- **在控制台内重写安装对话框**：工作台的安装对话框已有范围、预览、进度与立即重启。改为跳转（决定 8）。
- **"成员权限总览"新接口**：既有 `listSpaces` + `listSpaceMembers` 足够（决定 11）。
- **平台包决定列表复用 `platform_market_decisions_for`**：只返回给定三元组的未撤销决定，列不出待第二确认与已撤销的决定；新增一个只读函数是最小改动。
- **在 core 中重算列表的决定状态**：要把平台表的列复制到 core 再判定；改为在定义者函数内计算决定级状态（安全 L8），并以测试与 core `acceptanceEffective` 交叉核对。
- **把 `platform_intake_decisions` 改为调用新函数**：会改动入库判定（命中级）的行为面；列表只需要决定级状态，入库不变（复审 3）。
- **游标签名**：游标不携带权限，角色谓词独立于游标，签名不增加安全性；只做严格解析。

## 风险

| 编号（暂定） | 风险 | 应对 |
|---|---|---|
| R143 | 安装列表的状态与使用中实例数是读取时的快照，管理员据此误判（例如以为撤回后已无实例在用） | 标"约"与"读取时的快照"；撤回与停止从不使用此数（按杂凑从准备记录定位）；撤回后页面提示"5 分钟内停止"并可刷新 |
| R144 | 租户管理员可见每名成员的个人安装（插件偏好），超出个人范围的知情 | 只对租户管理员，空间负责人与审计员不可见；只有插件元数据，无会话内容；列入合规说明 |
| R145 | 审核页显示第三方源码与文本，渲染缺陷导致脚本执行或界面欺骗（不可见字符、超长行） | 只用文本节点；严格 UTF-8 解码失败按二进制处理；共享的完整不可见字符清单；单文件 ≤ 1 MiB（服务端）；从不 `dangerouslySetInnerHTML`；单元测试以恶意合成输入锁定 |
| R146 | 演示 e2e 依赖栈上的全局状态（平台归档杂凑全局唯一、平台撤回全局生效、运行中授予的平台管理员），重跑可能失败或残留权限 | 平台归档按运行生成唯一版本；只做租户级安全撤回并以"不处理"结束其平台撤回请求；全局清理撤销平台管理员并停用运行租户；退回路径在测试输出中注明 |
| R147 | 审计类别表遗漏新的审计类型，审计员筛选不到 | 覆盖扫描包括 `packages/db`；新的 `data.` 类型与模板构造的类型使测试失败 |

实施时写入 `docs/02-architecture/arc42/11-risks.md`（T013）；编号暂定（R142 之后），被占用则顺延。平台版本没有审核试用的残余风险由 R108（审核只是静态的，控制手段是隔离）覆盖，ADR-0047 注记中写明。

## 需要同步的文档

规格阶段**只**新建了本目录与 `admin-console.yaml`。以下改动由实施代理在规格 043 / 044 合入后写入，或交协调者：

1. **`docs/04-api/openapi/internal.yaml`**（T002）：
   - **既有写接口的改动**：组件 `ReviewerRef`（`pattern: '^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|platform-fallback)$'`，与 `authoring.yaml` 同一模式）；`submitTenantMarketVersion` 的查询参数 `reviewerId` 与 `ReviewerInput.reviewerId`（用于 `assignTenantMarketReviewer`）改为 `ReviewerRef`；两处说明改为"`platform-fallback` 只在本租户没有提交者以外的在职租户管理员时可用，server 指派一名在职、非提交者的平台管理员（审计 `fallback: true`）；有其他合格租户管理员或没有合格平台管理员时 400 `reviewer-invalid`；成员 id 只能是本租户在职、非提交者的租户管理员——直接传入平台管理员的成员 id 400 `reviewer-invalid`（规格 045 起，原先接受为兜底）"。`assignPlatformMarketReviewer` 的 `ReviewerInput` 若共用同一组件，平台侧另用只接受成员 id 的组件，不接受 `platform-fallback`。
   - **既有接口的行为收紧（兜底审核人）**：`MarketVersionMeta.reviewerId` 与 `listTenantMarketVersions` / `getTenantMarketVersion` / `submitTenantMarketVersion`（201 与幂等 200）的说明：`fallbackReview` 为真而调用者不是该审核人时为 `null`；兜底审核人的身份不在市场接口与控制台中显示；审计链保留其 id 以便追责（只有审计员与平台管理员可见）。
   - **既有只读接口的行为收紧（不静默截断）**：`listTenantMarketVersions`、`listPlatformMarketVersions`（现为 `limit 500` 静默截断）、`listPackageRequests`、`listRevocationRequests`：读取上限 + 1 行，超出即 503 `result-too-large`；说明中写明上限（版本列表 500，请求列表各 1 000，以 T001 E4 核对的现值为准），各响应加 `503`。
   - `searchAudit` 加查询参数 `{ name: category, in: query, required: false, schema: { type: string, enum: [plugin, market, data-plugin, instance] } }`，说明类别表（规格 045 设计 2.6）与"与其他筛选取交集"，`x-req` 加 `REQ-CH-009`。
   - 路径 `/api/platform/market/package-decisions` 加 `get`（`operationId: listPackageDecisions`，`x-req: [REQ-PLG-004, NFR-SEC-010, REQ-CH-009]`，平台管理员，200 返回 `PackageDecision[]`（`maxItems: 1000`）：`id, kind, name, version, integrity, detail, reason, compensatingControl, severity, expiresAt, decidedBy, decidedAt, secondApprover, secondApprovedAt, revokedAt, status: effective | awaiting-confirmation | lapsed | revoked`；401 / 403 / 503（含 `result-too-large`））与组件 `PackageDecision`。
   - 规格 043 合入后若 `MarketVersionMeta` 仍无来源字段：加只读 `origin: { type: string, enum: [upload, authoring, import, promotion] }`（`promotion` 只对平台管理员返回）。
   - 文件头错误码说明加入 `result-too-large`。
   - 若规格 043 的 `GET /api/authoring/submissions*` 返回审核人 id，`authoring.yaml` 同样加兜底隐藏的说明。
2. **`docs/04-api/README.md`**（T002）：`admin-console.yaml` 一行（"管理控制台补充的只读接口：安装列表、数据插件的空间视图；规格 045"）。
3. **迁移与既有测试**（T003、T005）：迁移 0029 的三项（2.4、2.8）；2.8 点名的三个既有测试文件改为 null / `platform-fallback` 并断言属性（`e2e/market/harness.ts` 的 `publishPlatform` 不改）；规格 041 设计的"兜底审核人"段加修订注记。
4. **PRD 注记**（协调者）：
   - **REQ-CH-009** 实施注记：第 2 条的"试用"只对租户市场版本，平台市场版本的试用推迟（用户 2026-11-19 确认，路线图"平台版本审核试用（暂定）"）；控制台上传与改派以不透明的"平台审核（兜底）"指派；第 4 条的"停用"为空间禁用，个人安装在控制台只读；第 7 条的类别表（"插件"含连接器插件事件）。
   - **REQ-PLG-004 第 3 条**注记：审核人在创作实例中试用只适用于租户市场版本的非兜底审核人；平台市场版本的试用推迟（同上）。
   - **REQ-PLG-004 第 4 条**注记：兜底审核人只能以不透明的 `platform-fallback` 指派（对话创作与控制台上传同一规则），租户调用者不能指定平台管理员；兜底审核人的身份不在市场接口与控制台中显示；审计链保留其 id 以便追责（只有审计员与平台管理员可见）。
   - **REQ-SES-010 第 6 条**注记："排队计数：实现为只拒绝（refuse-only），控制台只显示按原因的拒绝计数"。
   - **REQ-CH-002** 注记：控制台菜单分组、平台区、"连接器插件"与"个人实例与名额"改名。
5. **ADR-0047 注记（必须，协调者批准后写入）**：（a）平台市场版本的审核试用推迟，平台审核依据审核页内容，残余风险由 R108 与隔离承担；（b）兜底审核人只经不透明的 `platform-fallback` 指派，租户调用者传入平台管理员 id 被拒（收紧 2026-11-18 注记"对'审核人'决定的修订"的指派方式），兜底审核人的身份不在市场接口与控制台中显示；审计链保留其 id 以便追责（只有审计员与平台管理员可见）；（c）平台包决定的列表经新的定义者函数，给出只供列表使用的决定级状态，入库判定不变。
6. **arc42**（T013）：第 5 章（控制台模块、`admin-console.yaml` 路由）、第 8 章（审计类别、共享的不可见字符处理）、第 11 章（R143–R147）。
7. **合规**（T013）：`docs/08-compliance` 中管理员可见成员个人安装的说明（R144）。
8. **路线图与进展日志**（协调者）：9.7 状态；**新增一行"平台版本审核试用（暂定）"**（REQ-CH-009 第 2 条、REQ-PLG-004 第 3 条的推迟项，状态 `hold` 或 `todo` 由协调者定）；阶段 9 收口与 tag；随后按 2026-11-19 范围决定重新核对 `hold` 步骤。
9. **docs-gate**（T003）：第 8 项的既有正则已覆盖 `platform_market_decisions_list`，在 `platform-functions` 的单元测试中加一个命中用例（不在允许的调用点调用即报错）。
10. **既有 e2e**（T006、T012）：控制台菜单项改名后 `e2e/browser/plugins.spec.ts`、`console.spec.ts` 等的引用同步修改；`playwright.config.ts` 注册 `globalTeardown`。

## 验证方式

| AC | 文件 |
|---|---|
| AC1 | `apps/workbench/test/console/console-shell.test.tsx`、`console-route.test.ts` |
| AC2 | `apps/workbench/test/console/space-config.test.tsx`、`member-spaces.test.tsx`、`permissions-page.test.tsx`；`apps/server/test/permission-matrix.isolation.test.ts` |
| AC3 | `apps/workbench/test/console/market-dialogs.test.tsx`（开放整个平台市场）；`e2e/browser/admin-console.spec.ts`（步骤 `REQ-CH-009 逐条开放与关闭平台条目`） |
| AC4 | `apps/workbench/test/console/review.test.tsx`（审核队列）；`apps/server/test/market-fallback-visibility.isolation.test.ts` |
| AC5 | `apps/workbench/test/console/review.test.tsx`（审核页）、`market-dialogs.test.tsx`（文件查看器）；`apps/workbench/test/text/invisible.test.ts` |
| AC6 | `apps/workbench/test/console/review.test.tsx`（审核按钮、试用）；`apps/server/test/market-submitter-decision.isolation.test.ts` |
| AC7 | `apps/workbench/test/console/market-dialogs.test.tsx`（撤回） |
| AC8 | `apps/workbench/test/console/market-dialogs.test.tsx`（上传兜底、晋升）；`apps/server/test/market-platform-fallback.isolation.test.ts`；`packages/db/test/admin-console.isolation.test.ts`（`market_assign_reviewer`） |
| AC9 | `apps/workbench/test/console/platform-data.test.tsx`（包决定）；`apps/server/test/package-decisions-list.isolation.test.ts`；`packages/db/test/admin-console.isolation.test.ts` |
| AC10 | `apps/server/test/tenant-installs.isolation.test.ts`；`packages/core/test/installs-admin.test.ts`；`apps/workbench/test/console/platform-data.test.tsx`（已安装插件） |
| AC11 | `apps/workbench/test/console/platform-data.test.tsx`（数据插件、数据源、空间数据插件）；`apps/server/test/data-plugin-spaces.isolation.test.ts` |
| AC12 | `apps/workbench/test/console/platform-data.test.tsx`（允许清单）；`apps/server/test/permission-matrix.isolation.test.ts`（平台区） |
| AC13 | `apps/workbench/test/console/platform-data.test.tsx`（个人实例与名额）；`packages/db/test/list-caps.isolation.test.ts`（实例列表不截断、运行数计数） |
| AC14 | `packages/core/test/audit-categories.test.ts`；`apps/server/test/audit-category.isolation.test.ts`、`admin-console-audit.isolation.test.ts` |
| AC15 | `e2e/browser/admin-console.spec.ts` |
| AC16 | `e2e/browser/multiuser-demo.spec.ts`、`e2e/browser/global-teardown.ts`、`e2e/run-record.isolation.test.ts` |
| 审查修订（M1、L1） | `apps/server/test/authoring-market-rows.isolation.test.ts`、`packages/core/test/authoring-instances.test.ts`（创作参考行）；`packages/db/test/list-caps.isolation.test.ts`、`apps/server/test/data-plugin-spaces.isolation.test.ts`（上限 + 1） |
| AC17 | `git tag -n20 v0.9.0-multiuser-dsh`、`git config --get push.followTags`（输出记入进展日志） |

**命令**：`pnpm check`、`pnpm lint:api`、`pnpm docs:check`、`pnpm gen:contracts:check`、`COMPOSE_PROFILES=isolation pnpm test:isolation`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`；本规格不改内核适配层（`pnpm test:contract` 只做回归）。

**审查**：`security-reviewer`、`docs-consistency-reviewer`；本规格不触及内核与 DSH 交互，`kernel-boundary-reviewer` 只在实施中触及 `kernel-*` 时需要。

## 实测

T001（实施时填写；不成立的项按"被否决的更简单方案"或风险表修订设计并请协调者重新评审）：

- **E1** 平台演示归档按运行生成唯一版本：测试准备中以 `platform-demo` 源码与运行版本号调用既有打包路径是否可行、耗时；不可行时采用"已发布即核对"的退回路径。
- **E2** `instancesInUse` 查询的耗时（合成数据：1 000 条安装 × 200 个运行实例）与计划；目标 P95 ≤ 200 ms。
- **E3** `console-demo`（豁免）与 `console-build`（构建批准）从上传到 `pending-review` 的全流程耗时（入库宿主），据此设定 e2e 超时。
- **E4** 规格 043 / 044 合入后的实际审计类型名，核对 2.6 的两张表；核对 `market_assign_reviewer` 的最新定义、core `acceptanceEffective` 的判定与既有列表的上限现值。

结论（2026-11-21，实施代理）：

- **E1 成立**：测试准备把 `platform-demo` 的源码目录复制到临时目录、改写 `package.json` 的版本号（按运行的时间戳）后经 `tools/plugin-fixtures` 的 `packDir` + `buildArchive`（即 `tools/plugin-archive` 的打包路径）在进程内生成归档，毫秒级；入库宿主对任意版本号照常做参考准备。未采用退回路径。
- **E2 未按 1 000 × 200 的规模实测**（偏离）：查询按设计 2.2 实现（一次聚合、RLS 下执行），以 server 隔离测试的小规模合成数据核对语义（停止、旧代、他空间、他成员均不计；空间负责人只计负责空间）；性能留作 R143 的残余项，若实际租户出现慢查询再按设计改为内存计数。
- **E3**：`console-demo`（豁免）与 `console-build`（构建批准）从上传到 `pending-review` 由入库宿主决定，e2e 以 300 s 轮询上限覆盖；同一栈上重跑时平台包决定已存在（平台范围），版本直接进入 `pending-review`，测试两种情况都处理。
- **E4**：审计类型名与 2.6 一致（`market.install-created/-updated/-removed/-disabled/-enabled`、`market.row-*`、`authoring.*`、`data-source.*`、`data-binding.changed`、`data-tool.confirmed/-reopened`、`data-plugin.space-roles/-restarted`、`data-allowlist.changed`、`instance.*`、`workspace.*`、`tenant.personal-settings-changed`）；`market_assign_reviewer` 的最新定义在 0027，迁移 0029 以它为起点；`platform_intake_decisions` 自 0025 未改（隔离测试以定义杂凑锁定）；既有列表上限现值均为 500（租户版本列表在 TS、三个平台列表在定义者函数），改为读取 501 行。

## 修订记录

- 2026-11-19 初稿（draft）。
- 2026-11-19 按设计审查（安全：未通过；文档：修后批准）与协调者决定 1–3 修订（逐项见规格修订记录）：2.1 授权先于查找、严格游标、`list=disables` 分页、可更新版本取自可见集合；2.2 空间负责人只计负责空间；2.4 上限 + 1 即 503、状态在数据库函数中与入库共用谓词、无直接表权限；2.5 含已停用空间、上限、递归键集合与错误体；2.6 `data.` 收窄为三个完整类型、`tenant.personal-settings-changed` 相等匹配、"插件"含连接器事件、扫描扩展到 `packages/db` 并禁止模板构造的类型；2.7 确切状态码；新增 2.8 `platform-fallback`（既有写接口的改动、`market_assign_reviewer` 收紧）与 2.9 兜底审核人标识隐藏；4 共享的不可见字符清单、路由校验与不触发写操作、"市场审核"只对租户管理员；5.1 `console-build` 夹具与合成命中不外泄；5.3 全局清理；6 tag 规则；删除原 R146（审核限制）与"合入后可再合并"条目，风险重新编号为 R143–R147；需要同步的文档补全第 1、3、4、5、8、9、10 项。状态仍为 draft。
- 2026-11-19 按复审（"修后批准"）小修：2.9 一个租户版本元数据映射函数覆盖全部租户响应（含上传 201 与幂等 200），审计记录实际指派的审核人（2.8）；2.8 点名受影响的既有测试并改为断言属性、`publishPlatform` 不改、作者分支回归；2.4 与数据改动：`platform_intake_decisions` 不变，`market_decision_effective` 只供列表，与 core `acceptanceEffective` 交叉核对；需要同步的文档第 1 项加入既有列表不静默截断的收紧；5.3 运行记录、启动清扫与 `e2e/market` 清理。批准（autonomous, 2026-11-19）。
- 2026-11-21 实施记录（实施代理；安全审查"修后通过"、文档审查"修后批准"之后）：
  - **偏离（10 项）**：(1) 平台市场版本的审核试用推迟（用户 2026-11-19 确认）；(2) 安装列表游标上限由 200 改为 640 字符（含根包名的键集游标放不进 200 字符，`admin-console.yaml` 同步）；(3) `market-list-caps` 的平台版本列表以运行中服务上的替身仓储驱动超上限（平台版本不可删除，不在共享库中造 501 行）；(4) `admin-console-audit` 中实例停止 / 重启 / 重置工作区、审核试用与连接器事件需要运行中的实例或创作栈，以类别映射断言，其余写操作逐项调用既有接口；(5) 权限期望表按服务端修正：平台管理员可读个人实例列表与设置（标注"只限所属租户"，见下）；(6) `MarketVersionView.content` 增加只读 `packages`（名、版本、完整性值；审核页按包分组需要，`internal.yaml` 增补）；(7) 工作台测试合并为较少的文件（测试名不变，"验证方式"表已改为实际文件）；(8) 空间数据插件的 `title` 为 null 时显示安装 id 前缀——与 AC11"显示根包名"**不符**（`SpaceDataPlugin` 没有根包名字段，补字段要改接口，留作后续）；(9) 夹具参考行只有 0.2.2-rc.1（rc.2 个人镜像不在本机，沿用工具的既有行为）；(10) 数据插件步骤在栈的演示租户中进行（开发栈的数据运行器固定到演示租户）——AC16 第 6 步**以及 AC15 第 5 条**都使用它，演示租户的状态因此跨套件共享（第 5 条确认的工具在同一栈的后续运行中保持已确认）。
  - **E2 未按 1 000 × 200 的规模实测**（见"实测"）。
  - **审查修订**：安全 M1（规格 043 注记同日）——入库另记录 `authoring` 参考行，没有创作参考行的归档在创作实例中以 `reference-missing` 排除，从不借用个人参考行；演示第 5 步回到有空间范围安装的空间。L1——个人实例 / 实例 / 连接器插件 / 审核人候选 / 空间禁用的读取一律上限 + 1 → 503 `result-too-large`，`personalQuota.running` 以计数取得（`internal.yaml`、`authoring.yaml` 登记）。L2——运行记录只接受确切形状与 `^(e2e|mk)-[0-9a-f]{8}$` 的租户代码，撤销总在实例清理之后执行，实例清理失败不标记停止。L3——空间负责人判定统一用 `authz.ownsSpace`（含正式成员关系）。L4——权限表中平台管理员在租户接口上的允许格标"只限所属租户"；后续（不在本步）：从 `instance.*`、`space.kernel`、`instructions.tenant.write` 去掉 `p.platformAdmin`（进展日志）。Info——`content.packages` 至多 2 000 项且不含额外字段、不可见字符加入 `\p{Cf}`、审计类型扫描识别辅助函数调用形式的模板与拼接、演示管理员密码不再输入受追踪的页面、演示的临时文件改在仓库 `.tmp/`。
  - **e2e 覆盖**：本轮补上——第 2 条按运行生成 `console-dep` / `console-build-dep` 的版本，豁免、重新检查与构建批准每次都运行；第 4 条以同一条目的第二个版本走更新预览与执行；第 5 条经表单实际确认 `export_cohort`；AC3 的测试名以步骤 `REQ-CH-009 逐条开放与关闭平台条目` 出现（此前只由 `REQ-CH-009 第 1 条 …` 覆盖）；AC16 第 6 步由空间负责人在控制台收窄角色、第 7 步断言会话标记中断、第 8 步核对"数据插件"类别（在演示租户中由该租户的审计员核对）。**仍有的缺口**：第 6 步的允许清单、登记、安装、绑定与确认仍经接口（这些页面由 AC15 第 5 条覆盖）；第 5 条的确认只在一个栈上的首次运行发生；`admin-console-audit` 的四类写操作只以类别映射断言（偏离 4）。

- 2026-11-22 注记（[规格 048](../048-platform-admin-authz/spec.md)，步骤 9.7b）：L4 后续由规格 048 完成并扩大为"平台角色不隐含租户角色"。2.7 期望表新增成员、空间、访问授权、模型目录、保留期、可选内核版本、审计归档 7 行与单元格类型 `{ empty: 200 }`（"不允许（200，空列表）"）；`instances`、`personal-settings` 两行平台管理员格改为 403；"只限所属租户"只剩审计检索与审计归档。`consoleAccess` 删除 `admin`，新增 `auditReader`（审计员或平台身份），`auditor` 只看审计员角色，`any` 显式包含 `platform`；只有平台身份的成员缺省落在"平台 › 租户"。
