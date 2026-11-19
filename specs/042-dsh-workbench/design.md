---
status: approved (autonomous, 2026-11-19)
spec: 042-dsh-workbench
adrs: [ADR-0044, ADR-0045, ADR-0047, ADR-0013, ADR-0017]
---

# DSH 式工作台 设计

## 方案

### 1. 总览

```
浏览器（apps/workbench，只请求本源 /api/*）
  左侧栏 ── 新会话 / 插件 / 设置 / 会话列表
  中间 ──── 会话（Conversation + Timeline 卡片 + Sender 与 / 菜单）| 插件页（已安装 / 发现 / 详情）| 设置页
  右侧栏 ── skill 内容 | 证据（工具调用〔由实例报告〕 + 数据证据〔EvidenceSource，9.6〕）| 文件 | 待办

server（apps/server）
  既有：market entries / installs / disables、me/plugins、sessions/{id}/skills、me/instances、approvals
  扩展：entries?spaceId → installState；me/plugins 新字段；disables + rowId；写接口 ?dryRun=true
  新增：GET /api/sessions/{id}/skill-content
  会话事件：tool.call + category / skillName / locations / source / reportedBy

core（packages/core）
  market/installs.ts：行停用、dryRun、installScopes、状态
  market/effective.ts：memberDisabledRows 推导
  dsh-plugins/preparation.ts：expectedRows 应用行停用；needsRebuild 的行停用规则
  workbench/tool-source.ts（新）：来源推定（纯函数）
  runtime-pool.ts：memberDisabledRows 进入组合哈希、plan 与准备记录

kernel-port / kernel-dsh
  HarnessEvent tool.call + category / skillName / locations；KernelAdapter.toolOrigin(name, policy)
  方言：toolCategory、skillNameOf、locationsOf、builtinToolNames（按策略）

runtime-host
  wsops.ts read-skill（工作区沙箱，只读，O_NOFOLLOW）
  sandbox/intake.ts：skill 记录正文（≤ 64 KiB，经内容扫描与 Markdown 净化）
```

复用已有组件（宪章第 5 条）：不新增服务、表以外的存储或前端依赖。唯一的新表是成员的行停用记录（第 3.3 节），唯一的新接口是 skill 内容（第 3.7 节）。

### 2. 工作台（`apps/workbench/src`）

#### 2.1 结构与路由

| 文件 | 内容 |
|---|---|
| `pages/Workbench.tsx`（改） | 顶栏不变（空间、临时授权、Agent 工厂、管理、用户）；工作台视图改为三栏：`LeftNav`、中间区（按路由）、`RightPanel` |
| `nav/route.ts`（新） | 哈希路由解析与生成（`#/`、`#/plugins[/installed|/discover]`、`#/plugins/<source>/<entryId>`、`#/settings`；既有 `#/console`、`#/factory`）；纯函数，单测 |
| `nav/LeftNav.tsx`（新） | "新会话"、"插件"、"设置"、`SessionList`（既有） |
| `plugins/PluginsPage.tsx`（新） | 页头（刷新、添加插件下拉）、`Tabs`（已安装 / 发现）、重启提示条 |
| `plugins/InstalledList.tsx`、`plugins/DiscoverList.tsx`（新） | 分组卡片；搜索防抖 250 ms、筛选、分页 |
| `plugins/PluginDetail.tsx`（新） | 介绍、来源、组合包开关与行、版本区块、卸载、内容类别与提示；已安装与未安装共用 |
| `plugins/InstallDialog.tsx`（新） | 版本、范围、提示、影响预览、进度与立即重启 |
| `plugins/ImpactNotice.tsx`（新） | `InstallImpact` → 中文提示（所有写操作共用） |
| `plugins/useRestart.ts`（新） | 立即重启与 2 s 轮询 `me/instances` 的准备进度 |
| `settings/SettingsPage.tsx`（新） | 本人个人实例、立即重启、导出 / 重置工作区、空间开关只读 |
| `components/SafeMarkdown.tsx`（新） | 受限 Markdown 渲染器（第 2.3 节） |
| `components/Conversation.tsx`（改） | `Sender` 上方的 `/` 菜单（自写的列表，键盘上下与回车选择；实施时改为自写：`Suggestion` 基于 Cascader，在 jsdom 测试中不稳定）；个人实例会话的一次性说明 |
| `components/Timeline.tsx`（改） | 工具卡片来源与"由实例报告"、Instructions 卡片、子 agent 卡片、对话内权限卡片 |
| `components/PermissionCard.tsx`（新；实施时未新建） | 实施时改为复用 `ApprovalList` 中既有的 `ApprovalCard`（导出后对话与待办共用），不另建组件 |
| `right/RightPanel.tsx`、`right/SkillPanel.tsx`、`right/FilesPanel.tsx`（新）；`components/EvidencePanel.tsx`（改） | 右侧四个标签 |
| `evidence/source.ts`（新） | `EvidenceSource` 接口与 `DataEvidence` 品牌类型（第 2.4 节）；9.4 的实现返回空 |
| `timeline/model.ts`（改） | `ToolCall` 增加 `category`、`skillName`、`source`、`locations`、`reportedBy`；`Step` 的 `permission` 带 `approvalId`；文件位置汇总 |
| `events/types.ts`（改） | 与 AsyncAPI 同步（`event-types.test.ts` 锁定） |
| `api/client.ts`、`api/market.ts`（新） | 市场、我的插件、skill 内容、dryRun 调用；类型取自 `@guling/contracts` 生成的类型 |
| `i18n/zh.ts`（改） | 全部新文案 |

右侧面板标签的选择随事件自动切换：点击工具卡片 → "证据"；点击 `/名称` → "skill"；点击文件路径 → 定位到工具卡片并切到"证据"。

#### 2.2 `/` 菜单

- 只在输入框文本以 `/` 开头且光标在第一个空白之前时打开；菜单项取自 `GET /api/sessions/{id}/skills`（react-query，`staleTime` 30 s，与 server 缓存一致；会话切换与 `instance.rebuilt`、`session.recovered` 事件后失效）。
- 过滤：名称前缀优先，其次描述包含；最多显示 50 项。选择后把输入框开头的 `/<片段>` 替换为 T001 E2 决定的插入文本（缺省 `/<名称> `），光标置于末尾。
- 不是个人实例的会话不请求清单（`session.instanceClass !== 'personal'`），菜单显示空状态文案。

#### 2.3 受限 Markdown 渲染器（`SafeMarkdown`）

- 输入是不可信文本（市场已净化，但工作台不依赖这一点）：逐行解析为块（ATX 标题、段落、无序 / 有序列表、引用、围栏代码、GFM 表格、分隔线），行内只识别反引号代码、`**` / `*` / `_` 强调与 Markdown 行内链接（方括号文字加圆括号地址）；其余一律作为纯文本。
- 只产生 React 元素与文本节点，不调用 `dangerouslySetInnerHTML`、不创建 `a[href]` 与 `img`；链接渲染为"文字（地址）"的纯文本；原始 HTML 作为文本显示。
- 上限：输入 64 KiB、块 2000 个、嵌套 4 层，超出部分截断并显示"内容过长，已截断"。
- 单测以合成的恶意输入锁定（AC5）；oxlint 规则禁止工作台中出现 `dangerouslySetInnerHTML`（现有代码没有使用）。

#### 2.4 证据面板与"数据证据"的构造约束

```ts
// evidence/source.ts
declare const dataEvidence: unique symbol;
export type DataEvidence = { readonly [dataEvidence]: true; tool: string; at: string; records: readonly { label: string; value: string }[] };
export interface EvidenceSource { forToolCall(sessionId: string, toolCallId: string): Promise<readonly DataEvidence[]> }
/** 9.4: no data gateway yet. 9.6 replaces it with the data-gateway audit reader. */
export const noEvidence: EvidenceSource = { forToolCall: async () => [] };
```

