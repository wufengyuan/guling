---
status: approved (autonomous, 2026-11-19)
spec: 043-plugin-authoring
adrs: [ADR-0045, ADR-0044, ADR-0047, ADR-0043, ADR-0029, ADR-0016, ADR-0020]
---

# 对话内创作与发布 设计

## 方案

### 1. 总览

```
工作台"让 Agent 创建插件" → POST /api/authoring/sessions
  └─ RuntimePool.acquireAuthoring（键 ['authoring',T,M,S]，池 authoring → 宿主类别 personal-nonprod，不回退）
       有效插件集 = InstallPluginSet（− data 类别 − 需要批准构建的归档）∪ 当前试用行（authoring_trials，resolve 时复核）
       9.2 准备流水线（准备视图 vk=prep：已安装 / 试用行授权的草稿与审核项；从不构建）→ verify（草稿观察行四条件）→ 启动
  runtime-dsh-pn1（kernel-pn1）: 实例 up/ = model, dp, pkg（作者视图 vk=author = 已发布可见 ∪ 本人 pending-review）
运行中：
  agent 写 /ws/<dir>（本地工具）；pnpm 经 pkg 中继取作者视图中的依赖（REQ-EGR-005 第 1 条）
  DSH plugin_manager <任一动作> ──request_permission──> permissionRule(authoring)
        → 对 DSH 一律 reject；本地目录安装另发会话事件 authoring.trial-requested { requestId, path }（卡片"试用"）
        （安全前提：profile 逐项只读，任何动作都不改变重启后的行清单）
  作者点"试用" → POST /api/authoring/sessions/{id}/trials { path, requestId }
        1. 宿主 authoring-pack：打包沙箱（/ws ro,nosuid,nodev,noexec + 作者视图 pkg 中继，无凭据）→ stdout 归档
        2. server：SHA-256；字节只在内存 / tmpfs（≤ 64 MiB，每实例一个任务）；草稿行只有元数据（packing → scanning）
        3. 入库宿主 intake-scan（无网络，流式输入）→ 报告 → server 复核（同规格 041 4.4）
        4. decideDraft：根包敏感 / 登记格式 / 依赖命中只认已发布或本人无未决决定的待审 / 可追溯 / 任何安装脚本 / 包名冲突与保留名
        5. ready → 同一事务写分块 + 试用行 → 组合待生效 → 空闲（或"立即重启"）→ 准备 → 启动
           rejected → 只留原因码、占位命中与杂凑；内存字节丢弃
  作者点"提交到市场" → POST /api/authoring/submissions → 同 1–4 → MarketService.submitAuthoredVersion
        → market_versions(origin=authoring, checking) → 规格 041 入库 → pending-review
  审核人 POST /api/authoring/review-trials → 审核人创作实例的试用行 origin=review（准备代按组合计算审核污染）→ 只经准备视图进入 → 批准 → published
  另一成员：规格 041 安装 → 个人实例中可用
```

复用（宪章第 5 条）：

- **宿主**：非生产个人宿主是同一个个人宿主镜像以 `HOST_CLASS=personal-nonprod` 运行（启动器、中继、`PersonalLaunch`、按租户固定、监督容器全部沿用规格 039 / 040）；不新增镜像。
- **准备**：9.2 的准备流水线、包源准备视图、"取得的包"可追溯与启动前复核原样使用，只扩展实例类别与可见性函数；创作实例的代不进入批准构建分支。
- **扫描**：草稿扫描就是规格 041 的 `intake-scan` 操作与 server 复核（输入改为从 server 内存流式提供）；判定是一个新的纯函数 `decideDraft`，内部复用 `decideSensitive` 的归属逻辑。
- **打包**：`tools/plugin-archive` 的 `packDir`、`checkDependencySpecs`、`satisfies`、`closure`、`archiveBytes` 与 `packFromRegistry` 的闭包解析移到 `packages/core/src/dsh-plugins/archive-build.ts`（纯 Node、无依赖），`tools/plugin-archive` 改为导入它；沙箱根中的 `pack-draft.ts` 以副本形式使用（同 `intake.ts` 使用 `/opt/guling/core/` 的做法）。
- **市场**：提交后完全是规格 041 的版本；只加提交路径、条目归属与审核人指派的作者分支。
- **工作台**：规格 042 的插件页、右侧栏与卡片组件。

### 2. 核心领域（`packages/core`）

#### 2.1 实例类别、路由与组合

- `personal-instances.ts`：
  - `InstanceClass` 加 `'authoring'`；`authoringRouteKey(tenantId, memberId, spaceId)` = SHA-256(`['authoring', T, M, S]`)。
  - `personalLevelCap(purposeMax, cls)`：`personal` 与 `authoring` 都取 `min(purposeMax, L2)`。
  - `compositionOf` 的 `capabilityPolicy` 加 `'authoring'`；组合 JSON 另加 `trials: [{ trialId, sha256, origin }]`（排序）；`domainOnly` 对创作实例恒为 `true`。
  - `allowedExecutorReturnModes('authoring')` 已只返回方式 C（规格 039），本规格把创作会话接入同一策略。
- `runtime-pool.ts`：
  - `InstancePool` 加 `'authoring'`；`hostClassOf('authoring') = 'personal-nonprod'`；`classOfRecord` 对 `instanceClass === 'authoring'` 返回 `personal-nonprod`。不同类别之间不回退。
  - `acquireAuthoring({ tenantId, memberId, spaceId, kernelVersion, profile })`：与 `acquirePersonal` 同一锁与放置逻辑（租户行锁、同键查找、保留数据的 `stopped` 行、名额、宿主容量锁），名额函数改为 `authoring_instance_counts`，宿主候选只取 `personal-nonprod` 宿主；组合中 `capabilityPolicy = 'authoring'`、`domainOnly = true`。内核版本的 `authoringComposition` 为假即 503 `authoring-unavailable`。
  - 空间"本地工具"关闭：`acquireAuthoring` 409 `authoring-needs-local-tools`；运行中的创作实例在组合重算时标 `pending_stop`，空闲后停止、会话标中断（事件 `authoring.closed { reason: 'local-tools-off' }`）。
  - `refreshAuthoringComposition(instanceId)`：试用行变化或审核状态变化（`MarketService` 的决定、改派、撤回回调）时立即排队重算组合（L4）。
  - `resetAuthoring(instanceId)`：实例停止后宿主 `rebuild` + 工作区 `quarantine`（规格 040 的同一组操作），重建原因 `member-reset`（豁免条件 6）。
- `dsh-plugins/effective-set.ts`：`AuthoringPluginSet implements EffectivePluginSetSource`：
  - `resolve` = `InstallPluginSet.resolve(...)` 去掉 `kind = 'data'` 的项、去掉任何包 `hasInstallScript` 的项（标 `excluded: 'build-required'` 供界面显示）∪ 该实例当前的 `authoring_trials` 行；每次 `resolve` 复核每个试用行（`review` 项须 `market_review_trial_admissible` 仍为真，草稿须 `ready` 且所有者 = 实例成员），不再满足的行删除并记审计 `authoring.trial-removed { reason }`。同一根包名时试用项优先，被覆盖的安装记入 `overridden`。
  - `PluginArchiveRef` 加 `origin: 'install' | 'draft' | 'review'` 与 `trialId?`；草稿的 `executableStatic = true`、`referenceRows = {}`、`rootName`、`packageNames[]`。

#### 2.2 准备、核对与重建（`dsh-plugins/preparation.ts`、`pipeline.ts`）

- `checkServed(served, set, builds, { instanceClass })`：`authoring` 时取得的包中有任何安装脚本即 `authoring-build-unsupported`（不读批准记录，不返回 `builds`）；流水线对 `authoring` 实例从不调用宿主 `build`（协调者决定 5）。
- `expectedRows(dialectBase, plugins, kernelVersion, composition)`：`origin = 'draft'` 的归档不提供参考行；其余同规格 040 / 041 / 042。
- `compareRows(actual, expected, drafts, mandatoryDisabled)`：对实际行逐条：
  1. `(id, bundle, enabled)` 在期望中 → 照常比较；
  2. 否则若 `bundle` 恰为某个草稿的**根包名**、`id` 不在期望 id 集合中、同一 `id` 在实际行中只出现一次（没有第二个归属）、且（`id` 不匹配 `mandatoryDisabled` 的任何模式或该行为禁用）→ 作为该草稿的观察行；
  3. 其余 → 失败 `draft-row-rejected`（计数与杂凑，不写行内容）。
  期望中缺失的行照常失败。`mandatoryDisabled` 取自方言（联网、DeepSeek 官方外联、插件市场组合包、`tool-cordis` 的行 id 模式）。
- `needsRebuild(prev, next, reasons, ctx)`，`ctx = { instanceClass, memberId, trialRows, marketShas, securityShas, reviewTainted }`：对每个离开的可执行归档（粘滞值），**仅当全部满足时豁免**：
  1. 它在 `prev` 中来自 `origin = 'draft'` 的试用行，且该行的草稿所有者 = `memberId`；其杂凑不在 `marketShas`（任何租户市场版本、平台版本或审核项的归档杂凑）中；
  2. 离开原因不在安全类集合中（撤回清单命中、安全撤回、包决定撤销、`archive-inadmissible`，即 `securityShas` 与 `reasons`）；
  3. `reviewTainted` 为假。`review_tainted` 只在准备记录上、由流水线在写准备记录时按组合计算：`tainted(代) = 该代含任何 origin = 'review' 的项 ∨（tainted(上一代) ∧ 两代之间没有重建）`；从不取自接口、试用行或其他来源（只有这一个来源）。因此审核项仍在时的重建（含重置）之后的代仍被污染；
  4. `instanceClass === 'authoring'`。
  其他离开照常触发重建；`verify-failed`、`mount-type-mismatch`、`draft-row-rejected` 照常重建。
- 启动前复核（`market_generation_admissible`）对创作实例按第 6 节的可见性；崩溃恢复同样复核（规格 041 文档 H1）。

#### 2.3 权限规则（`kernel-permissions.ts`）

- `permissionRule(instanceClass, request, tools)`：
  - `authoring`：工具名在 `tools.pluginManager` 中 → 一律对 DSH `reject`；再以方言 `tools.parseInstallTarget(input)` 得到 `{ kind: 'local-dir', path, base } | { kind: 'other', reason: 'not-local-dir' | 'unparseable' }`；`local-dir` 时 `resolveWorkspacePath(base, path)`（`base` 为 E1 记录的基准：会话 cwd 或工作区根）合法 → 附 `trialRequest`；不合法 → `reason: 'outside-workspace' | 'path-invalid'`。原因枚举封闭、中性，不含输入内容。其他工具同 `personal` 分支。
  - `personal`：不变（`plugin_manager` 一律拒绝）。
- `KernelPermissionService.handle` 收到 `trialRequest` 时：对 DSH 返回 `reject`；在内存中登记 `requestId → { sessionId, path, expiresAt = now + 10 min }`（每会话 ≤ 16 个）；追加会话事件 `authoring.trial-requested`；审计 `kernel.permission-decided`（`by: rule:plugin-manager-trial`）。
- `resolveWorkspacePath`：纯字符串运算，不访问文件系统；规范化为工作区相对路径；拒绝 `..` 段、空段、NUL、C0 / C1 控制字符、双向控制（U+202A–202E、U+2066–2069）与零宽字符（U+200B–200F、U+FEFF）、单段 > 255 字节、深度 > 32、结果不在 `/ws` 下。