`DataEvidence` 只能由 `EvidenceSource` 的实现模块构造（品牌字段不导出构造函数）；`EvidencePanel` 的数据证据区只接收 `DataEvidence[]`。从 `SessionEvent` / `ToolCall` 到 `DataEvidence` 没有任何转换函数——由 AC12 的类型测试（`expectTypeOf` 风格的 `@ts-expect-error` 用例）与单测锁定。共享实例会话现有的证据显示（工具输入输出、PEP 决定）不变，只在个人实例会话中把工具输入输出标为"工具调用（由实例报告）"。

### 3. server 与 core

#### 3.1 `GET /api/me/plugins` 的新字段（`InstallService.mine`）

在规格 041 的 `MyPlugins` 上**只增加字段**：

- `plugins[]`：`title`、`description`、`status`（`active` / `pending-restart`）、`canManage`（调用者能更新与卸载这条安装）、`latestVersionId` / `latestVersion`（同一条目中比当前新、可安装、与空间内核兼容的最新版本，没有则 null）、`contentKinds`、`notes`、`rows[{ id, defaultEnabled }]`（该版本在空间内核版本与本人能力策略下的参考行，只含插件自己的行）、`skills[]`（名称）。`withdrawn` 照旧。
- `overridden[]`：卡片字段 `installId`（已有）、`entryId`、`source`、`versionId`、`version`、`title`、`description`、`canManage`。
- `disabled[]`（成员停用与空间禁用记录）：增加 `canManage`（调用者能撤销这条停用：成员停用为本人，空间禁用为空间负责人或租户管理员）。
- 新顶层 `disabledPlugins[]`：被停用而不在 `plugins[]` 中的安装，每项为卡片字段（`installId`、`scope`、`entryId`、`source`、`versionId`、`version`、`packageName`、`title`、`description`、`canManage`）加 `disabledBy: 'member' | 'space'` 与对应的停用记录 `disableId`；卡片状态"已停用（仅对我）"或"空间已禁用"。
- 新顶层：`disabledRows[{ id, packageName, rowId, active }]`（≤ 200；只含调用者本人的记录；`active` = 该行属于当前空间生效版本的插件行）、`installScopes`（调用者在该空间可用的范围；设置页据此显示"允许成员个人安装"）。
- `status` 的推导：取本人在该空间**运行中**的个人实例（任一用途）最近一次 `ok` 准备记录的归档杂凑集合；某插件的杂凑不在其中任一个 → `pending-restart`；没有运行中的实例 → `active`（下次启动即用新组合）。页面级的"重启后生效"另看 `me/instances` 的 `pendingComposition` / `pendingRebuild`（覆盖卸载、停用、行停用这类"离开"）。
- 授权与读取错误照旧（他人空间 404；插件集读取出错 503 `plugin-set-unavailable`）。

#### 3.2 `GET /api/market/entries?spaceId=` 的 `installState`

带 `spaceId`（调用者须能进入该空间，否则与其他空间接口相同返回 403）时每个条目增加 `installState`：

| 值 | 条件（按顺序） |
|---|---|
| `incompatible` | 条目没有任何 `published`、未暂停安装、`kernelVersions` 含该空间当前内核版本的版本；或空间内核不支持个人组合 |
| `update` | 调用者在该空间的有效插件集中有同一根包，且存在比其版本新的上述可安装版本 |
| `installed` | 有效插件集中有同一根包，或该根包的安装因本人停用 / 空间禁用而不在有效集中 |
| `install` | 其他 |

不带 `spaceId` 时不返回该字段（规格 041 的行为不变）。

#### 3.3 按行停用（`market/installs.ts`、迁移 0026）

- 存储：新表 `plugin_row_disables`（数据改动）。不放进 `plugin_installs`：后者的唯一约束、守卫触发器与"按根包名"的语义都要改，风险大于一张小表。
- **成员级、跨空间**（协调者决定 2026-11-19）：记录不带 `space_id`，对该成员所有空间的个人实例生效（与按根包名的成员停用相同）。请求的 `spaceId` 只用于取生效版本以校验行 id，审计的 `spaceId` 即该空间；`impact.affectedInstances` 为该成员（全部空间）当前代含该归档的个人实例数。
- `POST /api/market/disables` 请求体增加可选 `rowId`（`^[A-Za-z0-9][A-Za-z0-9._@/:-]{0,127}$`，与 `dump-config.ts` 的行 id 规则相同）。处理：`scope !== 'member'` 即 400 `row-disable-member-only`；解析调用者在 `spaceId`（必填，否则 400 `space-required`）的有效插件集，找到 `packageName` 的生效版本，取 `referenceRows[空间内核][本人策略]`；`rowId` 不在其中或在方言基础行中 → 400 `row-not-found`；在事务内对该成员取咨询锁（`pg_advisory_xact_lock(hashtext('row-disables:' || member_id))`）后计数，≥ 200 → 409 `row-disable-limit`；已存在 → 200 返回已有 `id`；否则插入并写审计 `market.row-disabled`，响应 `{ id, impact }`。
- `DELETE /api/market/disables/{id}`：先查 `plugin_installs` 的禁用，再查 `plugin_row_disables`；行停用只有本人可删（他人 404），写审计 `market.row-enabled`。
- 组合推导（`market/effective.ts` 新函数 `memberDisabledRows(effective, rowDisables, kernelVersion, policy, baseRowIds)`）：**生效的行停用 = 存储的行停用 ∩（有效集合中归档的参考行 − 方言基础行）**，返回行 id（排序、去重）与行 → 归档杂凑的映射。`InstallPluginSet.resolve` 的返回增加 `memberDisabledRows`（`EffectivePluginSetSource` 端口结果的新字段：生产来源必填，读取失败即抛 `plugin-set-unavailable`，实例不启动、新建会话 503；夹具来源返回空数组）。
- 方言 `personalLayer` 在 `memberDisabledRows` 含任何基础行（`baseRows(policy)` 的行 id）时抛错（纵深防御）；入库决定在插件参考行与方言基础行同名时拒绝（`row-collides-base`），使"插件行"与"基础行"不相交。
- `RuntimePool.acquirePersonal`：`memberDisabledRows` 传入 `compositionHash`（新字段，空数组时哈希与现状相同以免无谓重启——哈希输入只在非空时加入该键）、`adapter.plan({ composition: { policy, memberDisabledRows } })` 与准备流水线；准备记录新列 `member_disabled_rows`。
- `expectedRows(base, set, kernelVersion, policy, memberDisabledRows)`：把这些行置为 `enabled: false` 后与核对输出比较（核对命令带同一份 patch）。
- `needsRebuild(prev, next)`：新增规则——`next.memberDisabledRows` 中有不在 `prev.memberDisabledRows` 中的行，且该行所属归档在 `prev.plugins` 中、自上次重建起可执行（9.2 的粘滞标记），则返回 `executable-left`（ADR-0045 注记：等同离开；不新增原因码，`instance.rebuilt.reason` 与 `lastRebuild.reason` 的枚举不变）。重新开启行不触发。
- **立即重启应用变更**（实施时补充，T013 按审查修订）：运行中实例的组合只在新建会话时重算并标为待生效；成员的"立即重启"（`POST /api/me/instances/{id}/restart`）现在先以该实例上次的取得参数为基础重算组合（`RuntimePool.refreshPersonalComposition`），与运行中的不同即设为待生效组合，再按既有规则重启——安装、停用与行停用不必先开一个会话就能经"立即重启"生效。
  - **同一归一化**：新建会话（`acquirePersonal`）与立即重启都经 `SessionService.personalCompositionInputs` 一处计算：只限域内判定 → 本地工具开关与能力策略（`capabilityPolicy` / `localTools` 在重启时同样重算）→ 有效插件集按内核版本过滤（`compatibleWith`，规格 041 AC15）→ 对过滤后的集合 `assertPluginsSupported` → 生效的行停用；运行时池对两条路径都再做一次兼容过滤后才计算组合哈希。
  - **过期的待生效组合**：重算的哈希等于运行中的组合时（例如繁忙时开会话使含新插件的组合待生效，随后卸载或被空间禁用），清除内存中的待生效组合与实例记录的 `pendingComposition`（`setPendingComposition(…, false)`）；新建会话遇到同样情况时同样清除。重启因此不会应用已撤销的变更。
  - 插件集或行停用读取出错即不重启（503 `plugin-set-unavailable`）；内核不支持插件而有效集非空即 503 `plugins-unsupported`。