#### 2.4 草稿判定与服务（`packages/core/src/authoring/`，不依赖 `@deepseek-ai/*` 与 `kernel-dsh`）

- `draft-decision.ts`：`decideDraft(report, ctx) → { outcome: 'ready' | 'rejected', codes[], findings[] }`，`ctx = { acceptedDependencyTriples, viewTriples, servedPackages, reservedNames, collisionNames }`：
  1. 规格 041 的结构类原因码（解包、锁文件一致、依赖说明、包名 / 基名、闭包）原样拒绝；
  2. `rootOf(report)`（`manifest.root`）；根包任何敏感命中 → `sensitive-root`；任何包的登记格式命中 → `sensitive-registered-format`；
  3. 每个依赖包的三元组须 ∈ `viewTriples`（打包时作者视图中全部归档的包三元组）且（名、版本）∈ `servedPackages`，否则 `pack-untraceable`；依赖包的其他命中只在三元组 ∈ `acceptedDependencyTriples` 时接受——即属于**已发布 / 撤回**的可见归档，或作者本人**没有未决包决定请求**的 `pending-review` 归档——否则 `sensitive-dependency-unverifiable`；
  4. 任何包 `hasInstallScript` → `draft-install-script`；
  5. 任何包名（小写比较）∈ `collisionNames`（基础组合包与古灵 patch 层的组合包名、该实例有效集中其他归档的全部包名，依赖三元组相同者除外）→ `draft-name-collision`；根包名（小写）∈ `reservedNames`（平台市场条目的根包名、基础组合包名）→ `draft-name-reserved`；
  6. `findings` 只含（包序号、位置、规则、次数），路径命中为占位。
- `paths.ts`：`resolveWorkspacePath`（2.3）。
- `authoring-service.ts`：`AuthoringService`：
  - `createSession(p, spaceId)`：核对空间成员资格与"本地工具"；经 `SessionService.create` 建会话（`sessionKind: 'authoring'`、`purpose = space.defaultPurpose`、`pool: 'authoring'`）；审计 `authoring.session-created`。
  - `requestTrial(p, sessionId, { path, requestId? })` / `submit(p, input)`：`owned(p, sessionId)` 核对（否则 404）；路径经 `resolveWorkspacePath`；`requestId` 核对；插入草稿元数据行（`packing`）→ `AuthoringHost.pack()` 返回的字节**只保存在 `DraftByteBuffer`**（进程内存或 server 的 tmpfs，≤ 64 MiB；每创作实例同时一个任务、每 server 同时 ≤ `AUTHORING_SCAN_CONCURRENCY` 个，超出 429 `authoring-busy`）→ `scanning` → `DraftScanner.scan(stream)` → server 复核 → `decideDraft`：
    - `ready`：一个事务中写分块、更新草稿行（`packages`、`skills`、`hints`）与（试用时）试用行；之后丢弃缓冲；
    - `rejected`：更新草稿行只含原因码、占位命中与杂凑（`packages`、`skills`、`hints`、`observed_rows` 为空），丢弃缓冲；
    - 名称与清单（`root_name`、`root_version`、`source_path`、`details`）写库与发事件前经 `sensitiveFindings` 与登记格式检测，命中以占位代替。
    打包与扫描在后台任务中进行，接口返回 202 与草稿 id；进度经会话事件 `authoring.draft-updated` 推送。server 重启时进行中的草稿由对账标 `rejected: pack-interrupted`。
  - 每成员每小时 ≤ `AUTHORING_PACKS_PER_HOUR`（缺省 30）次打包。
  - `reviewTrial(p, spaceId, versionId)`：`market_review_trial_admissible` 为真且版本没有任何 `hasInstallScript` 的包（否则 409 `review-trial-build-required`）；写试用行（审核污染只由下一次准备按组合计算，不在此处标记）。
  - `onMembershipRemoved(tenantId, memberId, spaceId)`、`onTenantOffboarded(tenantId)`、保留期到期：关闭会话、停止实例、宿主删除该实例的 `DSH_HOME` 与 HOME（`rebuild` 后不再启动；实例行标 `data_retained = false`）、删除试用行与草稿（豁免条件 5）。
  - `reset(p, sessionId)`：会话须为创作会话且属于 `p`（否则 404）；二次确认参数；该实例有打包、扫描或准备在进行即 409 `state-conflict`；每成员每小时 ≤ `AUTHORING_RESETS_PER_HOUR`（缺省 6，429 `rate-limited`）；调用 `RuntimePool.resetAuthoring`；试用集保留，下一代从空重新准备，`review_tainted` 照常按组合计算；审计 `authoring.reset`。
  - **保护性动作**（停止、删除字节与行、移除试用行、关闭会话、删除 `DSH_HOME` / HOME）在审计失败时照常执行，审计进入重试队列并告警；授予性动作审计失败即不生效（L7）。
  - **对账**（每 10 分钟，L8）：试用行可试用性、无引用的分块、已离开空间或已停用成员的创作实例与草稿、`packing` / `scanning` 超过 `AUTHORING_PACK_TIMEOUT_MS × 3` 的草稿；修正并告警 `authoring.reconciled`。
  - 草稿清理定时任务（每小时）：数量上限、保留期、被拒草稿元数据 7 天。
  - `ports.ts`：`AuthoringHost { pack(instance, dir) → { bytes, served[] } | { code, items[] } }`、`DraftScanner { scan(stream) → report }`（复用入库宿主客户端的 `scan`）、`DraftRepository`（成员事务）。
- `market/market-service.ts`：
  - `submitAuthoredVersion(p, draft, entry, reviewer)`：不要求租户管理员；每成员非终态的创作提交 ≤ `AUTHORING_OPEN_SUBMISSIONS_MAX`（缺省 5，429 `submission-quota`）；在 `PgDraftRepository.inMember(p.tenantId, p.memberId)` 事务中（其中的市场仓储以 `withTenant` 加入同一事务）：读取草稿与分块，**重新拼接后核对分块数、SHA-256 与字节数与草稿行一致**（不一致即 500 并告警，不插入）；按根包名找条目——没有即新建（`author_member_id = p.memberId`）；有且 `author_member_id = p.memberId` 即复用；否则 409 `entry-owned-by-other`；条目文本经敏感数据检测；把草稿分块复制为 `market_archive_chunks`（同杂凑已存在即复用）；插入版本（`origin = 'authoring'`、`source_draft_id`、`submitted_by = p.memberId`）；`market_assign_reviewer(p.memberId, 版本, 审核人)`——`reviewer = 'platform-fallback'` 时由函数从在职、非作者的平台管理员中选一人（轮转），不向调用者返回其身份；本租户存在合格的非作者租户管理员时函数拒绝兜底；审计 `market.version-submitted`（`origin: 'authoring'`）。
  - `reviewerCandidates(p, spaceId)`：本租户在职租户管理员中不是 `p` 的（id 与显示名）；为空时只返回一个不透明候选 `{ candidateId: 'platform-fallback', displayName: '平台审核（兜底）', fallback: true }`（L6）。
  - `authorVersions(p)`、`authorVersion(p, versionId)`：只返回 `submitted_by = p.memberId` 且 `origin = 'authoring'` 的版本（元数据 + 规格 041 对提交者可见的内容摘要）；兜底审核的版本 `reviewerName` 固定为"平台审核（兜底）"、`reviewerFallback: true`，从不返回平台管理员的身份。
  - 决定、改派、撤回后回调 `RuntimePool.refreshAuthoringComposition` 处理受影响的 `review` 试用行（L4）。
- `sessions.ts`：会话行 `session_kind`；`SessionService.create` 接受 `sessionKind`（只由 `AuthoringService` 传入）；会话列表与详情返回 `kind`；普通建会话接口带创作参数即 400。
- `tool-bus.ts` / PDP（数据平面）：以 `auth_tool_context.instance_class`（数据库）为准：`authoring` 时——
  - 可见工具 = `AUTHORING_GULING_TOOLS`（常量，`['ask_user']`）∪ 允许清单中仍满足规则的项；
  - 允许清单每项为 `{ entryId, tool }`（连接器或插件条目 id + 工具名），**每次** `tools/list` 与 `tools/call` 按当时的工具声明判定：声明了 `identifiers`、`handleParams` 或写操作即不可用；
  - `levelCap = min(用途规则, L2)`；写工具 `tool.write-skipped-trial`（复用规格 038 的试跑分支，条件由"实例为试跑"扩为"实例为试跑或创作"）；句柄显示接口对创作会话 403；
  - 会话行 `session_kind` 与实例类别不一致即拒绝并告警（被数据库约束阻止，属于纵深防御）。
- `console.ts`：`SpaceConfig.authoringToolAllowlist: { entryId: string; tool: string }[]`（缺省 `[]`，≤ 64 项）；保存时核对每项存在于本空间可达的工具中且不声明标识、`handleParams` 或写操作（400 `authoring-tool-invalid`）；租户设置 `authoringInstancesMax`（缺省 2，0–50，0 即本租户不提供创作）。

### 3. 内核端口与方言（`packages/kernel-port`、`packages/kernel-dsh`）

- **能力**：`KernelCapabilities.authoringComposition: boolean`；为真须同时有 `personalComposition`、`permissionForwarding`、`profilePreparation !== 'none'`、`externalProfileDir !== 'none'`（适配器构造时断言，不满足即抛错）。**0.2.2-rc.1 为真；0.2.2-rc.2 为假**，直到 `pnpm kernel:check 0.2.2-rc.2` 通过创作契约测试后由方言改为真（协调者决定 6）。
- `CompositionPolicy` 加 `'authoring'`；方言 `authoringLayer(profile, composition)` 给出**完整**的行配置：个人行 `disabled: false`、`tool-plugin-manager` `disabled: false`、个人禁用行 `disabled: true`、Creator skill 的 `customSkillDirs`（目录只在方言中）、`memberDisabledRows`；`baseRows('authoring')`；`mandatoryDisabledRowPatterns`（2.2）。Creator skill 名为方言常量 `CREATOR_SKILLS`。
- `permissionTools`：`builtinNames['authoring']` 含 `plugin_manager`；`parseInstallTarget(input)` **只在** `authoringComposition` 为真时存在；全部 `plugin_manager` 动作的形状（E1）写在方言中。
- **注册表指向**（内核 L1）：适配器方法 `authoringEnv(registryUrl): Record<string, string>`（kernel-port 中不出现 pnpm 字样），方言给出具体变量（预期为 `pnpm_config_registry`，pnpm 12 不读 npmrc 的 `registry` 与 `npm_config_*`，E2 确认）；启动器的创作实例环境允许清单由启动策略从方言生成，`runtime-images.test.ts` 锁定。
- **打包形状**（内核 M4）：`dsh.bundle` 等标记键名经方言给出的 `PACK_SHAPE`（同 `WSOPS_SHAPE`）传给 `pack-draft.ts` 与 `wsops.ts index-plugins`，`runtime-images.test.ts` 锁定；kernel-surface #22 的升级复核扩展到 `archive-build.ts`、`pack-draft.ts`、`index-plugins`。
- **docs-gate**（内核 M5）：新增检查——`customSkillDirs`、`install_bundle`、`plugin_manager`、`CREATOR_SKILLS` 中的四个 skill 名、`pnpm_config_registry` / `npm_config_registry` 只出现在 `packages/kernel-dsh/src/dialects/` 中（测试与文档除外）。
- `kernel:check`：断言创作组合的 `--dump-config` 行清单、四个 Creator skill 出现在 `<available_skills>` 中、`plugin_manager` 动作形状与 E1 一致、草稿行归属形态与 E4 一致、注册表指向生效。
- 假内核同步：`authoringComposition`、`authoringLayer`、`parseInstallTarget`。