- **会话的实例类别与只限域内**（实施时补充，T013 按安全审查 M3 修订）：`Session.instanceClass` / `domainOnly` 自规格 039 起在 schema 中，但 server 一直未填写。现在取自持久化数据、不依赖实例在运行：会话存储读取时联结实例行的 `kernel_instances.instance_class`（个人实例停止后行保留），`domainOnly` 为该会话是否记录过 `session.domain-only` 事件；只有不联结它们的存储才回落到活实例（`SessionService.instanceView`）。原实现"实例已停止时为 null"的行为已由 M3 修正：实例停止后会话仍显示"由实例报告"与"本会话只使用域内模型"。工作台另外以事件本身为准：`tool.call.reportedBy = 'instance'` 的调用在证据面板中总标"由实例报告"，时间线中有 `session.domain-only` 通知即显示会话头标记。
- `InstallImpact`：行停用的 `executable` = 所属归档可执行，`rebuildOnNextStart` 按上一条规则对本人（全部空间）运行中或已停止但保留 `DSH_HOME` 的实例计算。

#### 3.4 工具来源推定（`packages/core/src/workbench/tool-source.ts`，纯函数）

在 `sessions.ts` 把内核的 `tool.call` 写成会话事件时，对个人实例会话计算 `source`（共享实例会话不计算、不带 `reportedBy`）：

```
toolSource({ name, category, skillName }, ctx) →
  1. adapter.toolOrigin(name, policy) = { mcp: <古灵挂载名> }（工具总线 / 数据网关）     → { kind: 'guling' }
       （只是声称：工作台只在同一回合有该工具的工具总线 PEP 决定 pep.decision 附在调用上时显示"古灵工具"，否则显示"来源未知"；
        PEP 决定通常晚于 tool.call 到达，所以确认放在工作台的时间线归并中）
  2. category = 'skill' 且 skillName 在会话 skill 清单中                              → plugin（清单的 plugin 字段）/ workspace-skill / personal-skill
  3. adapter.toolOrigin(name, policy) = 'builtin'                                     → { kind: 'builtin' }
  4. adapter.toolOrigin = { mcp: server } 且 server 恰好对应组合中一个归档（T001 E3）  → { kind: 'plugin', packageName, title }
  5. 候选 = 组合中内容类别含 host-code 或 mcp、且未被本人整包停用的归档
       1 个 → { kind: 'plugin', packageName, title }；≥ 2 个 → { kind: 'plugin', candidates: [...] }（最多 5 个）
  6. 其他                                                                              → { kind: 'unknown' }
```

- `ctx` 取自实例当前代的准备记录（归档、根包、标题、内容类别）与**该会话自己**的 skill 清单缓存（按会话记下的缓存键：实例本次启动与 preset；不取同一实例上其他会话的清单，内核审查 L5），没有时用归档的参考元数据；古灵挂载名取自共享常量 `GULING_MOUNT`（与工具挂载同一常量）；读取失败时 `source = { kind: 'unknown' }`（展示信息，失败不阻断事件）。
- 推定结果只写进会话事件、只用于展示；不写入审计、不参与任何 PEP、出域或权限判定。
- `KernelAdapter.toolOrigin(name, policy): 'guling' | 'builtin' | { mcp: string } | 'other'`：古灵挂载名来自既有 `mountedToolName`；内置工具名来自方言 `builtinToolNames[policy]`（T001 E4 实测、契约测试锁定）；`mcp__<server>__` 前缀来自方言既有的 `toolName` 规则。core 不出现任何 DSH 工具名。

#### 3.5 入库记录 skill 正文（`apps/runtime-host/sandbox/intake.ts`、`core/market/report-schema.ts`）

- 分类器已经找到每个 `skills/*/SKILL.md` 并解析前言；本规格让报告的 `classification.skills[]` 增加可选 `body`（去掉前言后的正文，UTF-8，≤ 64 KiB）或 `bodyOmitted`：`too-large`、`not-utf8`、`sensitive`、`budget`。
- **敏感数据**：每个正文都经入库脚本的离开沙箱字符串检测（`outString`）；**任何**命中（含已豁免的依赖包命中）都丢弃正文、标 `bodyOmitted: 'sensitive'`。server 复核时再以 `sensitiveFindings` 检测一次，命中即丢弃（不拒绝归档）。
- **预算**：每版本正文合计 ≤ 1 MiB（按 skill 名排序依次计入，超出的标 `bodyOmitted: 'budget'`），报告总大小仍受 `REPORT_MAX_BYTES`（8 MiB）约束。
- server 复核时对正文再跑一次 `display.ts` 的 Markdown 净化（与 readme 相同）并按报告模式校验长度。
- **存储**：迁移 0026 在 `market_versions` 与 `platform_plugin_versions` 上各加一列 `skill_bodies jsonb`（`{ "<skill 名>": "<正文>" }`）；`skills jsonb` 不再含正文。任何目录、列表或详情函数都不投影该列；读取只经新的定义者函数 `market_skill_body(p_sha bytea, p_name text)`：租户取自会话设置的 `app.tenant_id`（`market_app_tenant()`）；函数内重复租户可见性、平台条目开放、阻断与版本状态检查（只返回 `published` / `withdrawn` 且不在 `revoked_archives` / `tenant_revoked_archives` 中的版本；租户条目与平台条目都须为 `active`，下架条目的版本不返回——与有效插件集一致：目录只列出 `active` 条目），否则返回 null。**实施时去掉了 `p_member` 与 `p_version_id`**：成员授权（会话本人、可进入空间、版本在该实例当前代中）由 `SessionService` 在调用前完成，数据库中没有"成员可见版本"的概念可供函数复核；当前代的准备记录只记归档杂凑，同一杂凑可能来自租户或平台表，所以按杂凑定位；租户参数取自会话设置而不是调用者传入，不能指定其他租户。安全撤回把该版本的 `skill_bodies` 置空；租户擦除与市场版本的清理路径同样删除它（与 `readme` 同路径）。
- 已发布版本不可变：本规格之前发布的版本没有正文，skill 内容接口对它们返回 404 `skill-not-found`，面板显示"该版本未记录 skill 内容"。开发形态的夹具清单（`plugin-fixtures:build --write`）重新生成。

#### 3.6 `/名称` 的插入形式

DSH 的 ACP 不提供命令面（REQ-PLG-001 第 5 条），但 skill 的用户调用在 DSH 中由提示文本中的 `/名称` 触发与否需要实测（T001 E2）：

- 若 DSH 在 ACP 的 `session/prompt` 文本中识别行首 `/名称` 并加载该 skill：插入 `/名称 `，server 原样转发；
- 否则插入 `/名称 `，并由 server 在转发**这一条用户消息**时按方言给出的固定模板附加一句调用提示（方言字段 `skillInvocationHint(name)`，例如"请使用 skill 工具加载 `<名称>`"），用户可见的会话事件 `user.message` 仍是用户原文；模板只含经名称格式校验的 skill 名，不含任何其他用户或插件文本。

两种情况都不改变 REQ-PLG-007 的 skill 清单与权限；E2 的结论写入本节与 kernel-surface。

#### 3.7 `GET /api/sessions/{sessionId}/skill-content`

- 参数：`source`（`plugin` / `workspace` / `personal`）、`name`（skill 名格式）、`plugin`（`source = plugin` 时必填，根包名格式）。
- 授权：`SessionService.get(p, sessionId)`（会话本人且 `assertCanEnterSpace` 通过，否则 404）；非个人实例会话 404 `skill-not-found`。
- `plugin`：取会话所在实例**当前代**（最近一次 `ok` 准备记录）中根包为 `plugin` 的归档，以其杂凑定位版本后调用 `market_skill_body`；实例没有当前代、根包不在其中或函数返回 null → 404 `skill-not-found`。
- `workspace`：宿主 `workspace-ops { op: 'read-skill', cwd, name }`（第 5 节），按模式严格校验宿主响应（`found` 布尔、`content` 字符串 ≤ 64 KiB、`truncated` 布尔，多余字段即 503）；`found: false` → 404 `skill-not-found`；宿主 429 `workspace-ops-busy` → 429 `rate-limited`；宿主不可达或其他错误 → 503 `workspace-unavailable`。结果按（实例、本次启动时间、cwd、名称）缓存 30 s。每次实际读取写审计 `workspace.skill-read`（成员、会话、名称的 SHA-256、字节数、结果），审计写入失败即 503（不返回内容）。
- `personal`：409 `skill-content-unavailable`（不调用宿主）。
- 响应：`{ source, name, plugin?, content, truncated, origin: 'archive' | 'workspace' }`；`Cache-Control: no-store`。
- 限速：新的按成员令牌桶（`plugin` 每分钟 60 次、`workspace` 每分钟 10 次），超出 429 `rate-limited`；缓存命中也计数。
- `plugin` 与 `personal` 不写审计（审核过的归档内容 / 不读取）；日志只记 `source`、名称杂凑与结果码。
- 启动时 `SKILL_CONTENT_MAX_BYTES` 大于 65536 即配置错误、server 不启动（只能调低）。

#### 3.8 `dryRun`

- `POST /api/market/installs`、`PATCH` / `DELETE /api/market/installs/{id}`、`POST /api/market/disables`、`DELETE /api/market/disables/{id}` 接受查询参数 `dryRun=true`。
- 查询参数只接受字面值 `true` / `false`（缺省 `false`），其他值 400 `invalid`（模式校验，参数类型为字符串枚举，避免布尔强制转换把 `1` 当作 `true`）。
- `InstallService` 的每个写方法拆为"授权 + 校验 + 计算影响"与"写入 + 审计 + 事件"两段，授权最先执行；`dryRun` 只执行第一段并返回 `200 { impact, dryRun: true }`。第一段包含全部授权与校验（与实际操作同一代码路径），因此 403 / 404 / 409 与实际一致；第一段不写任何表、不写审计、不发会话事件、不通知运行时池。
- 实际操作的响应照旧给出 `impact`（规格 041）。
- 客户端只在响应带 `dryRun === true` 时把它当作预览；否则显示错误并停止（不会把一次实际写入误当作预览而继续）。

### 4. 内核端口与方言

- `packages/kernel-port/src/events.ts`：`tool.call` 增加可选 `category: 'skill' | 'subagent' | 'other'`、`skillName`（skill 名格式）、`locations: string[]`（≤ 20，每项 ≤ 512 字符，去除控制字符）。
- `KernelAdapter.toolOrigin(name, policy)`（第 3.4 节）。
- 方言（`packages/kernel-dsh/src/dialects/`）：`toolCategory(toolCall)`、`skillNameOf(toolCall)`（取自 skill 工具的 `rawInput`，以名称格式校验，不合格则不带）、`locationsOf(toolCall)`（ACP `locations[].path`）、`builtinToolNames: Record<CompositionPolicy, readonly string[]>`、`skillInvocationHint?`（仅当 T001 E2 需要）。字段值全部来自 T001 实测并由契约测试锁定；升级时 `kernel:check` 复核。
- 实施时（T013 内核审查 M2）：E2 的结论记为方言字段 `tools.slashSkillInvocation: 'kernel-expands' | 'none'`（rc.1 / rc.2 均为 `kernel-expands`）；`none` 是写明的回退——第 3.6 节第二种形式实现之前不得发布这样的方言（单元测试断言全部方言为 `kernel-expands`，契约测试 `REQ-PLG-001 行首 /skill 名由内核展开进第一个模型请求` 对真实 DSH 锁定）。
- 实施时（T013 安全审查 L2）：`tool.call` 的 `title` / `toolName` 与 `permission.requested` 的 `title`、转交成员的权限请求的 `title` / `toolName` 都经方言去除控制、双向与零宽字符并截到 256 字符（`displayText`）；kernel-port 事件模式对 `title` / `toolName` 加 `.max(256)`（`TOOL_TITLE_MAX`）。方言拒绝基础行时抛 `KernelError('invalid-profile', …)`（内核审查 L4）。
- kernel-surface 增加两行（实施时写入，见"需要同步的文档"）：#23 ACP `tool_call` 的 `kind` / `title` / `rawInput` / `locations` 用于类别、skill 名与位置；#24 各能力策略下的内置工具名清单。

### 5. 运行时宿主：`read-skill` 工作区操作

- `wsops.ts read-skill <cwd> <name>`：复用 `index-skills` 的工作区目录集合与项目根规则（普通会话：`/ws/<cwd>` 向上最近的 `.git`，止于 `/ws`；preset 会话止于 `/presets/<h>`），在 `.agents/skills/*/SKILL.md` 与 `.dsh/skills/*/SKILL.md` 中按**前言里的名称**匹配 `name`（与 skill 清单的名称一致，不按目录名）；逐段 `lstat` 进入、任何一段是链接或非目录即跳过，文件以 `O_RDONLY | O_NOFOLLOW` 打开并 `fstat` 核对为普通文件、链接数 = 1、≤ 64 KiB；只经 stdout 交出 `{ found, content?, truncated }` JSON。**只挂载工作区与 preset 目录（只读）；`/roots/dsh-home`、`/roots/agents-home` 只在 `index-skills` 时挂载**（测试对 OCI 规格断言）——个人 skill 不经此操作读取。
- **TOCTOU**：中间目录在 `lstat` 之后被换成链接的竞争由最后一步 `O_NOFOLLOW` + `fstat` 与挂载边界兜底——沙箱只挂载该实例的工作区（只读），即使跟随了被替换的中间目录链接，也只能读到该实例工作区内的文件；与 `index-skills` 已接受的处理相同（规格 040 第 4.4 节），在此写明。
- 启动器 `workspace` 操作的 `op` 枚举加 `read-skill`（形状核对：`name` 符合格式、`cwd` 以 `/data/ws/` 或 `/presets/` 开头、不含 `..` 段与控制字符），时限 10 s；**`read-skill` 在一个宿主上最多同时占用 `workspaceOpsMax` 名额中的 1 个**，始终为隔离、重置与导出留出名额；名额不足即 429 `workspace-ops-busy`。
- `runtime-host.yaml` 的 `workspace-ops` 请求增加 `name` 与 `op: read-skill`。