### 4. 非生产个人宿主（`apps/runtime-host`，`HOST_CLASS=personal-nonprod`）

- 与 `HOST_CLASS=personal` 相同的进程结构（宿主进程 uid 10010 + 启动器 uid 0）；`/healthz` 报告 `class: 'personal-nonprod'`，server 核对宿主清单 `personal-hosts.json` 中的 `class`。
- **类别绑定**（内核 L6）：`PersonalLaunch` 加 `instanceClass: 'personal' | 'authoring'`（必填）；宿主只接受与自身类别一致的值（`personal` 宿主 ↔ `personal`，`personal-nonprod` ↔ `authoring`），且 `capabilityPolicy` 与实例类别一致（`authoring` ↔ `authoring`），否则 400 `launch-invalid`。启动器记录每个实例的类别，后续操作（`prepare`、`verify`、`workspace`、`authoring-pack`、`build`）按记录核对：`authoring` 实例的 `build` 一律拒绝。
- **实例上游**：`authoring` 实例的 `up/` 有 `model.sock`、`dp.sock`、`pkg.sock`；转发器在 `127.0.0.1:18082` 转发 `pkg`。中继对实例 `pkg` 请求附加 `vk: 'author'`、不带 `vw` / `gen`；对准备沙箱的 `pkg` 请求照旧带 `vk: 'prep'`、`vw`、`gen`。
- **注册表指向**：实例环境加入 `authoringEnv('http://127.0.0.1:18082/')` 的变量（启动器按允许清单核对）。未生效或被改写时 pnpm 只会连向不存在的地址并失败（只有中继网络），不影响安全。
- **启动器新操作**（固定形式，多余字段即拒绝）：

  | `op` | 参数 | 前提 | 行为 |
  |---|---|---|---|
  | `authoring-pack` | `id`、`dir`（工作区相对路径，按 `resolveWorkspacePath` 同规则复核）、`limits { files, bytes }` | 实例类别 `authoring`；每实例同时 ≤ 1 个；与工作区操作共用每宿主 ≤ 2 个的名额 | 打包 OCI：`/ws` ← `data/ws`，挂载选项 `ro,nosuid,nodev,noexec`（共享挂载）；`/run/up` ← 新建 `upk/`（只有 `pkg.sock`，宿主进程为本次打包开中继，标注 `vk: 'author'`）；无 `DSH_HOME` / HOME / `agents-home` / presets / `in/`；不注入凭据；环境只有 `PACK_SHAPE`；768 MiB / 128 pids / 1 核；`AUTHORING_PACK_TIMEOUT_MS` 到时 `runsc kill` + `delete`；运行 `/opt/guling/pack-draft.ts <dir>`；stdout 上限 64 MiB（归档）+ 固定格式的结尾行；返回退出状态、归档字节流（宿主不落盘，直接转发给 server）、本次中继记录的取得的包（宿主侧事实） |
  | `workspace`（扩展） | `op: 'index-plugins'`、`cwd?` | 同规格 040 | 工作区沙箱**只**以 `ro,nosuid,nodev,noexec` 挂载 `/ws`（不挂 `/roots/dsh-home`、`/roots/agents-home` 与 presets，内核 L4）；`wsops.ts index-plugins`：深度 ≤ 4，`openat` + `O_NOFOLLOW` 进入，找 `package.json` 为普通文件、链接数 = 1、≤ 64 KiB、含方言形状给出的标记键的目录，只读取 `name`、`version`；≤ 100 项；server 返回前对路径、名称与版本做敏感数据检测，命中即为占位；跳过链接、硬链接与特殊文件并计数；输出 JSON |

- `sandbox/pack-draft.ts`（新，规格 AC7 的全部规则）：
  1. 从 `/ws` 起以 `openat(dirfd, seg, O_RDONLY | O_NOFOLLOW | O_DIRECTORY)` 逐段进入，每段 `fstat` 核对为目录（Node 以 `fs.openSync` 的 `O_NOFOLLOW` 加 `fstatSync` 实现；遍历中以已打开的目录描述符的 `/proc/self/fd/<n>` 路径为基准，不重新解析上级路径）；
  2. `package.json`：`O_NOFOLLOW` 打开、`fstat` 为普通文件、`nlink = 1`、≤ 64 KiB；无原型对象解析，拒绝 `__proto__` / `constructor` / `prototype` 键；名、精确版本、标记键存在；
  3. 收录：`files` 字段（只接受目录名与文件名、可带结尾 `/`；含 `*`、`?`、`[`、`!` 即 `pack-files-unsupported`）或缺省全部；排除 `node_modules/`、`.git/`、`.guling-quarantine-*`（小写比较）；显式栈迭代、深度 ≤ 32、≤ 5 000 个文件、≤ 16 MiB；每个文件 `O_NOFOLLOW` 打开后 `fstat` 核对普通文件、`nlink = 1`；链接、硬链接、特殊文件 → `pack-special-file`；路径段不合规（含双向控制与零宽字符）→ `pack-path-invalid`；禁止的文件名（小写比较）与文件头（zip、gzip、bzip2、xz、zstd、7z、rar、`%PDF`、OLE `D0 CF 11 E0`、偏移 128 处的 DICOM `DICM`）→ `pack-forbidden-file`；`package.json`、`README.md`、`LICENSE` 总是收录；
  4. 以 `archive-build.ts` 的 `packFiles` 写确定性根包包文件（`package/` 前缀、排序、mtime 0、固定 gzip 头）；
  5. 依赖：`resolveClosure(root, registry = http://127.0.0.1:18082/)`（自 `packFromRegistry` 提取：只认精确、`^`、`~`，每个包按 `dist.integrity` 核对，`checkDependencySpecs` 对每个包）；失败 → `pack-dependency-unavailable` + `名@范围` 清单；`peerDependencies` 不满足 → `pack-peer-unsatisfied`；
  6. `archiveBytes(root, deps)` → stdout；
  7. 任何异常 → 非零退出 + 原因码 + 路径或名称清单（只含工作区相对路径或 `名@范围`，≤ 200 项，每项 ≤ 512 字节），从不输出文件内容、异常文本或 stderr。
- `sandbox/wsops.ts` 加 `index-plugins`。
- 依赖规则：`apps/runtime-host/sandbox/` 不依赖 `src/`；宿主进程与启动器不导入 `archive-build.ts` 中的解析函数（docs-gate 第 9 项的名单加入新函数）。

### 5. 中继、标注与三个创作监听

- `packages/relay-stamp`：载荷加 `vk: 'prep' | 'author'`（`pkg` 上游必填；`model` / `dp` 不得带）；`vk: 'prep'` 必带 `vw` 与 `gen`；`vk: 'author'` 不得带 `vw` 与 `gen`。`verifyStamp(expectView)` 的参数改为 `'none' | 'pkg'`：`pkg` 时按 `vk` 分支核对。**标注与包源的改动在同一任务（T008）中交付**，9.2 的准备路径（个人实例）以回归测试锁定（文档 L3）。
- `apps/package-source`：
  - 监听加入 `kernel-pn1`（`172.30.26.50:8095`），证书 SAN `package-source.kernel-pn1`；每个监听记录允许的宿主类别：创作监听只接受 `personal-nonprod` 宿主，个人监听只接受 `personal` 宿主。
  - `vk: 'prep'`：处理不变；授权改用扩展后的 `auth_pkg_instance`（接受 `authoring` 类别）与 `pkgsrc_archive_index` / `pkgsrc_archive_chunk`（创作实例的可见性见第 6 节）。
  - `vk: 'author'`：`auth_pkg_author(实例, 宿主)` → 租户、成员；元数据请求调用 `pkgsrc_author_versions(实例, 宿主, 包名)`（视图中该包名的全部（版本、完整性值、归档杂凑、偏移、依赖说明））；包文件请求在其结果中按 `name@version` 选唯一项，经 `pkgsrc_author_chunk(实例, 宿主, 杂凑, 序号)` 取分块、按完整性重核；`registry-view.ts` 的规则不变。
  - `ArchiveStore` 端口加 `authorPackage(ctx: AuthorContext, name)` 与 `authorPackageFile(ctx, name, version)`；`FixtureArchiveStore` 对作者视图返回空。
  - **限速与日志**（L9）：作者视图按实例令牌桶（`PACKAGE_SOURCE_AUTHOR_RPM`，缺省 600 / 分钟，超出 429 `rate-limited`）；日志中 404 不记包名，只记其长度；作者视图请求另记（实例、成员杂凑、状态）。
- `apps/model-gateway`：在 `kernel-pn1` 上开创作监听（`172.30.26.40:8093`，与个人监听同一实现、按监听的类别核对）：凭据所属实例类别须为 `authoring`；个人监听上 `authoring` 凭据 401。**`domainOnly` 由 `auth_model_instance` 返回的数据库实例类别推出**（`authoring` 恒为真，不取实例行的 `domain_only` 或请求头）；目录中没有可用的域内后端时 503 `domain-backend-unavailable`，从不改投域外。非生产实例每实例并发上限 `NONPROD_INFLIGHT_PER_INSTANCE` 同样适用。回合门控不变。
- `apps/data-plane`：`kernel-pn1` 上的创作监听（`172.30.26.30:8094`），同样按类别核对；创作会话的工具规则见 2.4 末尾。

### 6. server

- **配置**：`RUNTIME_HOSTS_AUTHORING`（`<host id>=<version>@<url>,…`，与其他宿主地址不相交）、`RUNTIME_HOST_SUPERVISOR_AUTHORING`；宿主密钥从 OpenBao `platform/server/runtime-host-pn/<id>` 读取（环境变量中出现即启动失败，同规格 039）；`PERSONAL_HOSTS_MANIFEST` 中这些宿主的 `class` 须为 `personal-nonprod`。未配置任何非生产个人宿主时创作接口一律 503 `authoring-unavailable`。server 在 `kernel-pn1` 上只出站，不开任何监听（compose 测试锁定）。
- **组合根**：`AuthoringService`、`AuthoringPluginSet`（包装 `InstallPluginSet`；开发形态同样与 `FixturePluginSet` 取并集）、`PgDraftRepository`（成员事务：只有 `inMember(tenantId, memberId)` 设置 `app.member_id`——取自已认证主体、内联前校验为 UUID、`set local` 只在本事务有效；`inMember` 是环境上下文，其中的 `withTenant` 加入同一事务，嵌套为另一成员即抛错；这是纵深防御，不是对被攻破的应用代码的边界）、`DraftByteBuffer`（只用进程内存或不可换出的 tmpfs）、`AuthoringHostClient`（复用个人宿主客户端，类别 `personal-nonprod`）、草稿扫描复用 `MarketIntakeWorker` 的宿主选择与回收逻辑（任务种类 `draft`，与市场任务共用并发上限，草稿任务优先级低于市场任务；输入流式提供，入库宿主仍按规格 041 在任务目录中保存，任务结束即删）。
- **事件**：会话事件 `authoring.trial-requested`、`authoring.draft-updated { draftId, state, phase, codes? }`、`authoring.closed { reason }`；`session.created` 载荷加 `kind`。
- **成员关系与租户钩子**：成员从空间移除或停用、成员停用、租户下线 → `AuthoringService.onMembershipRemoved` / `onTenantOffboarded`。
- **审计**：授予性动作失败即拒绝；保护性动作照常执行并重试审计。

### 7. 工作台（`apps/workbench`，在规格 042 的结构上）

- `plugins/PluginsPage.tsx`："让 Agent 创建插件"启用（不可用时禁用并显示服务端给出的原因）；会话头"更多"菜单同一入口。
- 会话头：`session.kind === 'authoring'` 时显示标签"创作（仅你可见）"。
- 时间线：`authoring.trial-requested` 渲染为"试用"卡片（路径、"由实例报告"、"试用 / 忽略"）；`authoring.draft-updated` 更新草稿面板与卡片状态。
- 右侧栏新增"草稿"面板（只在创作会话中出现）：试用集、草稿列表、残留说明与"重置创作实例"（二次确认）、"提交到市场"、"我的提交"。
- 提交对话框：审核人下拉含不透明的"平台审核（兜底）"；说明"提交的全部源码对审核人可见；发布后对本单位所有成员可见"。
- 插件页：对有被分配审核的待审版本的成员显示"待我审核"列表（`GET /api/admin/market/versions?state=pending-review` 中审核人为本人的元数据行），每项"在创作实例中试用"（`POST /api/authoring/review-trials`，空间取当前空间）。"已安装"中需要构建的插件在创作会话里标"创作实例中不可用"。
- `api/authoring.ts`：`authoring.yaml` 生成的类型。

### 8. compose 与 `tools/stack`

- **新网络** `kernel-pn1`（`internal: true`，`172.30.26.0/24`）；**新服务** `runtime-dsh-pn1`（个人宿主镜像，`HOST_CLASS=personal-nonprod`，`HOST: 172.30.26.20`，`RELAY_UPSTREAM_MODEL/DP/PKG` 指向 `kernel-pn1` 上的三个创作监听，`extra_hosts` 同形）与监督容器 `runtime-dsh-pn1-sup`；资源上限低于生产个人宿主（`mem_limit: 3g`、`MAX_INSTANCES=3`，T001 E6 校准）。
- **model-gateway / data-plane / package-source** 加入 `kernel-pn1` 并在 `.40` / `.30` / `.50` 上开创作监听。
- **server** 加入 `kernel-pn1`（只出站）；`RUNTIME_HOSTS_AUTHORING`；宿主清单加入 `runtime-dsh-pn1`（`class: personal-nonprod`）；开发证书 SAN。
- **入库宿主**：不变（草稿扫描共用）。
- `tools/stack`：宿主清单、证书、OpenBao 宿主密钥；冒烟 `REQ-EGR-005 authoringHostIsolated`、`REQ-EGR-005 authoringViewProbe`（规格 AC17）；compose 测试：`runtime-dsh-pn1` 只在 `kernel-pn1` 上、不在 `app` 与 `kernel-p*` 上；三个创作监听不在 `app` 上监听；server 在 `kernel-pn1` 上没有监听端口。

### 9. 原型到产品的对应

| 原型（`experiments/px-gates/`） | 产品位置 | 改动 |
|---|---|---|
| `e5c.ts`（创作实例中 `plugin_manager install_bundle /ws/draft` 的权限请求对 DSH 答拒绝） | `permissionRule` 创作分支 + `AuthoringService.requestTrial` | 改为不阻塞回合的卡片；任何动作都答拒绝；路径规范化与工作区内核对；`requestId` 绑定冻结参数；中性原因枚举 |
| `sandbox/pack.mjs`（打包草稿、拒绝链接） | `sandbox/pack-draft.ts` | `openat` / `fstat` 遍历、挂载选项、依赖从作者视图解析、确定性归档、禁止的文件与文件头、`files` 子集、只输出原因码与路径 |
| `e5c.ts` 中"从空准备含草稿的 profile" | 9.2 准备流水线 + 试用行授权的准备视图 | 草稿先经入库宿主扫描、字节在扫描前不写库；草稿行按观察四条件接受；创作代从不构建 |

## 接口改动

**规格阶段已写入**：

- **`docs/04-api/openapi/authoring.yaml`**（新，工作台经 edge 访问，认证与错误约定同 `internal.yaml`；`x-req` 标注 REQ-PLG-005 / REQ-PLG-004 / REQ-CH-008）：
  - `POST /api/authoring/sessions`（`{ spaceId }` → 201 `AuthoringSession`）；
  - `GET /api/authoring/sessions/{sessionId}/plugin-dirs`；
  - `POST /api/authoring/sessions/{sessionId}/trials`（`{ path, requestId? }` → 202 `Draft`）、`GET`（试用集 + 草稿）；
  - `POST /api/authoring/sessions/{sessionId}/reset`（`{ confirm: true }` → 202）；
  - `GET /api/authoring/drafts/{draftId}`、`DELETE /api/authoring/drafts/{draftId}`；
  - `GET /api/authoring/reviewer-candidates`（`spaceId`；兜底时只有一个不透明候选）；
  - `POST /api/authoring/submissions`（`reviewer` 为成员 id 或 `platform-fallback`；→ 202 `Draft`）、`GET /api/authoring/submissions`、`GET /api/authoring/submissions/{versionId}`；
  - `POST /api/authoring/review-trials`（`{ spaceId, versionId }` → 202）、`DELETE /api/authoring/review-trials/{trialId}`；
  - 错误码与草稿拒绝码见该文件说明。
- **`docs/04-api/openapi/package-source.yaml`**：视图种类 `vk`；收窄后的作者视图；创作实例准备视图以试用行授权；`kernel-pn1` 监听；403 `author-view-not-authorized`、`view-kind-invalid`；429 `rate-limited`；日志规则。
- **`docs/04-api/openapi/model-gateway.yaml`**：`kernel-pn1` 创作监听与类别核对、`domainOnly` 由数据库实例类别推出、503 `domain-backend-unavailable`。
- **`docs/04-api/README.md`**：`authoring.yaml` 一行。
- **未运行** `pnpm gen:contracts`：T002 之前 `pnpm check` 中的 `gen:contracts:check` 会因这三个 YAML 失败（已知状态，文档 M1；9.4 合入时的重新生成与 T002 会一并处理）。

**规格 042 合入后由 T002 写入**（这三个文件正被规格 042 修改，本规格阶段不改）：

- **`internal.yaml`**：`Session` 与会话列表项加只读 `kind: standard | authoring`；`Instance`（`GET /api/me/instances`、控制台实例列表）的 `instanceClass` 加 `authoring`；`SpaceConfig.authoringToolAllowlist`（`{ entryId, tool }` 数组，缺省 `[]`，400 `authoring-tool-invalid`）；租户设置 `authoringInstancesMax`；`POST /api/me/instances/{id}/restart` 说明适用于创作实例；`createSession` 带创作参数即 400。
- **`runtime-host.yaml`**：宿主类别 `personal-nonprod`；`PersonalLaunch.instanceClass`（必填，与宿主类别、`capabilityPolicy` 一致否则 400 `launch-invalid`）、`capabilityPolicy` 加 `authoring`、创作实例的 `pkg` 上游与注册表指向环境；`POST /instances/{instanceId}/authoring-pack`（`{ dir, limits }` → 200 `application/octet-stream` 归档 + 头 `X-Guling-Served`（取得的包清单的 base64 JSON），422 `{ code, items[] }`，409 `instance-class`，429 `workspace-ops-busy`）；`workspace-ops` 的 `op` 加 `index-plugins`；`build` 对 `authoring` 实例 409 `instance-class`。
- **`session-events.yaml`**：`authoring.trial-requested { requestId, path, reportedBy: instance }`、`authoring.draft-updated { draftId, state, phase, codes? }`、`authoring.closed { reason }`；`session.created` 加 `kind`。

## 数据改动

迁移 `packages/db/migrations/0027_plugin_authoring.sql`（依赖 0026；042 若再增迁移则顺延编号；被替换的函数以替换时最新的定义为起点），随后运行 `pnpm db:docs`。全部新函数 `set search_path = pg_catalog, public, pg_temp`，`revoke execute … from public` 后只授予所列角色。