### 6. 端到端夹具 `wb-demo`

- `e2e/fixtures/dsh-plugins/wb-demo/`（合成）：根包 `@guling-fixture/wb-demo@1.0.0`；行 `fx-wb-tool`（Host 工具 `wb_echo`，回显文本）与 `fx-wb-skills`（`dsh-skill-filesystem` 的 `customSkillDirs`，skill `wb-notes`，正文为合成说明）；`README.md` 含受限 Markdown 的各种块。
- 夹具清单（`pnpm plugin-fixtures:build --write`）加入 `wb-demo`（`profiles: ['default']`）；e2e 的全局准备以 `e2e/market/harness.ts` 的帮助函数，用两名合成租户管理员上传并审核发布（同一杂凑重复提交返回已有版本，可重复运行）。

## 接口改动

（只列出；实施的第一批任务修改 YAML 后运行 `pnpm gen:contracts`。规格阶段已把下列改动写入 YAML，`gen:contracts:check` 在 T002 运行生成器之前会报告差异。）

- **`docs/04-api/openapi/internal.yaml`**：
  - 新增 `GET /api/sessions/{sessionId}/skill-content`（`getSessionSkillContent`，x-req REQ-PLG-007、REQ-CH-008）。
  - `GET /api/market/entries`：可选查询 `spaceId`；`MarketEntrySummary` 增加可选 `installState`（目录不传图标：单个图标可达 256 KiB，卡片以标题首字徽标代替，图标只在详情中）。
  - `GET /api/me/plugins`：`MyPlugins` 增加第 3.1 节的字段（全部为新增字段，规格 041 的必填字段不变）。
  - `POST /api/market/disables`：请求体增加可选 `rowId`；`DELETE /api/market/disables/{disableId}` 说明包括行停用。
  - 五个写操作增加查询参数 `dryRun` 与 `200 { impact, dryRun }` 响应。
  - 文档头的错误码说明登记新错误码：400 `row-disable-member-only`、`row-not-found`、`skill-name-invalid`；404 `skill-not-found`；409 `row-disable-limit`、`skill-content-unavailable`；429 `rate-limited`；503 `workspace-unavailable`。新组件 `parameters.DryRun` 与 `schemas.DryRunResult`。
- **`docs/04-api/asyncapi/session-events.yaml`**：`tool.call` 增加可选 `category`、`skillName`、`locations`、`source`、`reportedBy`。
- **`docs/04-api/openapi/runtime-host.yaml`**：`workspace-ops` 的 `op` 加 `read-skill`，请求加 `name`，响应说明加 `read-skill` 的结果。

## 数据改动

迁移 `packages/db/migrations/0026_plugin_row_disables.sql`（实施 T003 编写，注释标注数据级别与加密）：

| 对象 | 字段 | 级别 |
|---|---|---|
| 表 `plugin_row_disables` | `id uuid pk`、`tenant_id uuid not null`、`member_id uuid not null`、`package_name text not null`（npm 包名格式检查）、`row_id text not null`（行 id 格式检查，≤ 128）、`created_at timestamptz not null default now()`；**复合外键** `(tenant_id, member_id) → members`；唯一 `(tenant_id, member_id, package_name, row_id)`；启用并强制 RLS（`using` 与 `with check` 均为 `tenant_id = current_setting('app.tenant_id')::uuid`）；授予 `guling_app` 的 `select, insert, delete` | L1 加密:否 |
| 表 `profile_preparations` 加列 | `member_disabled_rows text[] not null default '{}'`（该代启动时生效的成员行停用，用于重建判定） | L1 加密:否 |
| 表 `market_versions`、`platform_plugin_versions` 加列 | `skill_bodies jsonb`（入库记录的 `SKILL.md` 正文，键为 skill 名；已经入库敏感数据检测，命中即不记录；不进入任何目录、列表或详情投影，只经 `market_skill_body` 读取；安全撤回时置空） | L1 加密:否 |
| 函数 `market_skill_body(p_sha bytea, p_name text) returns text` | `security definer`、固定 `search_path`；租户取自 `app.tenant_id`；重复可见性、开放、阻断、条目 `active`、状态与撤回检查；只授予 `guling_app`（实施时去掉 `p_member`、`p_version_id`，理由见第 3.5 节） | — |

`plugin_row_disables` 纳入成员擦除（规格 032 的擦除清单）与成员删除时的外键级联；RLS 按 0025 的写法（`enable` + `force row level security`，`using` 与 `with check`）。

运行 `pnpm db:docs` 更新数据字典。市场表只加 `skill_bodies` 一列（见上）。

## 配置

| 变量 | 缺省 | 说明 |
|---|---|---|
| `SKILL_CONTENT_MAX_BYTES` | 65536 | skill 内容接口与 `read-skill` 的上限（只能调低：大于 65536 即启动失败） |
| `ROW_DISABLES_PER_MEMBER` | 200 | 每成员行停用上限 |

## 审计

| 类型 | 何时 | 字段 |
|---|---|---|
| `market.row-disabled` | 成员按行停用 | `memberId`、`spaceId`、`packageName`、`rowId`、`versionId`、`sha256` |
| `market.row-enabled` | 撤销行停用 | `memberId`、`packageName`、`rowId` |
| `workspace.skill-read` | 经 `read-skill` 读取工作区 skill 正文（缓存命中不写） | `memberId`、`sessionId`、`nameSha256`、`bytes`、`result`（`ok` / `not-found` / `busy` / `failed`） |

审计写入失败即该操作失败（503），与规格 041 的安装类审计相同。`dryRun` 不写审计。插件 skill 正文读取不写审计（第 3.7 节）。既有 `instance.restarted`、`workspace.exported`、`workspace.reset`、`approval.*` 审计不变。

## 安全与隐私影响

- **租户隔离**：新表带 `tenant_id`、强制 RLS 与复合外键；所有新查询经仓储层。skill 内容接口与行停用只作用于调用者本人（他人 404）；`installState` 与 `me/plugins` 只在调用者可进入的空间计算。
- **令牌**：不新增令牌；浏览器只持有既有会话 cookie；不接触实例凭据与 DSH 实例 token。
- **PEP / 出域**：不改工具总线与模型网关；来源推定不参与任何判定。按行停用只收窄组合，可执行归档的行停用触发重建（ADR-0045），不放宽只限域内标志。
- **审计**：行停用与撤销写审计，失败即拒绝；`dryRun` 无副作用（测试锁定）。
- **DSH 内部**：宿主不读 `DSH_HOME`；`read-skill` 只读工作区，不挂载 `DSH_HOME` 与 `DSH_AGENTS_HOME`；个人 skill 正文不读取（硬规则例外不扩大）。插件 skill 正文来自入库沙箱的报告（宿主侧不解包）。
- **敏感数据**：插件 skill 正文经入库逐文件扫描与离开沙箱字符串检测，任何命中都不记录正文；正文单独存列、只经定义者函数读取，撤回即不返回、安全撤回即置空；工作区 skill 正文是成员自己的工作区内容，只返回给本人、不进日志，每次读取写审计；界面不显示审核人身份。
- **资源**：skill 内容按成员限速（工作区每分钟 10 次）并短时缓存；`read-skill` 最多占用宿主一个工作区操作名额，不能挤占隔离、重置与导出。
- **不可信内容的渲染**：README 与 `SKILL.md` 只经 `SafeMarkdown` 渲染为 React 文本节点（线性时间解析，病态输入有耗时测试；去除双向控制与零宽字符）；Instructions 卡片按纯文本显示；实例报告的工具名、路径、skill 名在内核端口与方言处做格式与长度校验，界面按纯文本显示；CSP 不放宽。
- **事件完整性**：实例报告的内容一律标注；数据证据只能来自 `EvidenceSource`：类型品牌之外另有运行时品牌（模块私有的 `WeakSet` 登记由 `EvidenceSource` 实现构造的对象，`EvidencePanel` 丢弃未登记的对象）。"古灵工具"来源只在同一回合有工具总线 PEP 记录时显示。
- **dryRun**：只接受字面值，授权最先执行；客户端核对响应中的 `dryRun === true`。