| 对象 | 说明 | 级别 / 加密 |
|---|---|---|
| `runtime_host_pins.host_class` | 检查约束加 `personal-nonprod` | L1 加密:否 |
| `kernel_instances.instance_class` | 检查约束加 `authoring`；`authoring` 时 `member_id`、`space_id`、`host_id`、`composition_hash` 非空、`purpose` 为空 | L1 加密:否 |
| `kernel_instances.capability_policy` | 检查约束加 `authoring`；**按名替换**约束 `kernel_instances_policy_personal_only` 为 `kernel_instances_policy_class`：`personal` ↔ `personal` / `personal-no-local-tools`，`authoring` ↔ `authoring`，其他类别只能 `baseline` | L1 加密:否 |
| 触发器 `kernel_instances_host_class_guard` | `authoring` 实例的 `host_id` 须在 `runtime_host_pins` 中且 `host_class = 'personal-nonprod'`，`personal` 实例须为 `personal`；`host_id` 变更（迁移）对 `authoring` 一律拒绝 | — |
| `profile_preparations.capability_policy` | 检查约束加 `authoring` | L1 加密:否 |
| `profile_preparations.review_tainted` | `boolean not null default false`；只由流水线写入：该代含任何 `review` 项，或上一代为真且两代之间没有重建（重建后的代若仍含审核项照样为真） | L1 加密:否 |
| `profile_preparations.plugins[]` | 元素加可选 `origin`（`install` / `draft` / `review`，缺省 `install`）、`trialId`、`observedRows`（只对草稿） | L1 加密:否 |
| `profile_preparations.failure_code` / `rebuild_reason` | 加 `authoring-build-unsupported`、`draft-row-rejected` / `member-reset`、`member-removed` | L1 加密:否 |
| `sessions.session_kind` | `text not null default 'standard' check in ('standard','authoring')`；写入后不可修改；**双向**约束（触发器，会话插入与实例绑定时）：`session_kind = 'authoring'` ⇔ 会话的实例为 `authoring` 类别 | L1 加密:否 |
| `authoring_drafts` | `id uuid pk`、`tenant_id`；复合外键 `(tenant_id, member_id) → members`、`(tenant_id, space_id) → spaces`、`(tenant_id, instance_id) → kernel_instances(tenant_id, id)`；`source_path text`（工作区相对路径，≤ 512，写入前检测，命中即 `<redacted>`）；`root_name`、`root_version`（写入前检测，命中即占位）；`archive_sha256 bytea`；`archive_bytes integer`（≤ 67108864）；`state in ('packing','scanning','ready','rejected','submitted','discarded')`；`codes text[]`；`details text[]`（≤ 200，写入前检测）；`findings jsonb`（位置、规则、次数，路径为占位，≤ 1 MiB）；`packages jsonb`、`skills jsonb`、`hints jsonb`、`observed_rows jsonb`——**只在 `ready` / `submitted` 时非空**（检查约束）；`purpose in ('trial','submit')`；`version_id uuid null`；`created_at`、`last_used_at`、`decided_at`；唯一 `(tenant_id, member_id, archive_sha256)`；RLS（`using` / `with check`）：`tenant_id = app.tenant_id and member_id = app.member_id`；`guling_app` `select / insert / update / delete` | `source_path`、`root_name`、`details` L2 加密:否（写入前检测）；其余 L1 加密:否 |
| `authoring_draft_chunks` | `tenant_id`、`member_id`、`archive_sha256`、`seq`（0–63）、`data`（≤ 1 MiB）；主键 `(tenant_id, member_id, archive_sha256, seq)`；外键到同成员同杂凑的草稿；插入由触发器核对该草稿处于 `ready` / `submitted`（扫描前与被拒的草稿不可能有分块）；删除草稿时同事务删除无引用的分块；RLS 同上 | L2 加密:否（插件代码；根包敏感数据扫描通过后才写入） |
| `authoring_trials` | `id`、`tenant_id`、`member_id`、`space_id`；复合外键 `(tenant_id, instance_id) → kernel_instances(tenant_id, id) on delete cascade`；`origin in ('draft','review')`；`draft_id uuid null`（复合外键到同成员的 `authoring_drafts`，`on delete cascade`）、`version_id uuid null`（本租户 `market_versions`）；`root_name`；`archive_sha256`；`created_at`；唯一 `(tenant_id, instance_id, root_name)`；定义者触发器：实例为 `authoring` 类别且成员一致；`origin = 'draft'` 时草稿成员 = `member_id` 且 `ready`；`origin = 'review'` 时 `market_review_trial_admissible` 为真；RLS 同上 | L1 加密:否 |
| `market_entries.author_member_id` | `uuid null`，复合外键 `(tenant_id, author_member_id) → members`；不改列授权，由触发器约束：插入时非空当且仅当 `author_member_id = nullif(current_setting('app.member_id', true), '')::uuid`（只在创作提交的成员事务中成立），之后不可修改 | L1 加密:否 |
| `market_versions.origin`、`source_draft_id` | `origin text not null default 'upload' check in ('upload','authoring')`；`source_draft_id uuid null`；`origin = 'authoring'` 时提交者须等于条目的 `author_member_id`（触发器）；`market_versions` 的应用角色**插入列授权**扩展到 `origin`、`source_draft_id` | L1 加密:否 |
| `tenants.settings` 中的 `authoringInstancesMax` | 无迁移（JSON 设置，读取时缺省 2） | — |

**定义者函数**：

| 函数 | 授予 | 说明 |
|---|---|---|
| `author_archive_visible(p_tenant, p_member, p_sha)` | 无（内部） | `market_archive_visible(p_tenant, p_sha)`，或本租户市场中 `submitted_by = p_member`、`pending-review` 的版本的归档；不在两级撤回清单中；租户 `active`、成员在职 |
| `authoring_trial_admissible(p_tenant, p_instance, p_sha)` | 无（内部） | 该实例**当前**的 `authoring_trials` 行：`origin = 'draft'` 且草稿 `ready`、所有者 = 实例成员；或 `origin = 'review'` 且 `review_trial_admissible_internal(实例行的租户, 实例成员, version_id)`；不在撤回清单中 |
| `review_trial_admissible_internal(p_tenant, p_member, p_version)` | 无（内部） | 租户取自调用方给出的实例行或版本行（不读 GUC），供包源上下文使用：版本属于 `p_tenant`、`pending-review`、`reviewer_id = p_member`、`fallback_review` 为假 |
| `auth_pkg_instance(p_instance, p_host, p_generation)`（替换） | `guling_pkgsrc` | 类别接受 `personal` 与 `authoring`，其余条件不变 |
| `pkgsrc_archive_index` / `pkgsrc_archive_chunk`（替换） | `guling_pkgsrc` | 可见性：`personal` 实例 = `market_archive_visible`；`authoring` 实例 = `market_archive_visible ∨ authoring_trial_admissible`；草稿的索引与分块取自 `authoring_drafts` / `authoring_draft_chunks` |
| `auth_pkg_author(p_instance, p_host)` | `guling_pkgsrc` | 只在实例类别 `authoring`、`host_id = p_host` 且宿主固定于该租户、宿主类别 `personal-nonprod`、租户 `active`、成员仍是该空间成员时返回（租户、成员） |
| `pkgsrc_author_versions(p_instance, p_host, p_name)`、`pkgsrc_author_chunk(p_instance, p_host, p_sha, p_seq)` | `guling_pkgsrc` | 以 `auth_pkg_author` 推出租户与成员；只返回 `author_archive_visible` 的归档中的包与分块；杂凑须为 64 位小写十六进制 |
| `market_generation_admissible(p_instance, p_generation)`（替换） | `guling_app` | `authoring` 实例同 `pkgsrc_archive_*` 的可见性 |
| `market_assign_reviewer(p_actor, p_version, p_reviewer)`（替换） | `guling_app` | 另允许 `p_actor` 是 `origin = 'authoring'` 版本的提交者（只在该版本尚无审核人时）；`p_reviewer` 为空表示兜底：函数从在职、非提交者的平台管理员中选一人；审核人规则不变 |
| `market_review_trial_admissible(p_member, p_version)` | `guling_app` | 只为 `guling_app` 授予的包装：以 `app.tenant_id` 调用 `review_trial_admissible_internal` |
| `authoring_dependency_triples(p_member, p_shas bytea[])` | `guling_app` | 租户取自 `app.tenant_id`（无租户参数）； 返回这些归档中可作为 `acceptedDependencyTriples` 的三元组：已发布 / 撤回且可见的归档，或 `p_member` 本人 `pending-review` 且没有未决 `plugin_package_requests` 的归档（只返回三元组） |
| `authoring_reserved_names(p_names text[])` | `guling_app` | 返回其中与平台市场条目根包名（小写）相同的名字（不返回条目信息） |
| `authoring_instance_counts(p_member)` | `guling_app` | 租户取自 `app.tenant_id`；运行中的创作实例数（成员、租户） |
| `authoring_system_drafts(…)` / `authoring_system_cleanup(…)` | `guling_app`（系统） | 对账与清理任务跨成员读取草稿与试用行的**元数据与 id**（从不返回分块内容），只能删除与修正状态；只由 `authoring-service.ts` 的定时任务调用，docs-gate 静态检查锁定 |
| `instances_with_archive(p_sha, p_tenant)`（替换） | `guling_app`（系统） | 加入 `authoring` 实例（撤回同样停止创作实例） |

授权测试断言 `guling_pkgsrc` 只能执行所列函数，没有表权限；`guling_app` 对平台表仍没有任何权限；草稿表在只设 `app.tenant_id`、未设 `app.member_id` 时不可见。

删除权（规格 032，5.3 暂停）：恢复时 `member_erase` 删除该成员的草稿、分块与试用行，置空 `market_entries.author_member_id`。

## 配置

| 变量 | 位置 | 缺省 | 说明 |
|---|---|---|---|
| `RUNTIME_HOSTS_AUTHORING` | server | 无 | `<id>=<version>@<url>,…`；未设置即创作不可用（503） |
| `RUNTIME_HOST_SUPERVISOR_AUTHORING` | server | 无 | 同规格 039 的个人宿主监督配置 |
| `AUTHORING_MEMBER_MAX` | server | 1 | 1–3 |
| `AUTHORING_PACK_TIMEOUT_MS` | server、runtime-host | 120000 | 30000–300000 |
| `AUTHORING_PACKS_PER_HOUR` | server | 30 | 1–200 |
| `AUTHORING_SCAN_CONCURRENCY` | server | 2 | 1–4；内存中草稿字节的上限 = 并发 × 64 MiB |
| `AUTHORING_DRAFTS_PER_INSTANCE` | server | 10 | 1–50 |
| `AUTHORING_DRAFT_RETENTION_DAYS` | server | 30 | 1–180 |
| `AUTHORING_OPEN_SUBMISSIONS_MAX` | server | 5 | 1–20 |
| `AUTHORING_RESETS_PER_HOUR` | server | 6 | 1–30 |
| `PACKAGE_SOURCE_AUTHOR_RPM` | package-source | 600 | 60–6000 |
| `HOST_CLASS` | runtime-host | — | 新值 `personal-nonprod` |
| `MAX_INSTANCES` | runtime-host（pn） | 3 | T001 E6 校准 |

## 审计

| 事件 | 时机 | 载荷 | 类别 |
|---|---|---|---|
| `authoring.session-created` | 创建创作会话 | `sessionId`、`spaceId`、`instanceId` | 授予 |
| `authoring.trial-requested` | 规则把 `plugin_manager` 变为试用卡片（与 `kernel.permission-decided` 同一事务） | `sessionId`、`requestId`、`pathSha256` | 授予 |
| `authoring.draft-packed` | 打包结束 | `draftId`、`purpose`、`sha256?`、`bytes?`、`code?`、`servedCount` | 授予 |
| `authoring.draft-decided` | 扫描判定 | `draftId`、`outcome`、`codes`、`findings`（条数） | `ready` 授予；`rejected` 保护 |
| `authoring.trial-added` / `authoring.trial-removed` | 试用集变化 | `instanceId`、`origin`、`draftId?`、`versionId?`、`sha256`、`reason?` | 加入授予；移除保护 |
| `authoring.reset` | 重置创作实例 | `instanceId` | 保护 |
| `authoring.closed` | 作者离开空间、租户下线、本地工具关闭、保留期到期 | `instanceId`、`reason`、`removedDrafts`、`homeDeleted` | 保护 |
| `authoring.reconciled` | 对账修正 | `fixed`（按种类计数） | 保护 |
| `market.version-submitted`（已有，扩充） | 提交 | 另加 `origin: 'authoring'`、`draftId` | 授予 |
| `market.entry-created`（已有，扩充） | 提交时新建条目 | 另加 `authorMemberId` | 授予 |
| `market.reviewer-changed`（已有） | 作者指派审核人 | `by: 'author'`、`fallback` | 授予 |
| `tool.write-skipped-trial`（已有） | 创作会话中的写工具 | 同规格 038 | — |
| `kernel.permission-decided`（已有） | 创作分支 | `by: rule:plugin-manager-trial` / `rule:plugin-manager-<中性原因>` | — |

授予性动作审计写入失败即该操作不生效（ADR-0016）；保护性动作照常执行、审计进入重试队列并告警（L7）。载荷从不含路径原文（只有 SHA-256）、文件内容与命中文本。

## 安全与隐私影响

- **租户与成员隔离**：草稿、分块、试用行带 `tenant_id` 与成员 GUC 的 RLS；系统任务只经定义者函数；作者视图与准备视图的租户与成员只在库内由实例行推出；非生产个人宿主按租户固定（规格 039）。
- **类别隔离**：实例 ↔ 宿主类别、实例 ↔ 组合策略、会话 ↔ 实例类别在数据库中约束；宿主与启动器再核对；三个创作监听与个人监听互拒；创作实例的 `DSH_HOME` / HOME 不共享、不迁移。
- **令牌与凭据**：打包沙箱、工作区沙箱不注入任何凭据；创作实例只有自己的模型凭据与会话凭据，只在创作监听上有效。
- **PEP**：创作会话 L2 上限、无标识 / `handleParams` / 写工具；工具只有 `ask_user` 与空间允许清单中按条目绑定、每次调用复核的项；数据插件不进入创作实例；数据平面按数据库中的实例类别判定。
- **出域**：创作实例一律只用域内模型（网关按数据库类别推出，无域内后端即 503）；没有到外网与登记数据源的路由；模型请求仍经 EgressGuard。
- **工作区数据离开实例沙箱**：只有打包沙箱的 stdout（归档）→ server 内存 → 入库宿主无网络扫描；未扫描的字节从不写库；根包任何敏感命中即拒绝；被拒草稿只留原因码、占位命中与杂凑；数据、文档、压缩容器与凭据文件在打包时即拒绝；名称与清单写库前检测。拦不住被有意编码或变形的数据（ADR-0047 的声明），提交后的版本还要经非作者审核。
- **供应链**：作者视图只含已发布可见与本人待审归档；审核项只经试用行授权的准备视图进入审核人自己的实例；依赖命中只认已入库判定的三元组；创作代从不执行任何构建脚本；草稿包名不能与基础、patch 层或其他已装归档相同。
- **残留**：本人草稿豁免只在 AC9 的七个条件下成立；审核污染、安全类离开与非创作类别都不豁免；成员移除、下线与保留期到期删除 `DSH_HOME` 与 HOME；界面提供"重置创作实例"。
- **审计**：授予性动作审计失败即拒绝；保护性动作不被审计故障阻断。
- **敏感数据**：测试与夹具只用合成数据；草稿面板、接口、事件与日志从不显示命中文本；包源日志不记 404 包名原文。
- **"不碰 DSH 内部"**：创作实例沿用个人实例的 profile 逐项只读挂载与准备沙箱；打包沙箱只挂载工作区；古灵代码不读写 `DSH_HOME`；`plugin_manager` 由 DSH 发起的任何动作从不执行。CLAUDE.md 的例外不扩大（例外（2）的批准构建不用于创作实例）。
- **共享实例规则不变**：创作实例是个人沙箱实例，按 ADR-0045 的能力集运行，不是共享实例。

## 被否决的更简单方案

1. **草稿在扫描前写库（分块先落地再扫描）**：被拒草稿的工作区内容会以明文在平台数据库中停留；改为扫描前只在 server 内存 / tmpfs（安全 H1）。
2. **草稿用租户密钥加密存库**：包源需要解密能力；扫描通过才存即可不加密。
3. **每次草稿替换都按 ADR-0045 重建**（字面规则）：创作会话每迭代一次就不能继续、工作区 `.agents/` 等被反复隔离，创作不可用；协调者决定以七个条件接受豁免。
4. **豁免按杂凑判定**：作者可以把一个市场或审核归档的字节"打包"成同杂凑的草稿来逃避重建；改为按试用行与所有者判定、同杂凑不豁免。
5. **加入第一个审核项时强制重建**（审核污染的另一种做法）：会在审核人装入审核项那一刻中断其全部创作会话；改为"污染后到下次重建前不豁免"。
6. **作者视图包含被分配审核的待审归档**（初稿）：运行中的创作实例中的任意代码能取得他人未发布代码；改为审核项只经试用行授权的准备视图（安全 M1）。
7. **草稿观察行"凡归属草稿包即接受"**（初稿）：草稿可声明与基础或已装组合包同名的包，或插入重复 id 改写已有行；改为包名冲突即拒绝与观察行四条件（安全 M2）。
8. **创作代允许经批准的构建**：批准构建的前提（公共注册表可核对的闭包）对草稿不成立，且会扩大 CLAUDE.md 例外（2）；改为创作代从不构建（协调者决定 5）。
9. **草稿也做 Trivy 与参考准备（完整入库）**：每次迭代多 10–60 s；草稿只给作者本人用，提交时完整重做。
10. **试用在实例内由 DSH 自行安装（P3）**：ADR-0045 已否决。
11. **打包在 server 或宿主进程中进行**：宿主侧会读取不可信工作区（ADR-0045 禁止）。
12. **打包沙箱没有网络，依赖由 server 从数据库组装**：server 要解析根包的 `package.json`（违反"宿主侧不解包"）。
13. **作者视图由运行时宿主在标注中给出归档清单**：ADR-0047 要求服务端按数据库核对。
14. **创作会话按"合成"标记自动选用连接器**：连接器没有可信的"合成"标记；显式、按条目绑定、每次调用复核的允许清单更简单也更严。
15. **创作实例按 ADR-0044 的规则计算出域限制，或沿用实例行的 `domain_only`**：前者几乎总是只限域内；后者可被宿主侧路径影响；改为网关按数据库实例类别推出。
16. **作者可以向任何同名条目提交新版本**：成员可借此在他人条目下提交代码；改为条目归属。
17. **审核人候选列出平台管理员**：向成员暴露平台人员身份；改为一个不透明候选。
18. **创作接口并入 `internal.yaml`**：该文件正被规格 042 修改；单独文件不影响生成与 lint（协调者决定 3）。
19. **审核人在自己的个人实例中试用待审版本**：待审代码会进入生产个人宿主与可能涉及患者数据的个人实例；ADR-0047 规定在创作实例中。

## 风险

| 编号 | 风险 | 缓解 |
|---|---|---|
| R131 | 本人草稿不触发重建：草稿写入创作实例 `DSH_HOME` / HOME / 工作区的内容会影响该创作实例之后的会话 | 七个条件（按试用行、安全类离开不豁免、审核污染、只限创作类别且不共享不迁移、移除 / 下线 / 到期删除、界面说明与重置、逐条单测）；与 agent 借本地工具能做的相同；创作实例与个人实例的目录从不共享。另：审核人创作实例中运行的审核代码可以改写审核人本人 `/ws` 中的草稿源码（之后打包的草稿可能含审核代码写入的内容）——由审核污染、打包时的扫描与非作者审核缓解 |
| R132 | 打包与扫描拦不住被编码或变形的工作区数据 | 根包全文件与路径扫描、禁止数据 / 文档 / 压缩容器与凭据文件（含文件头识别）、未扫描字节不写库、非作者审核看全部源码、ADR-0047 的声明；数据工具缺省不可用、L2 上限 |
| R133 | 草稿代码在作者本人创作实例中读到本人 `pending-review` 归档与作者视图中的已发布包 | 作者视图只含已发布可见与本人待审；审核项只经试用行授权的准备视图进入审核人自己的实例（审核污染）；审核代码可改写审核人本人 `/ws` 中的草稿（见 R131） |
| R134 | 非生产个人宿主沙箱逃逸可接触同宿主其他创作实例 | 同规格 039 的沙箱、按租户固定、资源上限与监督；不承载个人实例（数据库约束）；网络与生产个人宿主分开 |
| R135 | 创作会话在不同时间以不同的空间缺省用途创建，共用同一创作工作区 | 协调者决定 4 接受；只有 `ask_user` 与显式允许清单中的工具且 ≤ L2、无标识 |

实施时写入 `docs/02-architecture/arc42/11-risks.md`（T015）。

## 需要同步的文档

- **规格阶段已同步**：REQ-PLG-005 草稿注记；REQ-EGR-005 第 1 条实施注记；ADR-0044、ADR-0047 草稿注记（按本次修订的作者视图、试用行授权与打包沙箱措辞）；`docs/04-api/README.md`。
- **规格批准时由协调者写入**（这些文件正被规格 042 修改，本规格不改）：REQ-CH-008 第 8、10 条实施注记；路线图 9.5 注记与状态；进展日志。
- **实施时写入**：
  - **ADR-0045 注记（T002 写入，T014 复核）**：试用为不阻塞回合的卡片、`plugin_manager` 任何动作对 DSH 一律拒绝；本人草稿重建豁免及其七个条件；草稿观察行的四个条件；创作代从不执行批准构建；打包沙箱（不是准备沙箱）的挂载与网络。
  - **kernel-surface（T014）**：更新第 11、14、15、17、18、19、22、24 行（创作组合与能力门、`dsh plugin` 与准备视图、权限请求与 `plugin_manager` 动作、`--dump-config` 行归属与观察行、Creator skill 目录、注册表指向、打包与索引脚本的标记形状、创作实例的按行停用）；新增一条"已知行为"：本人草稿豁免的前提（创作实例中 agent 借本地工具可写 `DSH_HOME`、HOME 与工作区）；新增升级复核 1–7：创作行清单、Creator skill、`plugin_manager` 动作、草稿行归属、注册表指向、豁免前提、打包标记形状。
  - **T015**：arc42 第 5 章（`packages/core/src/authoring`、非生产个人宿主）、第 7 章（`kernel-pn1`）、第 11 章（R131–R135）；`docs/07-operations/`（非生产个人宿主的部署与容量、草稿清理、重置创作实例）。CLAUDE.md 不变（"实例安全"已含创作实例；例外不扩大）。

## 验证方式