## 新增依赖

无。`/` 菜单与 Markdown 渲染都自写；oxlint 已有的 `react/no-danger` 规则禁止 `dangerouslySetInnerHTML`。

## 被否决的更简单方案

| 方案 | 否决理由 |
|---|---|
| 嵌入或反代 DSH 自带的 Web 界面 | 违反 REQ-CH-008 第 1 条与 CLAUDE.md"不使用 DSH 自带 Web 界面与实例 token"；DSH Web 也无法表达多用户、市场范围与审计 |
| 引入 Markdown 库（`@ant-design/x-markdown`、`marked` + `DOMPurify`） | 新依赖与 HTML 注入面；受限子集自写不足 300 行，且只产生文本节点 |
| 单独的影响预览接口 `POST /api/market/impact` | 需要复制五种操作的授权与校验，预览与实际可能不一致；`dryRun` 走同一代码路径 |
| 行停用放进 `plugin_installs`（新 `kind`） | 要改唯一约束、守卫触发器与"按根包名"的语义，影响已批准的规格 041 表；新表更小更清楚 |
| 按"空间 / 租户"也提供行停用 | 超出 REQ-CH-008"成员只能对自己停用"；空间级治理随 9.7 |
| 工具来源完全不显示 | 不满足 REQ-CH-008 第 5 条；推定加"由实例报告"如实表达不确定性 |
| 在入库沙箱中实际启动 DSH 记录每个插件注册的工具名 | 在入库时执行插件代码，违反 ADR-0047 的静态入库与规格 040 的金丝雀约束 |
| skill 内容每次点击都启动入库 `read-file` 沙箱读取归档 | 每次数秒且占用入库宿主；入库时记录正文更简单，且内容与审核时看到的一致 |
| 读取个人 skill 的正文 | 需要扩大硬规则例外；拿不准就拒绝（待决问题 1） |
| 文件面板显示文件内容 | 需要新的工作区读取接口与更大的攻击面；9.4 只列路径并提供既有的导出 |
| `/` 菜单只在前端维护 skill 清单（从事件推断） | 事件由实例报告、可伪造；清单接口已有且只对本人可见 |

## 风险

| 编号 | 风险 | 缓解 |
|---|---|---|
| R127 | 来源推定在多个 Host 代码插件时只能给出候选，或被插件伪造的事件误导 | 卡片显示候选与"由实例报告"；推定不参与任何判定；T001 E1 / E3 核实是否有更准确的归属 |
| R128 | `/名称` 在 ACP 中不触发 skill（T001 E2 不成立）时需要附加调用提示，提示文本进入模型上下文 | 固定模板只含经格式校验的名称，由方言提供并契约锁定；用户可见事件保持原文 |
| R129 | 停用可执行归档的一行会重建实例、历史会话不能继续，成员可能意外触发 | 影响预览事先提示并二次确认；重新开启不重建 |
| R130 | 受限 Markdown 渲染器的解析缺陷导致界面异常 | 只产生文本节点，最坏情况是显示错乱而非注入；输入与块数上限；合成恶意样本单测 |

## 需要同步的文档

- **规格阶段（本次）**：`internal.yaml`、`session-events.yaml`、`runtime-host.yaml`（接口改动）；REQ-CH-008 实施注记（范围）；ADR-0045 注记（按成员停用行提前到 9.4）；路线图 9.4 注记（创作 e2e 随 9.5）；kernel-surface"待同步"注记。
- **实施时**：kernel-surface #23、#24（T001 结论）；arc42 第 5 章（工作台构件）、第 11 章（R127–R130）；`docs/04-api/README.md`（如有接口清单）；`docs/05-database` 数据字典（`pnpm db:docs`）；规格 040 / 041 修订记录中"按成员停用单行（9.7）"的注记改指 9.4；路线图与进展日志。

## 验证方式