| AC | 文件 |
|---|---|
| AC1 | `apps/server/test/authoring.isolation.test.ts`；`apps/workbench/test/authoring/entry.test.tsx` |
| AC2 | `packages/core/test/authoring-instances.test.ts`；`packages/db/test/authoring.isolation.test.ts`（宿主类别与策略触发器）；`apps/runtime-host/test/launcher-authoring.test.ts`（类别绑定）；`apps/server/test/authoring.isolation.test.ts`；`apps/model-gateway/test/authoring-listener.isolation.test.ts`、`apps/data-plane/test/authoring-listener.isolation.test.ts`、`apps/package-source/test/author-view.isolation.test.ts`；`tools/stack/src/authoring-checks.ts` |
| AC3 | `packages/kernel-dsh/test/authoring-composition.contract.test.ts`；`packages/kernel-dsh/test/authoring-capability.test.ts`；`apps/server/test/authoring.isolation.test.ts` |
| AC4 | `apps/server/test/authoring.isolation.test.ts`；`apps/data-plane/test/authoring-tools.isolation.test.ts`；`packages/core/test/authoring-instances.test.ts` |
| AC5 | `apps/package-source/test/author-view.isolation.test.ts`（含 9.2 准备路径回归）；`apps/package-source/test/author-view.test.ts`（限速、日志）；`packages/db/test/authoring.isolation.test.ts` |
| AC6 | `packages/core/test/kernel-permissions.test.ts`（创作分支）；`apps/server/test/authoring-trials.isolation.test.ts`；`packages/kernel-dsh/test/plugin-manager-input.contract.test.ts`；`packages/kernel-dsh/test/plugin-manager-actions.contract.test.ts` 与 `pnpm runtime-personal:image:check`（任何动作不改变行清单） |
| AC7 | `apps/runtime-host/test/pack-draft.test.ts`；`apps/runtime-host/test/launcher-authoring.test.ts`；`apps/server/test/authoring-trials.isolation.test.ts`；`pnpm runtime-personal:image:check`（挂载选项与网络） |
| AC8 | `packages/core/test/draft-decision.test.ts`；`apps/server/test/authoring.isolation.test.ts`（跨成员 404）；`apps/server/test/authoring-trials.isolation.test.ts`（含"从不产生分块行"）；`packages/db/test/authoring.isolation.test.ts` |
| AC9 | `packages/core/test/authoring-preparation.test.ts`（观察行、豁免条件 1–4、从不构建）；`apps/server/test/authoring-trials.isolation.test.ts`（条件 5、6）；`pnpm runtime-personal:image:check`；`pnpm bench:personal` |
| AC10 | `apps/server/test/authoring-submit.isolation.test.ts`；`packages/db/test/authoring.isolation.test.ts` |
| AC11 | `apps/server/test/authoring-submit.isolation.test.ts`；`apps/package-source/test/author-view.isolation.test.ts` |
| AC12 | `apps/server/test/authoring.isolation.test.ts`；`apps/server/test/authoring-audit.isolation.test.ts`（保护性动作） |
| AC13 | `apps/workbench/test/authoring/*.test.tsx` |
| AC14 | `apps/server/test/authoring-audit.isolation.test.ts` |
| AC15 | `e2e/authoring/authoring.isolation.test.ts`；`e2e/fixtures/dsh-plugins/redteam-bundle` 扩展 |
| AC16 | `e2e/browser/authoring.spec.ts` |
| AC17 | `tools/stack/src/authoring-checks.ts` |

**依赖边界与静态检查**：`packages/core/src/authoring/` 不依赖 `@deepseek-ai/*`、`packages/kernel-dsh`、`apps/*`；`apps/runtime-host/sandbox/` 不依赖 `src/`；docs-gate 新增：`plugin_manager`、`install_bundle`、`customSkillDirs`、Creator skill 名、`pnpm_config_registry` / `npm_config_registry` 只在方言中（内核 M5）；`authoring_system_*` 只在 `authoring-service.ts` 与迁移中。

**命令**：`pnpm check`（T002 之后）、`pnpm test:contract`、`pnpm test:isolation`、`pnpm runtime-personal:image:check`、`pnpm plugin-fixtures:build --check`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`、`pnpm bench:personal`、`pnpm kernel:check 0.2.2-rc.1`、`pnpm docs:check`、`pnpm lint:api`。

**审查**：`security-reviewer`、`kernel-boundary-reviewer`、`docs-consistency-reviewer`。

## 实测

T001（实施时填写；不成立的项按"被否决的更简单方案"或风险表修订设计并重新评审）：

- **E1** `plugin_manager` 的全部动作：真实 DSH（每个 `authoringComposition` 候选内核版本）中逐个列出 `plugin_manager` 的动作（安装、卸载、启用 / 停用、列出、更新等）、每个动作的 `tool_call.rawInput` 形状、是否发出 `request_permission`；`install_bundle` 指向工作区目录（绝对与相对，记录相对路径的解析基准：会话 cwd 还是工作区根）、npm 包名、Git 地址、tarball 地址；对 DSH 答拒绝后模型看到的结果文本；不询问的修改动作在只读 profile 上的失败形态；重启后行清单不变。
- **E2** 创作实例中 pnpm 的注册表指向：确认 pnpm 12.11.2 读取 `pnpm_config_registry`（预期；不读 npmrc 的 `registry` 与 `npm_config_*`），只经环境固定指向 `http://127.0.0.1:18082/`；未指向时的失败形态（只有中继网络）。
- **E3** Creator 随包 skill 在 DSH 安装中的目录与 `customSkillDirs` 在 ACP 下生效（四个 skill 出现在 `<available_skills>` 中）；创作组合的 `--dump-config` 行清单作为方言基础行。
- **E4** 草稿行的归属：`--dump-config` 中草稿归档的行带 `# == <组合包>` 归属；另测两种形态——草稿插入与已有行**相同 id** 的行、草稿以补丁**修改**另一组合包的行（"被修补"）——在输出中的表现，据此锁定观察行条件的判定方式。
- **E5** 打包：同一目录两次打包同一杂凑；带 2 个依赖（作者视图中的夹具包）的插件打包耗时；`ro,nosuid,nodev,noexec` 共享只读挂载在 gVisor 中生效且实例运行时打包的可见性；`openat` / `O_NOFOLLOW` 遍历在 gVisor 中的行为。
- **E6** 非生产个人宿主容量：开发机上 `MAX_INSTANCES` 与 `mem_limit` 的校准；试用全程（打包 + 扫描 + 准备 + 启动）耗时。

**结果（2026-11-19，DSH 0.2.2-rc.1，本机运行 DSH、不经 gVisor，同 kernel-dsh 契约测试；脚本与输出在 `.tmp/p043/t001/`，不进仓库）**：

- **E1 成立，有修订**：`plugin_manager` 的参数为 `{ action, target?, enabled?, runtimeVersion?, acceptRisk?, approvedBuilds?, registry?, offset?, limit? }`，`action` 为封闭枚举 8 项：`list_plugins`、`list_bundles`、`set_plugin`、`set_bundle`、`install_bundle`、`remove_bundle`、`list_version_exemptions`、`set_version_exemption`。**8 项全部（含只读的列出）都先发 `request_permission`**（工具描述："Every action requires danger-full-access permission or approval"），`rawInput` 原样带上述字段；答拒绝后模型看到 `Error: the user rejected escalating this plugin management operation to "danger-full-access"; it stays denied, …`，动作不执行。因此 rc.1 中**没有不询问的修改动作**，"对 DSH 一律答拒绝"即保证实例内的 `plugin_manager` 什么都不改。`install_bundle` 的 `target` 解析（允许一次的一次性实例中实测）：**相对路径 `./draft` 由 pnpm 相对 DSH 进程的启动目录解析**（`draft <- ../../../launch/draft`，即 `/launch`，不是会话 cwd 也不是工作区根）；**不带 `./` 的 `draft` 被当作 npm 包名**（向配置的注册表解析，本机取到了公共注册表上同名的无关包）。修订：`parseInstallTarget` 只把**绝对路径**解析为 `local-dir`（基准 `/`）；`./`、`../` 开头的相对路径解析为 `local-dir`、基准为启动目录，规范化后必在 `/ws` 之外 → `outside-workspace`；其余（包名、`file:` / `link:` / `git+` / URL / tarball）→ `not-local-dir`。只读 profile 上"允许后的修改动作"的失败形态在本机无法模拟（以 `chmod` 近似时 DSH 不能启动），由镜像检查（T007，真实逐项只读挂载）补测；产品路径从不允许，因此不依赖该形态。
- **E2 成立，有修订**：pnpm 12.11.2（本机原生二进制）读取环境变量 `pnpm_config_registry`（元数据与包文件都经它）；**不读** `npm_config_registry`（直连公共注册表）。另：工作区的 `.npmrc` 中的 `registry=` **会**被读取（设计原假设"不读 npmrc"不成立）——不影响安全（创作实例只有中继网络，`.npmrc` 已在工作区隔离清单中），方言 `authoringEnv` 只给 `pnpm_config_registry`。
- **E3 成立，有修订**：Creator 随包 skill 在安装中位于 `@deepseek-ai/dsh-agent-preset` 包的 `skills/`（4 个：`agent-experience`、`cordis-composition-reference`、`cordis-plugin-development`、`editing-cordis-compositions`）。**以 `insert` 新增一行挂载 skill 目录不可用**：`--dump-config` 把该行放在以补丁文件路径为标题的段（`# == /…/patches/02-authoring.json`），行清单解析器按"无法识别的归属"拒绝；改为**覆盖已有的 `skill-filesystem` 行**（`disabled: false` + `config.customSkillDirs: [<目录>]`），四个 skill 出现在 `<available_skills>` 中。创作组合相对个人组合的行清单差异恰为 `tool-plugin-manager` 一行开启（99 行，无增删）。镜像中以固定目录 `/opt/dsh/creator-skills`（构建时从该包复制）提供，目录只在方言中；本机契约测试以适配器选项覆盖。
- **E4 成立**：草稿新增的行在 `--dump-config` 中归属为草稿包（`# == <草稿包>`），作为观察行接受；**插入与已有行相同 id 的行**时输出中出现两行同 id（第二行的段标为 `# == <草稿包>, patched by <古灵个人层>`，古灵层按 id 同时修改了两行），行清单解析器以 `duplicate row` 拒绝 → 核对失败；**草稿以补丁修改他包的行**（`- id: tool-web, disabled: false`）时该行的归属仍是原组合包，古灵的个人 / 创作层在其后，行状态不变——若改变了状态即与期望行不等 → 核对失败。观察行四条件按设计保持（重复 id 在解析器处已拒绝，比较函数再判定一次）。
- **E5 / E6**：需要 gVisor 与完整栈，移到 T007 镜像检查（打包沙箱的挂载选项、`openat` / `O_NOFOLLOW` 遍历、同一目录两次打包同一杂凑）与 T013 基准（试用全程耗时）；结果补记于此。
- **E5 成立（2026-11-20，T007 镜像检查，真实 runsc）**：同一目录两次打包同一杂凑；`ro,nosuid,nodev,noexec` 共享只读挂载在 gVisor 中生效（运行中抓取的 OCI 规格只有 `/ws` 与 `upk/` 两个绑定挂载），实例运行时打包可见工作区；`O_NOFOLLOW` 遍历在 gVisor 中拒绝链接（`pack-special-file`）。带 1 个依赖的插件打包约 1–2 s。修订：打包沙箱需自建回环转发到 `pkg.sock`。
- **E6（2026-11-20，完整栈单次测量，开发机）**：`runtime-dsh-pn1` 以 3 GiB、2 核、`MAX_INSTANCES=3` 运行三套完整栈测试无容量问题；试用全程：打包 + 扫描约 2.5 s，"立即重启"后含草稿的准备约 5 s、实例启动约 5 s（从点"试用"到可用约 15 s，远低于 90 s）。`bench:personal` 未加草稿试用项（偏离，未测 P95）。

## 修订记录