| AC | 测试文件 · 测试名 |
|---|---|
| AC1 | `apps/workbench/test/layout.test.tsx` · `REQ-CH-008 工作台布局含新会话、插件、设置、会话列表与三个右侧面板`；`apps/workbench/test/route.test.ts` · `REQ-CH-008 哈希路由在刷新后停留在同一视图` |
| AC2 | `e2e/browser/dsh-workbench.spec.ts` · `REQ-CH-008 全程只请求古灵自己的资源与接口`；`tools/stack/test/edge-proxy.test.ts`（新） · `REQ-CH-008 edge 只反代 server 的 /api/` |
| AC3 | `apps/workbench/test/plugins/installed.test.tsx` · `REQ-CH-008 已安装按个人、空间、租户分组并显示五种状态`、`REQ-CH-008 添加插件菜单中让 Agent 创建插件为禁用并有提示`；`apps/server/test/workbench-market.isolation.test.ts` · `REQ-PLG-003 我的插件列出标题、状态、行与可用的安装范围` |
| AC4 | `apps/server/test/workbench-market.isolation.test.ts` · `REQ-PLG-002 目录按当前空间给出安装、已安装、有新版本与不兼容状态`；`apps/workbench/test/plugins/discover.test.tsx` · `REQ-CH-008 发现页搜索防抖并按状态显示按钮` |
| AC5 | `apps/workbench/test/plugins/detail.test.tsx` · AC5 列出的其余三个测试名；`apps/workbench/test/SafeMarkdown.test.tsx` · `REQ-CH-008 受限 Markdown 渲染不产生链接、图片、脚本或原始 HTML` |
| AC6 | `apps/server/test/workbench-market.isolation.test.ts` · `REQ-PLG-003 成员只能对自己按行停用，行须属于该插件的参考行`、`REQ-PLG-003 行停用读取失败即不启动实例`、`REQ-PLG-003 我的插件只列出本人的行停用`；`packages/core/test/row-disables.test.ts` 与 `packages/kernel-dsh/test/personal-layer.test.ts` · `REQ-PLG-003 生效的行停用只取插件行，方言拒绝基础行`；`packages/core/test/market-intake.test.ts` · `REQ-PLG-004 插件行与基础行同名即拒绝入库`；`packages/core/test/row-disables.test.ts` · `REQ-PLG-003 按行停用进入组合哈希并在核对中视为停用`、`REQ-KER-011 停用可执行归档的行在下次启动时重建，重新开启不重建`；`packages/kernel-dsh/test/tool-events.contract.test.ts` · `REQ-PLG-003 按行停用写入实例的最后一层 patch 后该行的工具消失`；`packages/db/test/row-disables.isolation.test.ts` · `REQ-PLG-003 按行停用记录跨租户不可见` |
| AC7 | `apps/server/test/workbench-market.isolation.test.ts` · `REQ-PLG-003 dryRun 与实际操作同授权、同影响且不写入`、`REQ-SES-010 立即重启应用自上次会话以来的插件变更（含行停用）`；`packages/core/test/runtime-pool.test.ts` · `REQ-SES-010 安装后繁忙时开会话、再卸载后立即重启：重启的组合不含该插件（规格 042 T013）`、`REQ-SES-010 会话开启时插件集回到运行中的组合即清除待生效组合（规格 042 T013）`、`REQ-PLG-004 立即重启重算组合时滤掉与内核版本不兼容的插件（规格 042 T013）`；`apps/workbench/test/plugins/install-dialog.test.tsx` · `REQ-CH-008 安装对话框只列出有权限的范围并事先提示历史会话影响`、`REQ-SES-010 立即重启后显示准备进度直到就绪` |
| AC8 | `packages/kernel-dsh/test/tool-events.contract.test.ts` · `REQ-CH-008 工具调用事件带方言判定的类别、skill 名与位置`、`REQ-CH-008 无插件时模型可见的工具恰为方言登记的内核自带工具（E4，三种组合策略）`；`packages/kernel-dsh/test/personal-layer.test.ts` · `REQ-CH-008 工具调用事件带类别、合格的 skill 名与清理后的位置`；`packages/core/test/tool-source.test.ts` · `REQ-CH-008 来源推定按内置、古灵、MCP 服务器、skill 与唯一候选的顺序`；`apps/workbench/test/Timeline.test.tsx` · `REQ-CH-008 个人实例会话的工具卡片显示来源与由实例报告` |
| AC9 | `apps/workbench/test/Timeline.test.tsx` · `REQ-CH-008 skill 调用显示为可展开的 Instructions 卡片并可在右侧打开 SKILL.md`、`REQ-PLG-001 子 agent 卡片说明不能使用数据工具` |
| AC10 | `apps/server/test/workbench-skills.isolation.test.ts` · `REQ-PLG-007 skill 内容只对会话本人可见，个人 skill 不读取正文`；`apps/runtime-host/test/wsops.test.ts` · `REQ-PLG-007 工作区 skill 正文只读且不跟随链接`；`apps/runtime-host/test/intake.test.ts` 与 `packages/core/test/market-intake.test.ts` · `REQ-PLG-007 入库记录 SKILL.md 正文并经敏感数据扫描`；`apps/workbench/test/SkillMenu.test.tsx` · `REQ-CH-008 键入斜杠列出可用 skill 并插入调用`；`packages/kernel-dsh/test/tool-events.contract.test.ts` · `REQ-PLG-001 行首 /skill 名由内核展开进第一个模型请求（E2，kernel review M2）`；`packages/db/test/row-disables.isolation.test.ts` · `REQ-PLG-007 下架（retired）条目的版本不返回正文，与平台分支一致（安全审查 L3）`；`apps/runtime-host/test/intake.test.ts` · `REQ-PLG-007 正文与清单中的名称来自同一次解析（安全审查 L4）`；`apps/server/test/personal-hosts-read-skill.test.ts` · `REQ-PLG-007 正常应答照常解析，超过上限的应答不解析即拒绝`；`apps/workbench/test/SafeMarkdown.test.tsx` · `REQ-CH-008 受限 Markdown 按 UTF-8 字节截断（安全审查 I2）` |
| AC11 | `apps/workbench/test/Timeline.test.tsx` 与 `e2e/browser/kernel-permission.spec.ts` · `REQ-APR-005 内核权限请求以卡片出现在对话中并可允许一次或拒绝` |
| AC12 | `apps/workbench/test/Timeline.test.tsx` · `REQ-CH-008 个人实例会话中内核事件标由实例报告，古灵事件不标`；`apps/workbench/test/layout.test.tsx` · `REQ-EGR-005 只限域内的会话在会话头常驻标记`；`apps/workbench/test/EvidencePanel.test.tsx` · `REQ-CH-008 数据证据只来自数据网关审计来源`、`REQ-CH-008 由实例报告的标注只取自事件，不依赖实例在运行（安全审查 M3）`；`apps/server/test/personal-capabilities.isolation.test.ts` · `REQ-EGR-005 实例停止后会话仍标为个人实例与只限域内（规格 042 安全审查 M3）` |
| AC13 | `apps/workbench/test/FilesPanel.test.tsx` · `REQ-CH-008 文件面板列出工具报告的路径并可导出工作区`；`apps/workbench/test/SettingsPage.test.tsx` · `REQ-SES-010 设置页列出本人个人实例并可立即重启` |
| AC14 | `e2e/browser/dsh-workbench.spec.ts` · `REQ-CH-008 浏览并安装插件、调用工具与 skill、停用一行、卸载` |

命令：`pnpm check`；`pnpm test:contract`（内核端口与方言改动）；`pnpm test:isolation`（新接口与新表：`apps/server/test/workbench-*`、`packages/db/test/row-disables*`）；`pnpm runtime-personal:image:check`（`wsops` 与入库脚本进入镜像）；`pnpm plugin-fixtures:build --check`；`pnpm stack:up && pnpm stack:smoke`（镜像与 server 变化）；`pnpm e2e`（含新 e2e 与扩展的 `kernel-permission.spec.ts`）。

## 实测（T001，实施前完成；脚本放 `.tmp/p042/t001/`）

以仓库内合成夹具（`host-tool`、`mcp-stdio`、`skills-md`、新 `wb-demo`）在本机 DSH 0.2.2-rc.1 / rc.2 的个人组合下经实验驱动（`experiments/src/acp-harness.ts`）与脚本化模型运行：

- **E1** ACP `tool_call` / `tool_call_update` 对 Host 工具、MCP 工具、skill 工具、子 agent 工具与文件工具给出的 `title`、`kind`、`rawInput`、`locations`、`_meta`：确定方言的 `toolCategory`、`skillNameOf`、`locationsOf`；记录是否有任何字段标识插件或行（有则第 3.4 节以它为第 0 步，仍标"由实例报告"）。
- **E2** `session/prompt` 文本行首的 `/名称` 是否使 DSH 加载该 skill（第 3.6 节两种形式择一）。
- **E3** `--dump-config` 中 MCP 行的行 id 与 MCP 服务器名（工具名前缀）的关系：若可由参考行确定服务器名所属归档，第 3.4 节第 4 步启用，否则跳过。
- **E4** 三种能力策略下（无插件）模型请求中的内置工具名清单 → 方言 `builtinToolNames`。
- **E5** `wb-demo` 以最后一层 `--patch` 停用 `fx-wb-tool` 后：`wb_echo` 消失、`wb-notes` 仍在 `<available_skills>`（复核 PX-E8 于新夹具）。

结论写入本节；E1 / E2 / E3 不成立的分支按本设计已写明的回退执行，不需要重新评审；其他偏离记入修订记录并重新评审。

**结论（2026-11-19，DSH 0.2.2-rc.1 本机，脚本 `.tmp/p042/t001/probe.ts`，报告 `report-0.2.2-rc.1.json`、`e2-0.2.2-rc.1.json`）**：

- **E1**：所有工具的 `tool_call` 都是 `kind: "other"`，只有 `toolCallId`、`title`（即工具名：`wb_echo`、`mcp__fxstdio__fixture_add`、`skill`、`read`、`subagent`）、`status` 与 `rawInput`；**没有 `locations`、没有 `_meta`、没有任何标识插件或行的字段**。skill 调用为 `title: "skill"`、`rawInput.name`；子 agent 为 `subagent`（另有 `subagent_fork`），输出"started subagent <id>"。skill 调用的输出是 `<skill_content name=…>` 块（含 `skill_instructions`）。据此方言：`toolCategory` 按工具名（`skill` → skill；`subagent` / `subagent_fork` → subagent；其他 → other），`skillNameOf` 取 `rawInput.name`，`locationsOf` 取文件工具（`read`、`write`、`edit`、`read_image`）`rawInput.file_path` 与 `glob` / `grep` 的 `path`（ACP 不报告位置）。第 3.4 节没有第 0 步。
- **E2**：**成立**——在新会话中发送以 `/wb-notes` 开头的提示，DSH 在第一个模型请求中就把该 skill 展开为 `<skill_content name="wb-notes">`（正文在内），不经 `skill` 工具。因此 `/` 菜单插入 `/名称 `、server 原样转发，**不需要** `skillInvocationHint`（方言不设该字段，第 3.6 节第二种形式不实施）。用户以 `/名称` 调用时没有 `tool.call`：工作台把用户消息开头的 `/名称` 显示为可点击的 skill 标记（打开右侧 skill 面板）；模型经 `skill` 工具的调用显示为 Instructions 卡片。
- **E3**：MCP 行 id（`fx-mcp-stdio`）与服务器名（`fxstdio`，在行的 `config.serverName` 中）不同，参考行（`KernelRow`）不含配置——**不能**由参考行确定服务器名所属归档，第 3.4 节第 4 步不实施，MCP 工具按第 5 步的候选规则推定。
- **E4**：无插件时模型可见工具：`baseline` 只有 `todo_write`；`personal`：`bash`、`create_goal`、`edit`、`get_goal`、`glob`、`grep`、`interrupt_agent`、`job_kill`、`job_list`、`job_output`、`list_agents`、`pwsh`、`read`、`read_image`、`send_message`、`skill`、`subagent`、`subagent_fork`、`todo_write`、`update_goal`、`workflow`、`working_directory`、`write`；`personal-no-local-tools` 为其中去掉 9 行本地工具后的 10 个。存在 MCP 服务器时 DSH 另加 `list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`（同样算内置）。rc.2 本机没有安装与镜像，**未实测**：方言 rc.2 暂用 rc.1 的清单，随 `kernel:check` 复核（与 kernel-surface 中其他 rc.2 未实测项相同；推定只用于展示）。
- **E5**：**成立**——个人组合以 `memberDisabledRows: ['fx-wb-tool']` 启动后 `wb_echo` 不再提供，`wb-notes` 仍在 skill 目录中。

## 修订记录

- 2026-11-19 初稿（draft）。
- 2026-11-19 按文档审查（M1–M3、L1–L8）与安全审查（M1–M7、L1–L7、提示）修订：`me/plugins` 的 `overridden` / `disabled` 卡片字段与 `disabledPlugins`、停用的安装为 `installed`；`skill_bodies` 单独列与定义者函数 `market_skill_body`、敏感命中丢弃、1 MiB 预算、撤回不返回与清理路径；设置页开关由 `capabilityPolicy` 与 `installScopes` 推出；edge 检查只针对主监听、SSO 监听按允许清单；`read-skill` 未找到 404、宿主忙 429、按成员限速与缓存、宿主名额上限、前言名称匹配、`/roots` 只在 `index-skills`、`cwd` 检查与 TOCTOU 说明、宿主响应严格校验、审计 `workspace.skill-read`；`get()` 授权；行停用成员级跨空间、`affectedInstances` 与审计 `spaceId` 的含义、咨询锁、生效行停用排除基础行与方言抛错、入库拒绝同名行、读取失败即不启动；`dryRun` 字面值与客户端核对；"古灵工具"须有 PEP 记录；`DataEvidence` 运行时品牌；Markdown 解析线性时间与不可见字符；DELETE 安装的 `dryRun` 响应与 `disabledRows` 上限。批准（autonomous, 2026-11-19）。
- 2026-11-19 实施偏离（实施代理记录，T013 审查时一并评审）：
  - **会话 `instanceClass` / `domainOnly`**：规格 039 起 schema 有这两个字段但 server 从未填写，实施时补填（第 3.3 节）；T013 起取自持久化数据（安全审查 M3，见下）。
  - **`RuntimePool.refreshPersonalComposition`**：成员"立即重启"先重算组合（第 3.3 节"立即重启应用变更"），原设计没有这一步，e2e 暴露运行中实例只在新建会话时重算。
  - **e2e 专用成员 `e2e-wb`**：`dsh-workbench.spec.ts` 不再使用 `e2e-doctor`，避免插件变更使其他用例共用的个人实例带新组合重启（全局准备新建并加入空间）。
  - **`/` 菜单自写列表**：不用 `Suggestion`（基于 Cascader，在 jsdom 中不稳定；第 2 节表格已改）。
  - **`dryRun` 为字符串枚举**：查询参数类型为 `'true' | 'false'`，避免布尔强制转换把 `1` 当作 `true`（第 3.8 节）。
  - **`market_skill_body(p_sha, p_name)`**：去掉 `p_member` 与 `p_version_id`（第 3.5 节写明理由）。
  - **目录 403 与 skill 内容 404**：不能进入的空间在目录接口（`spaceId`）按既有空间接口返回 403；skill 内容接口对离开空间的本人返回 404（安全审查 M1，与会话接口一致）。
  - **镜像检查没有 `read-skill` 项**：镜像检查没有工作区操作的现成装置；`read-skill` 的 OCI 挂载与形状由启动器单测锁定，`wsops` 行为由单测锁定（T007 / T012）。
  - **"古灵工具"的 PEP 确认放在工作台**：PEP 决定晚于 `tool.call` 到达，确认在时间线归并中做（第 3.4 节）。
  - **`ApprovalCard` 复用**：不新建 `PermissionCard`（第 2 节表格已改）。
  - **`DryRunResult` 在 `oneOf` 中排第一**：响应序列化按第一个匹配的模式，`DryRunResult` 在前才不会被实际结果的模式吞掉 `dryRun` 字段。
  - **契约测试位置**：按行停用的真实 DSH 用例在 `tool-events.contract.test.ts` 中，没有单独的 `row-disable.contract.test.ts`（验证方式表已改）。
- 2026-11-19 按 T013 三项审查修订（实施）：
  - 安全 + 内核（重启路径）：新建会话与立即重启共用一处归一化（兼容过滤 → `assertPluginsSupported` → 行停用 → 哈希），重启时同样重算 `capabilityPolicy` / `localTools`；重算结果等于运行中组合时清除过期的待生效组合（内存、实例记录与 `setPendingComposition(…, false)`），新建会话同样处理；新增单元测试（安装 → 繁忙时开会话 → 卸载 → 立即重启后组合不含该插件；重启时滤掉不兼容插件；回到运行中组合即清除待生效）。
  - 安全 M3：会话的实例类别与只限域内取自实例行与会话事件，实例停止后仍显示；证据面板以 `reportedBy` 为准；新增 server 隔离测试与工作台单测。
  - 内核 M2：E2 记为方言字段 `tools.slashSkillInvocation`（写明回退）并加真实 DSH 契约用例；L1 rc.2 Team 模式工具未登记的处理写入方言注释与 kernel-surface #24；L2 E4 契约用例按三种策略断言无插件时的工具集；L3 kernel-surface #20 / #22 / 变更记录与本设计的测试文件名；L4 基础行拒绝为 `KernelError('invalid-profile')`；L5 古灵挂载名共享常量、来源推定只用该会话自己的 skill 清单。
  - 安全 Low：L1 撤回用例以成员 a 自己的会话查询；L2 工具标题 / 名称去除双向与零宽字符并截到 256、端口模式加 `.max(256)`；L3 租户分支要求条目 `active`（与平台分支、有效插件集一致）；L4 入库正文与名称复用分类器的同一次解析（`skillEntries`）；L5 `read-skill` 宿主应答超过 256 KiB 不解析即拒绝；I2 受限 Markdown 按 UTF-8 字节截断。
  - 文档：AC2 / AC11 测试名；规格中"撤回不返回"改为只针对安全撤回；`market_skill_body` 签名；`internal.yaml` 重启接口说明与 503；rejectCode 说明加 `row-collides-base`。