- 2026-11-20 按三项实施审查修订（安全 / 内核 / 文档）：
  - **安全**：M1 作者分支的审核人只能为空（不透明兜底）或非作者租户管理员（迁移 0027 原地修改；创作版本的审核人不得为提交者），服务只接受 `reviewerCandidates` 中的值（`MarketService.reviewerOffered`，打包前与提交事务前各一次）；L1 提交在成员事务内经 `PgDraftRepository.storedArchive` 重新拼接分块并核对分块数、杂凑与字节数，版本写入重新拼接的字节；L2 打包限速按 `authoring.draft-packed` 审计计数；L3 提交结束删除提交草稿的分块，对账以 `authoring_system_cleanup('orphan-chunks')` 删除无人可读的分块；L4 文件头读 262 字节（SQLite、tar `ustar`@257、Parquet、HDF5）与凭据文件名补齐；L5 试用请求事件的路径先经敏感数据检测；L6 包源作者路径在数据库鉴权前按（TLS 宿主、`inst`）取廉价令牌（2 × 限速），拒绝日志按（宿主、实例）每分钟 20 条抽样并报告被抑制条数；L7 `onMembershipRemoved` / `onSpaceDisabled` / `onTenantOffboarded` / `onRetentionExpired` / `sweepLocalToolsOff` 立即关闭并发出 `authoring.closed`（`TenancyService.onMembershipEnded` 在成员停用与空间停用后调用；本仓库没有租户下线接口，钩子由对账与直接调用覆盖），对账仍为兜底；L8 孤儿查询移入 `PgPersonalStore.orphanedAuthoring` / `authoringInstances`。另：`stopIdlePersonal` 包含创作实例（AC2 空闲回收与待定组合在空闲时重启，原先只处理个人实例）。
  - **内核**：M1 `authoring-draft-rows.contract.test.ts`（真实 DSH，`parseRowList` + `compareRows`：新行归属草稿并作为观察行接受、重复 id 被拒、修补他包行时归属与状态不变）；M2 `tool-events.contract.test.ts` 的策略循环加入 `authoring`；L1 镜像检查只比较 profile 条目的 `lstat` 元数据（名、大小、mtime、ctime、类型），不读取 `DSH_HOME` 下的任何文件；L2 `parseInstallTarget` 把 `file:` / `link:` 绝对路径归为本地目录（基准 `/`）、`~/` 与以点开头的相对形式归为 `process-cwd`；L3 镜像检查在实例内运行 `pnpm view` 经 18082 到达作者视图；L4（部分）镜像检查断言 gVisor 中 `--dump-config` 指向镜像的 Creator skill 目录且目录中的 skill 都有 `SKILL.md`——**偏离**：镜像检查没有模型上游，`<available_skills>` 的出现由真实 DSH 契约测试断言；L5 kernel-surface `verified-by` 与第 11、24 行；L6 能力注释指名 `authoringPrerequisitesMissing`；L7 `archive-build.ts` 只经 `@guling/core/archive-build` 子路径导出（`tools/plugin-archive` 与测试使用），不在 core 入口。
  - **文档 / 测试名**：规格的 92 个测试名全部以原文存在（`.tmp/rev043/names.txt` 逐条核对）。合并与对应：
    - server 用例集中在 `apps/server/test/authoring.isolation.test.ts` 与新增的 `authoring-ac.isolation.test.ts`（代替设计中的 `authoring-trials` / `authoring-submit` / `authoring-audit` 三个文件）；
    - `REQ-PLG-005 作者视图不含被分配审核的待审归档…` 在 db 隔离（真实定义者函数 `pkgsrc_author_chunk`；包源进程只转发数据库的结论，包源隔离测试以替身覆盖转发与重核）；
    - `REQ-EGR-005 创作实例只经中继到达…` 与 AC15 的 `NFR-SEC-008 创作实例中的插件代码连不到…` 共用 `e2e/authoring` 中一次实例内探测（智能体的 bash 进程与草稿插件代码同在实例沙箱与同一网络命名空间中），冒烟 `authoringHostIsolated` 与镜像检查另有宿主级探测；
    - `REQ-PLG-005 创作会话的级别上限为 L2…句柄显示不可用` 的 server 一半断言会话凭据在库内解析为创作类别（数据平面据此施加规则）且 server 没有句柄显示接口（ADR-0028 的显示接口尚未在 server 提供，见路线图 4.11）；
    - `REQ-PLG-005 空间关闭本地工具或没有非生产个人宿主时不能创建创作会话`：409 在 server 隔离；"本租户没有可用的非生产宿主"（唯一宿主已固定给其他租户）在 server 隔离中答 429 `personal-capacity`，部署根本没有非生产宿主时的 503 `authoring-unavailable` 由 core 单元（`runtime-pool.test.ts`：只有生产个人宿主时创作实例 503、不启动）覆盖，内核能力为假时由 kernel-dsh 能力门单元（rc.2 为假）与 `sessions.ts` 的能力分支覆盖——**偏离**；
    - 红队（安全审查记录的偏离的跟进）：未扩展 `redteam-bundle`；AC15 的三项性质由 `e2e/authoring` 的完整栈用例覆盖：连不到生产个人监听（实例内探测，含 p1 / p2 的全部个人监听）、视图外的包带不进来（视图外依赖使打包失败；篡改分块由包源对所供包文件的完整性重核拒绝——`package-source.isolation.test.ts` / `package-source-db.isolation.test.ts` 的 `integrity-mismatch`，**偏离**：完整栈未复现，实例的空闲重启与篡改竞争，没有确定的测试钩子）、不能伪造行归属（与基础组合包同名的草稿被拒；以已有行 id 插入行的草稿使该代核对失败）；
    - `NFR-PERF-006 草稿试用的耗时`：`e2e/authoring` 中单次测量（从试用请求到含草稿的代准备完成 ≤ 90 s，日志输出耗时）——**偏离**：未在 `bench:personal` 中测 P95。
  - **其他偏离**：租户设置 `authoringInstancesMax`（`PersonalSettings`）未落库，租户上限取 `AUTHORING_TENANT_MAX`（缺省 2）；保留期到期时实例已没有会话行，`authoring.closed { retention-expired }` 只写审计、不发会话事件。
  - 接口：`internal.yaml` `lastRebuild.reason` 加 `archive-inadmissible`、`draft-row-rejected`，`session-events.yaml` `instance.rebuilt.reason` 加 `member-removed`（与 core `RebuildReason` 一致）；`authoring.yaml` 登记 503 `audit-unavailable`；`SpaceConfig.authoringToolAllowlist` 的说明改为"保存时只核对结构，数据平面每次判定"。
- 2026-11-20 T007–T013 实施偏离与完整栈修复：(1) 打包沙箱脚本自建 `127.0.0.1:18082 → /run/up/pkg.sock` 转发，创作实例转发器在存在 `pkg.sock` 时转发 18082；(2) 草稿杂凑唯一只对 `purpose = 'trial'` 的 `ready` / `submitted`（试用过的同一字节可再提交，AC10）；(3) 本人草稿的归档引用没有内核版本，`compatibleWith` 对它不按内核版本过滤（行核对决定）；(4) "立即重启"引入草稿（可执行代码）后，已开的创作会话按个人实例规则结束，之后的新创作会话可用草稿工具；(5) 提交上限在打包前同步检查（429），并在提交事务中复核；(6) 草稿数量与保留期清理在对账任务中执行；(7) 冒烟 `authoringViewProbe` 只核对个人监听拒绝 `vk: author` 与伪造的作者标注被拒，"被分配审核的待审归档不在作者视图中"由 db 与完整栈隔离测试覆盖；(8) `redteam-bundle` 未扩展到创作实例；(9) 工作台未标注"需要构建，创作实例中不可用"（`me/plugins` 无该字段）；(10) 试用集的 `effective` 恒为假（界面显示"重启后可用"直到下一次读取）。
- 2026-11-19 T009 实施偏离（进行中）：(1) 草稿元数据行在授予性审计 `authoring.draft-packed` **之后**插入（审计失败即无行、无打包），代替同一事务；(2) 豁免条件的市场事实 `exemptionFacts` 放在租户市场仓储中（平台目录函数只在市场仓储调用，docs-gate 第 8 项），任何失败视为全部命中（不豁免）；(3) 重置在进程内记录"下次启动以 `member-reset` 重建"，server 在重置后、下次启动前重启会丢失该标记（风险：工作区项目配置不被隔离；成员可再次重置），实例停止本身照常；(4) 空间配置保存时只核对允许清单的结构（≤ 64 项、条目与工具名格式，400 `authoring-tool-invalid`），工具声明的核对由数据平面在每次列出与调用时进行（server 不知道工具目录）；(5) 迁移 0026 起 `guling_app` 对 `market_versions` 只有列级 select，0027 补授 `origin`、`source_draft_id` 的 select；(6) 对账在 server 启动时把本进程未持有的进行中草稿一律标 `pack-interrupted`（单 server 部署前提），之后每 10 分钟按 3 × 打包时限；(7) `PersonalHosts` 端口增加可选的 `authoringPack`、`indexPlugins`（HTTP 实现与替身），代替在组合根判断具体类。
- 2026-11-19 T003 实施偏离：草稿分块表以 `draft_id` 为键（复合外键到同成员草稿，代替按杂凑）；草稿杂凑唯一只对 `ready` / `submitted`；`personal` 实例策略约束保留 9.1 的 `baseline`；0023 的宿主级函数与执行者放置触发器改为包含 `authoring`；新增 `authoring_system_trials` 与内部 `pkgsrc_instance_archive_visible`。
- 2026-11-19 T001 实测修订：`parseInstallTarget` 的相对路径基准为 DSH 进程启动目录（相对路径一律在工作区外）、不带 `./` 的名字为 npm 包名（E1）；Creator skill 以覆盖 `skill-filesystem` 行的 `customSkillDirs` 挂载、镜像固定目录 `/opt/dsh/creator-skills`（E3）；工作区 `.npmrc` 的 `registry` 会被 pnpm 读取（E2，不影响安全）；`plugin_manager` 8 个动作全部询问（E1）。

- 2026-11-19 初稿（draft）。
- 2026-11-19 按复审修订并批准（autonomous, 2026-11-19；逐项见规格修订记录）：`review_tainted` 单一来源与递推、成员 GUC 规则、`review_trial_admissible_internal`、去掉租户参数、系统函数只读元数据、重置接口、兜底拒绝与作者侧显示、`author_member_id` 触发器、404 日志只记长度、禁止文件扩充。
- 2026-11-19 按三份设计审查与协调者决定 1–6 修订（逐项见规格修订记录）：扫描前字节只在内存（H1）；作者视图收窄、试用行授权的准备视图、依赖命中来源（M1）；包名冲突与观察行四条件（M2，内核 M3）；豁免七条件与审核污染（M3）；创作代从不构建（M4）；类别双向约束、数据平面与网关按数据库类别（M5）；禁止文件扩充（M6）；被拒草稿最小化（M7）；`plugin_manager` 全部动作与只读前提（M8，内核 M2）；L1–L10 与提示；内核 M1、M4、M5、L1–L7；文档 M1–M3、L1–L5。数据改动补充：`runtime_host_pins.host_class`、按名替换策略约束、准备记录的策略约束与 `review_tainted`、`market_versions` 插入列授权、实例复合外键与级联、成员 GUC 策略。状态仍为 draft。
- 2026-11-20 复审小修（协调者）：L1 篡改分块单元测试 `packages/core/test/authored-submission-integrity.test.ts`（改一字节、块数不符、缺块均拒绝且不插入版本）；租户设置 `authoringInstancesMax` 暂不存储，`PUT /api/admin/personal-settings` 带此字段返回 400 `invalid`（不再静默丢弃），名额取 `AUTHORING_TENANT_MAX`；`NFR-AUD-001` 测试名改为 `REQ-AUD-001`；内核 L4 实际为镜像检查断言 Creator skill 目录内容（`--dump-config` 不含该路径），`<available_skills>` 由真实 DSH 契约测试断言。
