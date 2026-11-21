---
status: approved (autonomous, 2026-11-18)
spec: 041-plugin-market
adrs: [ADR-0047, ADR-0045, ADR-0044, ADR-0016, ADR-0020, ADR-0043]
---

# 插件市场与供应链 设计

## 方案

### 1. 总览

```
平台导入（域外 pnpm plugin-archive:pack → 域内 pnpm market:import）─┐
租户上传（租户管理员，octet-stream ≤ 64 MiB）──────────────────────┤
晋升（租户签署 → 复制为平台归档）────────────────────────────────┤
                                                                  ▼
server MarketService：算 SHA-256、1 MiB 分块写库（平台行只经定义者函数）、版本 = checking、审计
  └─ MarketIntakeWorker ──mTLS──> 入库宿主 runtime-dsh-pi（HOST_CLASS=intake，只读根，无中继上游）
        1. intake-scan：scan 沙箱（无网络；只挂载本任务目录：归档、标识格式）
              /opt/guling/intake.ts → 报告（解包安全、结构、锁文件一致、依赖说明、安装脚本、
              内容 / 路径 / 提取字符串的敏感命中、分类、展示资源、文件清单、包偏移）
        2. server：模式校验 → 按偏移切片重算完整性 → 由已核对的 packages[] 生成 SBOM
        3. intake-vuln：vuln 沙箱（无网络；只挂载 SBOM 与只读漏洞库）Trivy → 漏洞清单
              （库年龄取宿主侧导入记录 vulndb_imports）
        4. server：decideIntake（core 纯函数）+ 冲突检查（按租户 id 排序取锁）
        5. intake-reference（每个有镜像的内核版本）：reference 沙箱（无网络；沙箱内 127.0.0.1:18082
              视图库只提供该归档）dsh plugin add --ignore-scripts → 核对沙箱两种策略的 --dump-config
  └─ 版本 → pending-review / needs-decision / rejected
审核人（非提交者；单管理员租户可由平台管理员兜底）批准（带杂凑）→ published（不可变）
租户管理员开放平台条目（冲突检查）；安装：plugin_installs（成员 / 空间 / 租户 + 禁用 / 停用）
成员建会话 → RuntimePool → InstallPluginSet.resolve → 9.2 准备流水线
  prepare（pkg 中继 → package-source：pkgsrc_* 在库内由准备授权推出租户与视图，检查撤回清单）
  → checkServed（可追溯；按三元组，有安装脚本的 ⊆ 已批准；构建闭包公共可核对）
  → [build：无网络、无上游、无凭据的新沙箱] → verify → 启动前复核（market_generation_admissible）→ 启动
安全撤回（同事务：revoked + 撤回清单（平台：全局；租户：本租户 + 平台请求）+ 版本审计）→ instances_with_archive 定位
  → 中断会话、停止实例（≤ 5 min，重试与告警）→ 下次启动 needsRebuild（9.2）
```

复用（宪章第 5 条）：

- **沙箱**：入库宿主就是个人宿主镜像以 `HOST_CLASS=intake` 运行；四种入库沙箱由同一个 `auxiliaryOciSpec`（规格 040）生成，不新增镜像（Trivy 二进制加进同一镜像的沙箱根，见"新增依赖"）。
- **准备与核对**：参考准备复用方言的 `addCommand` / `verifyCommand` / `parseRowList` 与启动器的核对路径；批准构建是准备流水线中的一步。
- **端口**：`EffectivePluginSetSource` 不改签名（加 `InstallPluginSet`）；`ArchiveStore` 改为异步并加视图上下文（加 `PgArchiveStore`；规格 040 修订记录已记）。
- **分类与归档**：`classify.ts`、`archive.ts` 原样复用；入库脚本在沙箱根中导入它们。
- **视图库**：包源的元数据与包文件规则抽成 `packages/core/src/dsh-plugins/registry-view.ts`，被 `apps/package-source` 与沙箱内的视图库共用。
- **审核流程与角色规则**：沿用规格 038 AC10（非作者、批准带杂凑并行锁复核、退回带意见、审计失败即失败；单人兜底的思路同 038 的租户管理员兜底）。
- **不新增服务**：入库宿主是现有个人宿主镜像的又一个实例（compose 中新增 `runtime-dsh-pi` 与其监督容器）。

### 2. 数据模型与状态机

#### 2.1 版本状态

```
checking ──通过──> pending-review ──批准──> published ──撤回──> withdrawn
  │  │                 └─退回──> returned（终态）  │                │
  │  └─需要包决定──> needs-decision ─重新检查─┐     └─────安全撤回────┴──> revoked（终态）
  └─失败──> rejected ──重新检查（仅可重试原因码）──┴──> checking
```

- 可重试原因码：`vulndb-unavailable`、`intake-timeout`、`intake-crash`、`reference-failed`、`intake-unavailable`。
- 触发器 `market_version_state_guard`（租户与平台表共用函数体）只允许上图中的转换（`rejected → checking` 另核对 `reject_code` 在可重试清单中）；`published` 之后内容列不可变（同 `plugin_versions_immutable`）。
- `checking` 记录 `intake_started_at` 与 `intake_attempts`（每次进入 `checking` 重置，≤ 2）。
- 已发布版本另有 `install_suspended`（依赖的包决定被撤销或过期，AC7 / AC8）。

#### 2.2 可见性

| 对象 | 谁可见 |
|---|---|
| 租户条目（至少一个 `published` / `withdrawn` 版本） | 本租户成员 |
| 租户版本的内容（未发布状态） | 提交者、被分配的审核人（含兜底的平台管理员，只经 `market_fallback_assignment`） |
| 租户版本的元数据行（未发布状态） | 另含本租户租户管理员 |
| 平台条目与版本（`published` / `withdrawn`） | 开放了它（或开放全部）的租户的成员；`platform_version_blocks` 中该租户的版本除外 |
| 平台版本的内容（未发布状态） | 提交者、被分配的审核人；其他平台管理员只见元数据行 |
| 包决定、包决定请求、公共注册表记录、撤回清单、漏洞库导入记录 | 平台管理员（经定义者函数） |
| `revoked` 版本与撤回清单中的杂凑 | 只在安装记录与条目详情中显示状态，不可安装、不由包源提供 |

#### 2.3 有效插件集（`packages/core/src/market/effective.ts`，纯函数 + `InstallPluginSet`）

```
rows = installs(tenant) where kind = 'install' and (scope = tenant
       or (scope = space and space_id = S)
       or (scope = member and member_id = M and space(S).allowMemberPluginInstalls))
     − 平台来源且 entry 未对本租户开放 − version.state ∉ {published, withdrawn} − blocked
     − sha ∈ revoked_archives ∪ tenant_revoked_archives(本租户)
byName = 按 package_name 分组，取 member > space > tenant 中最窄者
result = byName − disables(space = S) − disables(member = M)
```

- 每个结果映射为 9.2 的 `PluginArchiveRef`（`label` = `market:<source>/<entry>@<version>`），另带 `kernelVersions`（市场版本必有）与 `origin { source, entryId, versionId, scope }`。平台行经 `market_platform_catalog()` 读取，撤回清单经 `market_revoked_shas(杂凑[])`。
- **内核兼容**：`RuntimePool` 在调用流水线前以 `compatibleWith(set, kernelVersion, { fixturesExempt })` 去掉 `kernelVersions` 不含实例内核版本的项；`kernelVersions` 未定义视为不兼容，只有开发形态下标记为夹具的引用例外。端口签名不变。
- 读取出错 → `plugin-set-unavailable`。开发形态下与 `FixturePluginSet` 取并集（`UnionPluginSet`，按杂凑去重；同名根包冲突时夹具让位于安装并告警）。

### 3. 核心领域（`packages/core/src/market/`，新目录；不依赖 `@deepseek-ai/*` 与 `kernel-dsh`）

- `types.ts`：`MarketSource`、`VersionState`、`RETRYABLE_REJECT_CODES`、`Triple`、`IntakeReport`（与入库脚本输出同一模式，`report-schema.ts` 以手写校验函数严格校验：未知键、类型、长度与条数上限、报告总长 ≤ 8 MiB）。
- `intake-decision.ts`（纯函数）：
  - `decideIntake(report, vulns, ctx) → { outcome, codes[], requests[] }`，`ctx = { entryPackageName, decisions, registryRecords, conflicts, now }`；
  - `rootOf(report)`：只取 `manifest.root`，其名须等于 `entryPackageName`；
  - `decideSensitive(findings, root, decisions, registry)`：按三元组归属、完整清单；路径与提取字符串的命中同样计入；
  - `decideBuilds(packages, decisions, registry)`：有安装脚本的包须有批准；有安装脚本的归档中**每个包**都须在公共注册表记录中且三元组一致，否则 `build-closure-unverifiable`（方案 B）；
  - `decideVulns(vulns, decisions, registry, now)`：接受须未过期（`expires_at > now`），严重级别须有第二确认人；
  - 任何"需要包决定"的三元组都必须在公共注册表记录中，否则直接拒绝。
- `sbom.ts`：由已核对的 `packages[]` 生成 CycloneDX 1.5 JSON（组件：名、版本、`pkg:npm` purl、`hashes` 取完整性值），确定性输出。
- `conflicts.ts`：`comparisonSet` 的状态定义（`pending-review`、`needs-decision`、`published`、`withdrawn`、`revoked`）与 `nameVersionConflicts(candidate, set)`，入库、开放、发布三处共用；`lockOrder(tenantIds)` 返回排序后的锁键（平台锁固定排在最前）。
- `display.ts`：`sanitizeMarkdown`、`validateSanitizedMarkdown`、`checkSvg`（PX-E11 白名单）、`checkPng`（只允许 `IHDR`、`PLTE`、`IDAT`、`IEND`、`tRNS`）、`isNestedArchive`（扩展名与文件头）。
- `market-service.ts`：条目、提交、审核人指派与改派（含兜底核对）、批准 / 退回、重新检查、撤回、开放、晋升、包决定、导入；所有写操作在 `inTenant` 事务内与审计同时提交（ADR-0016）；条目文本、意见、理由、撤回原因写入前经 `sensitiveFindings` 与登记格式检测；授权经 `authz.ts` 新动作 `market.*`。
- `intake-worker.ts`：领取 `checking` 版本（每租户与平台各一个咨询锁，全局并发 ≤ `MARKET_INTAKE_CONCURRENCY`），调用入库宿主端口 `IntakeHost { scan, vuln, reference, readFile }`，按第 1 节的步骤推进；超时与重试见规格边界情况；报告异常或崩溃即请求宿主回收。
- `installs.ts`：`InstallService`（规格 AC14、AC16）与 `InstallPluginSet`。
- `revocation.ts`：
  - `RevocationService.revoke(source, versionId, reason)`：一个事务内 `revoked` + 撤回清单（平台版本写全局 `revoked_archives`；租户版本只写本租户 `tenant_revoked_archives`，另登记 `platform_revocation_requests` 并告警 `market.revocation-escalation`）+ 版本级审计（失败即整体失败）；提交后：`instances_with_archive(杂凑, 租户?)` 定位（平台撤回跨租户，租户撤回只在本租户） → 每个实例以其租户上下文中断会话（会话事件 `plugin.revoked`）并经 `RuntimePool` 的停止路径停止 → 按租户写 `market.revocation-applied`（失败只重试并告警，不阻断前两步）→ 平台撤回时通知同杂凑其他行的维护者（只含接收方自己的版本 id）；
  - 每 `MARKET_REVOKE_SWEEP_S` 重扫两级撤回清单中**每一个**尚未清空（`cleared_at` 为空）的杂凑，不设时间窗，直到 `instances_with_archive` 为空时写 `cleared_at`；超过 `MARKET_REVOKE_DEADLINE_S` 告警 `market.revocation-overdue`；
  - 端口 `RevocationListener { onRevoked(sha256) }`，9.3 注册个人实例监听者。
  - 按租户审计 `market.revocation-applied` 写入失败时进入**内存中的**重试队列，每次重扫重写；server 重启即丢失队列中的审计（撤回本身——状态、撤回清单、版本级审计——已同事务提交，实例停止与包源拒绝照常生效；丢失的只是这条按租户的审计，告警日志保留）。
- `dsh-plugins/preparation.ts` 改动：`checkServed(served, set, builds)`：
  - 每个取得的包按（名、版本）在视图归档中找出完整三元组；同一三元组在多个归档中出现时 `hasInstallScript` 取并集；
  - 有安装脚本的三元组集合 ⊆ 已批准集合，否则 `build-not-approved`；该代要构建时，**该代取得的每个包**都须在公共注册表记录中且三元组一致，否则 `build-closure-unverifiable`；
  - 返回 `builds[]`（逐个列出的三元组）。批准与记录由流水线经 `market_build_admission(三元组[])` 读取，出错即拒绝。
- `dsh-plugins/pipeline.ts` 改动：`prepare` 成功且 `builds` 非空 → 宿主 `build`（失败即 `build-failed`，同准备失败的重试规则）→ `verify`；启动前（含崩溃恢复）调用 `market_generation_admissible(实例, 代)`，为假即按"可执行归档离开"重建（`rebuild_reason = 'archive-inadmissible'`）。
- `dsh-plugins/registry-view.ts`：从 `apps/package-source/src/server.ts` 抽出的注册表规则。

### 4. 入库宿主与入库沙箱（`apps/runtime-host`，`HOST_CLASS=intake`）

#### 4.1 宿主形态

- 同一个个人宿主镜像（每个受支持内核版本一个；开发形态只有 rc.1），环境 `HOST_CLASS=intake`：不接受任何实例操作（409 `intake-host`），不开中继上游（设置即启动失败），不登记宿主固定，没有标注密钥与任何服务凭据。容器根文件系统只读，任务目录在 tmpfs 上。
- 控制接口沿用个人宿主的 mTLS（宿主清单 `personal-hosts.json` 中 `class: intake`、`kernelVersion`）。
- 任务目录 `/var/lib/guling/i/<job>/`（`in/archive`、`in/formats.json`、`in/sbom.json`、`prep/`、`verify/`），由 fsops 建立，**每个沙箱只挂载本任务目录**；任务结束即整体删除，宿主重启时清空。每宿主同时 ≤ 2 个任务。
- **回收**：任务返回 `intake-report-invalid` 或 `intake-crash` 后、以及每 `INTAKE_HOST_RECYCLE_JOBS` 个任务后，server 把该宿主标为排空，等待进行中的任务结束后经监督容器重启宿主（清空 tmpfs 与 runsc 状态），之后才派发新任务。因 `intake-report-invalid` / `intake-crash` 回收时，与该任务在同一宿主上时间重叠的任务（按开始与结束时间）的结果在写库前丢弃，版本回到待领取并在重启后的宿主上重新运行（不计入 `intake_attempts`）。

#### 4.2 启动器新操作（固定形式，多余字段即拒绝）

| `op` | 参数 | 行为 |
|---|---|---|
| `intake-scan` | `job`、`limits` | `scan` 沙箱：无网络（空网络命名空间、无套接字）、本任务 `in/` 只读、512 MiB / 128 pids / 1 核、120 s；运行 `/opt/guling/intake.ts`；stdout ≤ 8 MiB 按模式解析；失败只返回原因码 |
| `intake-vuln` | `job` | `vuln` 沙箱：无网络、只读挂载 `in/sbom.json` 与漏洞库目录，**不挂载归档**；运行 `/opt/trivy/trivy sbom --offline-scan --skip-db-update --cache-dir /vulndb --format json /in/sbom.json`；stdout ≤ 8 MiB |
| `intake-reference` | `job`、`root { name, version }`、`policies[]` | ① `reference` 沙箱：无网络、本任务新建的 `prep/` 读写、`in/archive` 只读；`prep-runner.ts` 先起 `/opt/guling/view-registry.ts`（127.0.0.1:18082，只提供 `in/archive`），再执行方言 `addArgs`（形状核对同 9.2，`--registry` 只能是该地址，必带 `--ignore-scripts`）；pnpm 配置同 9.2（`engineStrict: true`）；② 每个策略一次核对沙箱（同 9.2 `verify`）；返回退出状态、引擎错误标志与各策略 stdout |
| `intake-read-file` | `job`、`package { name, version }`、`path` | `read-file` 沙箱：无网络、`in/archive` 只读，只取一个文件 ≤ 1 MiB，以 base64 返回；路径已由 server 与已存文件清单逐字比对 |
| `build`（个人宿主） | `id`、`generation`、`packages[]`（三元组，≤ 32） | 新沙箱：只挂载 `prep/g<generation>/` 读写、**不挂载 `upp/` 与任何上游**、不注入任何凭据；执行方言 `buildArgs(packages)` 的固定形状（T001 E2：`rebuild <名…> --config.allowBuilds=<名@版本 JSON>`）；不启用 `hoist: false`（T001 E2：DSH 的 profile 为 `nodeLinker: hoisted`，提升设置不起作用）；300 s；之后 fsops 以常量重写 HOME 中的 pnpm 配置（不读取原内容）；只返回退出状态与耗时 |

- 视图库运行在不可信内容的同一沙箱中，其结论不作判定依据：参考行只是一致性数据（"非审核依据"），真正的可追溯核对在实例准备时由中继完成（规格 040 AC5）。
- 镜像沙箱根新增：`/opt/guling/intake.ts`、`/opt/guling/view-registry.ts`、`/opt/guling/core/`（`dsh-plugins/*.ts`、`market/display.ts`、`market/report-schema.ts`、`egress-guard.ts` 与敏感数据检测的副本）、`/opt/trivy/trivy`。

#### 4.3 `sandbox/intake.ts`（由原型 `px-gates-b/sandbox/intake.mjs` 改写）

1. **加固**：一切不可信 JSON 以 `JSON.parse` 的 reviver 拒绝 `__proto__`、`constructor`、`prototype` 键并复制为无原型对象；不对不可信数据做合并、展开或 `Object.assign`；输出对象由脚本自己的字面量构造。
2. 读 `in/archive`（≤ 64 MiB）；外层 tar 解包安全；记录每个包文件数据在外层 tar 中的偏移与长度。
3. 每个包：≤ 16 MiB；完整性；gunzip（输出上限 64 MiB）；内层 tar 解包安全；全部条目在唯一 `package/` 前缀下；`package.json` 名、版本、基名；依赖说明（每个包）；`hasInstallScript`（内容）；`bundleDependencies`。
4. 依赖闭包与**锁文件一致**：锁文件中的三元组集合须等于 `packages[]` 的三元组集合。
5. 敏感数据：每个文件的内容、**每个条目路径**、每个将离开沙箱的提取字符串；记录（包序号、位置、规则、次数）；路径命中以 `<redacted-path-N>` 与路径的 HMAC-SHA-256（密钥取自 `in/path-hmac.key`，每部署一个，由 server 写入本任务目录）代替该路径在输出中的一切出现；含命中的提取字符串以占位代替；条数上限 50 000。
6. 分类：每个声明 `dsh.bundle` 的包调用 `classifyPackage`，汇总 `classifyArchiveFiles`；审核提示（网络地址与主机名、`child_process` / `node:vm`、`@deepseek-ai/`、`dsh.client`、`dsh-commands`、嵌套压缩内容）。
7. 展示资源：`README.md` → `sanitizeMarkdown`；`icon.svg` / `icon.png` → `checkSvg` / `checkPng`。
8. 输出报告。任何异常 → 非零退出 + 原因码（不输出异常文本），server 记为 `rejected: intake-crash`。

#### 4.4 server 对报告的复核

- 模式校验；报告中的归档杂凑等于库中杂凑；对每个包从库中按偏移切片计算完整性，须等于报告值；展示资源与提取字符串再经校验函数与敏感数据检测；文件清单路径只保存报告给出的形式（含占位）。
- 由复核后的 `packages[]` 生成 SBOM 交给 `intake-vuln`；漏洞库年龄取 `vulndb_imports` 最新一条（宿主侧导入记录）。
- 任何不符 → `rejected: intake-report-invalid`、告警并回收入库宿主。

### 5. 包源（`apps/package-source`）

#### 5.1 端口与 `PgArchiveStore`

- **`ArchiveStore` 改为异步**（规格 040 端口的修订）：

  ```ts
  interface ViewContext { tenantId: string; instanceId: string; hostId: string; generation: number }
  interface ArchiveStore {
    get(ctx: ViewContext, sha256: string): Promise<StoredPackage[] | undefined>;
    visibleTo(ctx: ViewContext, sha256: string): Promise<boolean>;
    packageFile(ctx: ViewContext, sha256: string, name: string, version: string): Promise<Buffer | undefined>;
  }
  ```

  `FixtureArchiveStore` 以已解决的 Promise 实现并忽略上下文（行为不变）。处理器总是传入第 2 步授权得到的上下文。
- `PgArchiveStore`：上下文任一字段缺失或杂凑不是 64 位小写十六进制即抛错（请求 503）；调用 `pkgsrc_archive_index(实例, 宿主, 代, 杂凑)` 与 `pkgsrc_archive_chunk(实例, 宿主, 代, 杂凑, 序号)`。两个函数在库内以与 `auth_pkg_instance` 相同的条件得到租户与授权视图，要求杂凑在视图中，再经 `market_archive_visible(租户, 杂凑)`；返回的租户须等于上下文中的租户，否则抛错。
- `packageFile`：按索引中的偏移与长度读取覆盖的分块，拼接切片，交给处理器按完整性重核。
- 缓存只存分块字节（键为杂凑，内容不可变，上限 `PACKAGE_SOURCE_CACHE_MB`）；可见性每次请求以数据库为准。
- `CompositeArchiveStore`（`db+fixtures`）：先查数据库，再查夹具。

#### 5.2 处理器

- 9.2 的处理流程不变；第 3 步改为 `await store.visibleTo(ctx, sha)`，不可见即 403 `archive-not-visible`；第 4、5 步改用 `registry-view.ts`。

### 6. server

- **组合根**：`MarketService`、`MarketIntakeWorker`、`InstallService`、`InstallPluginSet`（替换 `NoPlugins`）、`RevocationService`（注册个人实例监听者）；开发形态下 `UnionPluginSet(InstallPluginSet, FixturePluginSet)`。
- **仓储**：`PgMarketRepository`（租户表，`inTenant`）、`PlatformMarketRepository`（**只调用平台定义者函数**，`guling_app` 对平台表没有表权限）、`PgInstallRepository`。docs-gate 静态检查：平台函数名（`platform_*`、`market_platform_*`、`market_fallback_*`、`instances_with_archive`）只出现在这三个仓储、`intake-worker.ts`、`revocation.ts` 与迁移中；平台表名只出现在迁移中。
- **兜底审核**：指派时调用 `market_assign_reviewer(p_actor, p_version, p_reviewer)`（定义者函数）：核对指派人权限、审核人不是提交者；审核人是平台管理员时另核对本租户没有提交者以外的在职租户管理员，写 `fallback_review = true`。兜底审核请求先调用 `market_fallback_assignment(p_member, p_version)` 得到（租户、版本），再在**该租户**的上下文中执行；仓储方法在兜底上下文中只接受这一版本 id，其他一切查询抛错（仓储单元测试 `apps/server/test/market-repo.test.ts` · `REQ-PLG-004 兜底上下文中仓储拒绝该版本以外的一切查询`）。
  - **修订注记（2026-11-21，规格 045 / 迁移 0029）**：兜底指派自此只经 null 分支——租户接口的审核人参数为 `platform-fallback`（或作者路径的 null），由 `market_assign_reviewer` 在数据库中选出一名在职、非提交者的平台管理员，且只在本租户没有其他在职租户管理员时成立；租户调用者直接传入平台管理员的成员 id 一律 400 `reviewer-invalid`。兜底审核人的成员 id 只对其本人返回（列表、详情、上传 201 与幂等 200、改派后的读取对租户管理员、提交者与其他平台管理员均为 null），审计行记录实际指派的审核人。见规格 045 设计 2.8、2.9。
- **上传**：路由对 `application/octet-stream` 流式计算杂凑并分块写入，超过上限立即 413；单租户同时进行的上传 ≤ 2。
- **空间配置**：`SpaceConfig.allowMemberPluginInstalls`（缺省 `true`）。
- **标识格式**：生产（`NODE_ENV=production` 且无 `GULING_DEV_BUILD`）下 `IDENTIFIER_FORMATS` 必须显式设置（`none` 表示空集），否则启动失败；启动时取模型网关健康接口的 `identifierFormatsSha256` 与本地比较，不一致或取不到即入库暂停（`intake-unavailable`）并告警，每 60 s 重试。
- **授权动作**（`authz.ts`）：`market.tenant.manage`、`market.platform.manage`、`market.review`（被分配的审核人且非提交者 / 签署人 / 原提交者）、`market.install.member` / `.space` / `.tenant`、`market.browse`。

### 7. 工具

- `tools/plugin-archive`（由 `tools/plugin-fixtures` 的打包部分提取，夹具构建改为调用它）：`pack <包说明>`（域外）→ `<sha>.garchive` + `<sha>.registry.json`；`import <归档> --expect-sha <杂凑> --entry <json> --server <url> --token-file <路径>`（`pnpm market:import`）；`registry-import <记录文件>`。
- `pnpm market:vulndb import <tar>`：只接受包含预期常规文件（`trivy.db`、`metadata.json`）的 tar，拒绝链接、目录穿越与其他文件；写入卷 `market-vulndb`（入库宿主只读挂载）；经平台管理员接口登记一条 `vulndb_imports`（摘要、操作者、导入时间、`metadata.json` 中的 `UpdatedAt`）。开发形态由 `tools/stack` 在宿主有外网时用锁定摘要的 Trivy 容器下载后走同一导入命令（同规格 029）。
- 夹具新增：`market-canary`（Host 工具 `canary_ping`、skill `canary-skill`、加载时写标记到 `$HOME/.guling-canary`、`$DSH_HOME/skills/canary-planted/SKILL.md` 与工作区 `.agents/skills/canary-ws/SKILL.md`）；`intake-canary`（Host 代码顶层、`!!js` 与 `bin` 中各写一个标记，供 AC11 的"add 与核对都不执行"）；`build-closure`（一个已批准构建的包依赖一个不在公共注册表记录中的包，供 AC13）。

### 8. compose 与 `tools/stack`

- **新服务** `runtime-dsh-pi`（个人宿主镜像，`HOST_CLASS=intake`，`read_only: true`，任务目录 tmpfs）与 `runtime-dsh-pi-sup`：只加入新的内部网络 `kernel-pi`（`internal: true`，server 另加入），不加入 `kernel-p*` 与 `app`；只读挂载卷 `market-vulndb`。
- **package-source**：`PACKAGE_SOURCE_STORE=db+fixtures`（开发 compose）。
- **server**：`MARKET_*`、`IDENTIFIER_FORMATS`（与网关同源生成）；**model-gateway**：健康接口报告 `identifierFormatsSha256`。
- **`tools/stack`**：宿主清单加入 `runtime-dsh-pi`；漏洞库准备；冒烟三项（规格 AC24）；compose 测试：入库宿主网络、只读根、没有中继上游环境变量。

### 9. 钩子（后续步骤）

- **9.4**：目录、详情、安装、`me/plugins` 接口；详细介绍按不可信文本渲染白名单 Markdown。
- **9.5**：`market_archive_visible` 的创作实例分支（作者自己的与被分配审核的待审归档）；`MarketService.submit` 的第三条路径；审核人在创作实例中试用。
- **9.6**：条目类别 `data`；`RevocationListener` 加入数据插件运行器；参考准备记录的 MCP 服务器定义用于数据插件行替换；运行器安装的"锁文件恰等于归档锁文件"。
- **9.7**：控制台页面；按成员停用单行。

### 10. 原型到产品的对应

| 原型（`experiments/px-gates-b/`） | 产品位置 | 改动（含 ADR-0047"规格不得照搬"的五项） |
|---|---|---|
| `sandbox/intake.mjs` 的 `parseTar` 与解包规则 | `sandbox/intake.ts` | 唯一 `package/` 前缀（H1）；完整拒绝清单不截断；原型污染防护；失败只给原因码 |
| `intake.mjs` 的敏感数据扫描 | `intake.ts` + `market/intake-decision.ts` | 按三元组归属（H2）；完整清单（H2）；路径与提取字符串也扫描；报告不含命中文本 |
| `intake.mjs` 中 `isRoot` 取包顺序 | `rootOf` | 根包只取 `manifest.root` 并须等于条目根包名（H2） |
| `intake.mjs` 只对根包解析补丁 | `classifyPackage` 对每个声明 `dsh.bundle` 的包 | L5 |
| `intake.mjs` 的 SVG 白名单 | `market/display.ts` `checkSvg` | 同一白名单；server 复核；PNG 辅助块被拒 |
| `market.ts` 的 `collisions` | `market/conflicts.ts` | 三处共用的比较集合；排序取锁 |
| `market.ts` 的 `startPkgSource` | `dsh-plugins/registry-view.ts` | 抽为库，包源与沙箱视图库共用 |
| 内存归档表与 `opened` 集合 | 迁移 0025 | 平台表只经定义者函数；分块存储；撤回清单 |
| `e11.ts` 的参考准备（经中继） | `intake-reference`（沙箱内回环视图库） | 无网络、候选不离开任务目录 |
| `e11.ts` 的批准构建 | 启动器 `build` + 方言 `buildArgs` | 子集与闭包核对；无上游、无凭据；T001 E2 决定命令形式 |

## 接口改动（只列出，实施的第一批任务修改 YAML 后运行 `pnpm gen:contracts`）

- **`docs/04-api/openapi/internal.yaml`**（`x-req` 标注 REQ-PLG-002 / 003 / 004 / 006）：
  - 成员：`GET /api/market/entries`（`q`、`source`、`category`、`label`、`sort`、`cursor`）；`GET /api/market/entries/{source}/{entryId}`；`GET /api/me/plugins?spaceId=`；`POST /api/market/installs`、`PATCH /api/market/installs/{installId}`、`DELETE /api/market/installs/{installId}`；`POST /api/market/disables`（`{ scope: space | member, spaceId?, packageName }`）、`DELETE /api/market/disables/{id}`；安装类响应含 `impact { executable, rebuildOnNextStart, affectedInstances? }`。
  - 租户管理员：`POST /api/admin/market/entries`（含 `kind`）；`POST /api/admin/market/entries/{entryId}/versions`（`application/octet-stream`，查询参数 `reviewerId`）；`GET /api/admin/market/versions`（元数据行）；`GET /api/admin/market/versions/{versionId}`（提交者与审核人得到入库报告、文件清单、参考行与继承的包决定，维护者只得到元数据行）；`GET .../file?package=&version=&path=`；`POST .../reviewer`；`POST .../decision`（`{ decision, archiveSha256, comment? }`）；`POST .../recheck`；`POST .../withdraw`（`{ reason, security }`）；`POST .../promote`（`{ consent: true, attribution }`）；`POST /api/admin/market/platform-openings`（`{ entryId }` 或 `{ all: true, confirm: true }`）、`DELETE /api/admin/market/platform-openings/{id}`；`GET /api/admin/market/platform-entries`。
  - 平台管理员另有：`GET /api/platform/market/revocation-requests`、`POST .../revocation-requests/{sha256}/resolve`（`{ action: revoke | dismiss, reason }`；`revoke` 时选择一个平台版本或只登记全局清单）。
  - 平台管理员：`POST /api/platform/market/imports`（查询参数 `expectSha256`、`entry`、`reviewerId`）；`POST /api/platform/market/registry-records`；`POST /api/platform/market/vulndb-imports`；`GET /api/platform/market/versions`、`GET .../{versionId}`、文件、`reviewer`、`decision`、`recheck`、`withdraw`；`GET /api/platform/market/package-requests`；`POST /api/platform/market/package-decisions`（`{ kind, name, version, integrity, detail, reason, compensatingControl?, expiresAt? }`）、`POST /api/platform/market/package-decisions/{id}/confirm`（严重漏洞的第二确认）、`DELETE /api/platform/market/package-decisions/{id}`。
  - 兜底审核：`GET /api/platform/market/tenant-reviews`、`GET /api/platform/market/tenant-reviews/{versionId}`、文件、`POST .../decision`。
  - `SpaceConfig.allowMemberPluginInstalls`（布尔，缺省 `true`）。
  - 错误码登记：400 `confirm-required`、`reviewer-invalid`、`comment-sensitive`、`text-sensitive`、`kind-unsupported`；403 `market-forbidden`；404 `entry-not-found`、`version-not-found`；409 `name-version-conflict`、`package-name-installed`、`version-not-installable`、`archive-sha-mismatch`、`version-exists`、`state-conflict`；413 `archive-too-large`；503 `plugin-set-unavailable`（已有）、`intake-unavailable`。
- **`docs/04-api/openapi/runtime-host.yaml`**：`POST /intake/scan`、`POST /intake/vuln`（SBOM）、`POST /intake/reference`（`{ job, runs, env, verify[] }`）、`POST /intake/read-file`、`POST /intake/done`（`{ job }`，删除任务目录）；`POST /instances/{instanceId}/build`（`{ generation, exec, packages }`，`exec` 为方言 `buildArgs` 的固定形状），422 `build-failed`；实例类接口在入库宿主上 409 `intake-host`；错误响应只有原因码。
- **`docs/04-api/openapi/package-source.yaml`**：403 增加 `archive-not-visible`。
- **`docs/04-api/openapi/model-gateway.yaml`**：健康接口增加 `identifierFormatsSha256`。
- **`docs/04-api/asyncapi/session-events.yaml`**：新增 `plugin.revoked`（`{ entryTitle, versionLabel, sha256 }`）。

## 数据改动

迁移 `packages/db/migrations/0025_plugin_market.sql`，随后运行 `pnpm db:docs`。全部新函数 `set search_path = pg_catalog, public, pg_temp`，`revoke execute … from public` 后只授予所列角色。**平台表 `revoke all … from public`，不授予任何角色**（先例 `handle_key_fingerprints`），只经下列定义者函数访问。

**平台表**（无 `tenant_id`、无 RLS）：

| 对象 | 说明 | 级别 / 加密 |
|---|---|---|
| `platform_plugin_entries` | `id uuid pk`；`package_name text unique`（npm 包名正则，≤ 214）；`title`（1–60）、`description`（≤ 300）；`categories text[]`（≤ 8）、`labels text[]`（≤ 16）；`kind text default 'dsh' check (kind in ('dsh'))`；`author_label`（1–80；晋升且 `attribution = neutral` 时为"租户提交"）；`source in ('guling','promotion')`；`created_by uuid → members(id)`；`created_at`；`status in ('active','retired')` | L1 加密:否（文本写入前经敏感数据检测） |
| `platform_plugin_versions` | `id`；`entry_id`；`version text`（semver，≤ 64），唯一 `(entry_id, version)`；`archive_sha256 bytea unique`；`archive_bytes integer`（≤ 67108864）；`state`；`reject_code text`；`install_suspended boolean default false`；`submitted_by`、`reviewer_id`、`decided_by`、`decided_at`；`check (reviewer_id <> submitted_by and reviewer_id is distinct from consent_by and reviewer_id is distinct from source_submitted_by)` | L1 加密:否 |
| 同上，内容列 | `intake jsonb`（报告摘要，不含命中文本，≤ 2 MiB）；`files jsonb`（文件清单，路径命中以占位，≤ 8 MiB）；`packages jsonb`（三元组、文件名、偏移、长度、`hasInstallScript`、依赖说明、`package.json` 子集）；`sbom_sha256 bytea`；`vulndb_import_id uuid`；`executable_static`、`has_skills`、`skills jsonb`、`categories_detected text[]`；`reference_rows jsonb`（一致性数据）、`mcp_servers jsonb`（参考准备记录的 MCP 服务器定义，9.6 钩子）、`kernel_versions text[] not null`；`readme text`（≤ 64 KiB）；`icon bytea`（≤ 256 KiB）、`icon_type in ('png','svg')` | L1 加密:否 |
| 同上，审核与撤回列 | `decision_comment text`（≤ 500）、`withdrawn_reason text`（≤ 200）：写入前经敏感数据检测 | L2 加密:否 |
| 同上 | `withdrawn_by`、`withdrawn_at`、`revoked_at`；`source_tenant_id`、`source_version_id`、`source_submitted_by`、`consent_by`、`consent_at`、`attribution in ('neutral','tenant')`；`intake_started_at`、`intake_attempts`（0–2）；`created_at`、`published_at` | L1 加密:否 |
| `platform_archive_chunks` | `archive_sha256`、`seq`（0–63）、`data`（≤ 1 MiB）；主键 `(archive_sha256, seq)` | L2 加密:否（插件代码；入库扫描保证不含敏感数据） |
| `plugin_package_decisions` | `id`；`kind in ('sensitive-exemption','vuln-acceptance','build-approval')`；`name`、`version`、`integrity`；`detail jsonb`（豁免：命中清单（位置、规则、次数）；漏洞：编号与级别；构建：脚本键）；`detail_sha256`；`reason`（1–500）；`compensating_control text`（漏洞接受必填，1–500）；`expires_at timestamptz`（漏洞接受必填，≤ 决定时间 + 90 天）；`decided_by`、`decided_at`；`second_approver uuid`、`second_approved_at`（严重漏洞必填，不得等于 `decided_by`）；`revoked_by`、`revoked_at`；部分唯一索引 `(kind, name, version, integrity, detail_sha256) where revoked_at is null` | reason、compensating_control L2 加密:否（写入前检测）；其余 L1 加密:否 |
| `plugin_package_requests` | `kind`、`name`、`version`、`integrity`、`detail jsonb`、`detail_sha256`、`first_at`、`last_at`、`count`；主键 `(kind, name, version, integrity, detail_sha256)`；只登记公共注册表记录中的三元组 | L1 加密:否 |
| `public_registry_records` | `name`、`version`、`integrity`、`registry text`、`imported_by`、`imported_at`；主键 `(name, version)`；同一 `name@version` 不同完整性值的导入被拒 | L1 加密:否 |
| `revoked_archives` | 全局撤回清单（只由平台撤回写入）：`archive_sha256 bytea primary key`、`version_id uuid`、`revoked_by`、`revoked_at`、`reason_sha256`、`cleared_at` | L1 加密:否 |
| `platform_revocation_requests` | 租户撤回登记的平台撤回请求：`archive_sha256 bytea primary key`、`first_at`、`last_at`、`count`、`resolved_at`、`resolved_by`（不含租户信息） | L1 加密:否 |
| `vulndb_imports` | `id`、`digest bytea`、`updated_at_db timestamptz`（库的 `UpdatedAt`）、`imported_by`、`imported_at` | L1 加密:否 |

**租户表**（带 `tenant_id`，`enable` + `force` RLS，策略 `using` / `with check` 同 0022）：

| 对象 | 说明 | 级别 / 加密 |
|---|---|---|
| `market_entries` | 同平台条目的列（无 `source`、`author_label`），唯一 `(tenant_id, package_name)` | L1 加密:否 |
| `market_versions` | 同平台版本的列（无来源与签署列；另有 `promoted_version_id`、`fallback_review boolean not null default false`）；复合外键 `(tenant_id, submitted_by) → members`；`reviewer_id` 不设外键，由定义者触发器 `market_versions_reviewer_guard` 核对：`fallback_review` 为假时是本租户在职租户管理员，为真时是在职平台管理员且本租户没有提交者以外的在职租户管理员；两种情况都不等于提交者 | 同平台版本 |
| `market_archive_chunks` | `tenant_id`、`archive_sha256`、`seq`、`data`；主键 `(tenant_id, archive_sha256, seq)` | L2 加密:否 |
| `tenant_revoked_archives` | 租户撤回清单：`tenant_id`、`archive_sha256`、`version_id`、`revoked_by`、`revoked_at`、`cleared_at`；主键 `(tenant_id, archive_sha256)` | L1 加密:否 |
| `platform_entry_openings` | `id`、`tenant_id`、`entry_id uuid null`（空 = 开放全部；存在性由定义者触发器核对）、`opened_by`、`opened_at`；唯一 `(tenant_id, entry_id) nulls not distinct` | L1 加密:否 |
| `platform_version_blocks` | `tenant_id`、`version_id`、`conflicts text[]`、`created_at`；主键 `(tenant_id, version_id)` | L1 加密:否 |
| `plugin_installs` | `id`、`tenant_id`；`kind in ('install','disable')`；`scope in ('tenant','space','member')`；`space_id`、`member_id`（范围组合约束）；**复合外键** `(tenant_id, space_id) → spaces`、`(tenant_id, member_id) → members`、`(tenant_id, created_by) → members`；`source`、`entry_id`、`package_name`、`version_id`、`archive_sha256`；`created_by`、`created_at`、`updated_by`、`updated_at`；唯一 `(tenant_id, kind, scope, space_id, member_id, package_name) nulls not distinct`；`scope = 'member'` 时 `member_id = created_by`（检查约束）；定义者触发器 `plugin_installs_guard` 核对 `entry_id` / `version_id` 属于所指来源、版本已发布且未暂停安装（平台来源另核对已开放、未阻断）、`archive_sha256` 等于版本行且**不在 `revoked_archives` 与本租户 `tenant_revoked_archives` 中** | L1 加密:否 |

**定义者函数**（`security definer`；"系统"指只由入库与撤回模块调用，静态检查锁定）：

| 函数 | 授予 | 说明 |
|---|---|---|
| `market_archive_visible(p_tenant, p_sha)` | 无（内部） | 租户归档（该租户、`published` / `withdrawn`）或平台归档（同状态、已开放、无阻断行）；杂凑不在 `revoked_archives`，也不在该租户的 `tenant_revoked_archives`；租户 `active` |
| `pkgsrc_archive_index(p_instance, p_host, p_generation, p_sha)`、`pkgsrc_archive_chunk(…, p_seq)` | `guling_pkgsrc` | 以 `auth_pkg_instance` 的条件推出租户与视图，杂凑须在视图中（64 位十六进制，否则抛错），再 `market_archive_visible`；返回租户、包索引 / 分块 |
| `market_platform_catalog()` | `guling_app` | 以 `app.tenant_id` 返回本租户可见的平台条目与已发布 / 撤回版本（不含文件清单与分块），并给出 `blocked` |
| `market_revoked_shas(p_shas bytea[])` | `guling_app` | 以 `app.tenant_id` 返回其中在全局或本租户撤回清单中的杂凑 |
| `market_generation_admissible(p_instance, p_generation)` | `guling_app` | 以 `app.tenant_id`：该代准备记录中的每个归档都 `market_archive_visible`；夹具归档只按**准备记录上**的标记放行（`profile_preparations.plugins[].fixture`，由流水线在开发形态下写入），从不取自调用参数或会话设置 |
| `market_build_admission(p_triples jsonb)` | `guling_app` | 返回每个三元组是否有有效 `build-approval`、是否在公共注册表记录中（调用方对该代取得的全部包调用） |
| `instances_with_archive(p_sha, p_tenant)` | `guling_app`（系统） | 返回当前挂载代或进行中准备的记录含该杂凑的个人实例（租户、实例）；`p_tenant` 为空时跨租户（只用于平台撤回），否则只在该租户 |
| `market_opening_tenants(p_entry_id)` | `guling_app`（系统） | 开放了该条目或开放全部的活跃租户 |
| `market_assign_reviewer(p_actor, p_version, p_reviewer)` | `guling_app` | 以 `app.tenant_id`；兜底条件核对；写审核人与 `fallback_review` |
| `market_fallback_assignment(p_member, p_version)`、`market_fallback_assignments(p_member)` | `guling_app` | 只在调用的成员是在职平台管理员、是该版本的兜底审核人、版本 `pending-review` 时返回（租户、版本）；后者列出本人的兜底待办（元数据行） |
| `platform_market_*(p_actor, …)` | `guling_app` | 平台管理员操作：建条目、导入版本与分块、指派、批准 / 退回、撤回、重新检查、包决定（建立、第二确认、撤销）、公共注册表记录与漏洞库导入、读取（内容只对提交者与审核人）；函数内核对 `p_actor` 是在职平台管理员（否则 `42501`） |
| `platform_intake_*(…)` | `guling_app`（系统） | 领取 / 推进平台版本入库、读取平台归档分块、写入报告与结果、登记包决定请求 |
| `platform_revocation_*(…)` | `guling_app`（系统） | 写全局撤回清单（只在平台撤回）、登记与处理平台撤回请求、列出未清空的杂凑、写 `cleared_at` |
| `platform_decision_suspend(p_decision)` | `guling_app`（系统） | 包决定被撤销或过期时，把依赖它的已发布版本（平台与各租户）标 `install_suspended` 并返回受影响的（租户、版本）供通知；由撤销接口与过期定时任务调用 |
| `platform_version_publish_blocks(p_version)` | `guling_app`（系统） | 发布时按开放租户计算冲突并写阻断行 |
| `market_platform_offer(p_actor)` | `guling_app` | 以 `app.tenant_id`；`p_actor` 须是本租户管理员（否则 `42501`）；列出有已发布 / 撤回版本的活跃平台条目、本租户开放记录与阻断行 |
| `market_conflicts(p_candidate, p_exclude_entry)`、`market_opening_conflicts(p_entry)` | `guling_app`（系统） | 以 `app.tenant_id` 的比较集合计算冲突（AC6）：前者为候选版本的三元组（调用方持有租户冲突锁），后者为一个平台条目处于比较状态的各版本（开放时，AC2） |
| `market_block_entry(p_entry, p_conflicts)` | `guling_app`（系统） | 开放全部跳过冲突条目时，为 `app.tenant_id` 在该条目处于比较状态的每个版本写阻断行（AC2） |
| `platform_decisions_lapse()` | `guling_app`（系统） | 过期定时任务：把到期未撤销的 `vuln-acceptance` 标 `lapsed_at` 并返回其 id，随后逐个调用 `platform_decision_suspend` |

**其他改动**：`profile_preparations.failure_code` 增加 `build-failed`、`build-closure-unverifiable`；`rebuild_reason` 增加 `archive-inadmissible`；新增列 `profile_preparations.builds`（该代执行的批准构建三元组，≤ 32，L1，不加密）；`profile_preparations.plugins` 的元素增加可选 `fixture: true`（只由流水线在开发形态下为夹具写入，`market_generation_admissible` 只认这一标记）。授权矩阵：`guling_app`、`guling_pkgsrc`、`guling_dataplane`、`guling_gateway` 对平台表均无表权限；`guling_pkgsrc` 只有所列函数（授权测试断言）。

删除权（规格 032，5.3 暂停）：恢复时 `member_erase` 置空新表中的人员列；下线登记表加入租户表（`delete`）。

## 配置

| 变量 | 位置 | 缺省 | 说明 |
|---|---|---|---|
| `MARKET_ARCHIVE_MAX_BYTES` | server、runtime-host（入库） | 67108864 | 只能调低 |
| `MARKET_INTAKE_TIMEOUT_MS` | server | 600000 | 60000–1800000 |
| `MARKET_INTAKE_CONCURRENCY` | server | 2 | 1–8 |
| `MARKET_VULNDB_MAX_AGE_DAYS` | server | 30 | 1–90（用户决定缺省 30，只适用于插件入库） |
| `MARKET_REVOKE_SWEEP_S` | server | 60 | 5–60；e2e 用 5 |
| `MARKET_REVOKE_DEADLINE_S` | server | 300 | 只能调低 |
| `IDENTIFIER_FORMATS` | server | 无（生产必填，`none` 表示空集） | 与模型网关同源；启动时比较杂凑 |
| `HOST_CLASS` | runtime-host | `personal` | `intake` 时只接受入库操作；与中继上游同时设置即启动失败 |
| `INTAKE_VULNDB_DIR` | runtime-host（入库） | — | 入库宿主必填；只读 |
| `INTAKE_HOST_RECYCLE_JOBS` | server | 50 | 1–500 |
| `MARKET_PATH_HMAC_KEY[_FILE]` | server | — | 每部署一个（≥ 32 字节，`tools/stack` 生成）；生产缺失即启动失败；只写入入库任务目录，不进入报告与日志 |
| `PACKAGE_SOURCE_STORE` | package-source | `db` | `db`；`db+fixtures`（开发 compose）；`fixtures`（只供 9.2 包源单元测试）——后两者只在规格 040 AC20 的开发形态条件下接受 |
| `PACKAGE_SOURCE_CACHE_MB` | package-source | 256 | 16–2048 |

## 审计

| 事件 | 时机 | 载荷 |
|---|---|---|
| `market.entry-created` | 建条目 | `source`、`entryId`、`packageName` |
| `market.version-submitted` | 提交 / 导入 / 晋升复制 | `source`、`versionId`、`sha256`、`bytes`、`reviewerId` |
| `market.intake-finished` | 入库结束 | `versionId`、`outcome`、`codes`、`requests`（条数）、`kernelVersions`、`vulndbImportId` |
| `market.reviewer-changed` | 指派 / 改派 | `versionId`、`from`、`to`、`fallback` |
| `market.version-decided` | 批准 / 退回 | `versionId`、`sha256`、`decision`、`commentSha256`、`fallback` |
| `market.version-rechecked` | 重新检查 | `versionId`、`fromState`、`rejectCode?` |
| `market.version-withdrawn` | 撤回 / 安全撤回（与状态同事务） | `versionId`、`sha256`、`security`、`reasonSha256` |
| `market.revocation-applied` | 每个受影响租户（失败只重试并告警） | `sha256`、`stoppedInstances`、`interruptedSessions` |
| `market.revoked-elsewhere` | 平台撤回时同杂凑其他行所在租户 | `versionId`（接收方自己的版本，不含来源） |
| `market.revocation-escalated` | 租户撤回登记平台请求 | `versionId`、`sha256` |
| `market.platform-opened` / `market.platform-closed` / `market.platform-open-all` | 开放 / 关闭 | `entryId?`、`skipped?` |
| `market.promotion-consented` | 签署 | `tenantVersionId`、`sha256`、`attribution` |
| `market.package-decision` / `market.package-decision-confirmed` / `market.package-decision-revoked` | 包决定 | `kind`、`name`、`version`、`integrity`、`detailSha256`、`findings`（条数）、`expiresAt?` |
| `market.version-suspended` | 依赖的包决定被撤销或过期 | `versionId`、`decisionId` |
| `market.registry-records-imported` / `market.vulndb-imported` | 导入 | `count` / `digest`、`updatedAt` |
| `market.install-created` / `market.install-updated` / `market.install-removed` / `market.install-disabled` / `market.install-enabled` | 安装类（前缀与规格 038 的 `plugin.*` 区分） | `scope`、`spaceId?`、`memberId?`、`source`、`entryId`、`versionId`、`sha256` |
| `space.config` | `allowMemberPluginInstalls`（已有事件） | 新旧值 |
| `profile.prepared`（已有，扩充） | 准备结束 | 另加 `builds`（执行的三元组） |

审计链：平台动作写入执行者所属租户的链；兜底审核的指派与决定写入被审核版本所属租户的链（载荷含平台管理员 id 与 `fallback: true`），另在平台管理员所属租户写一条同 id 的引用。审计写入失败即操作不生效（ADR-0016），唯一例外是安全撤回之后按租户写的 `market.revocation-applied`（撤回本身已与版本级审计同事务提交）。告警：`market.revocation-overdue`、`market.intake-report-invalid`、`market.vulndb-stale`、`market.identifier-formats-mismatch`。

## 安全与隐私影响

- **控制手段仍是隔离**（ADR-0047）：审核与入库检查只减少恶意版本进入；安装进实例的代码只在个人实例沙箱中运行。
- **入库**：不可信归档只在无网络、无凭据、只挂载本任务目录的一次性沙箱中解析；宿主侧只算杂凑与按偏移切片；沙箱输出严格按模式解析并以宿主侧杂凑复核；入库脚本防原型污染；参考准备不执行组合包代码与构建脚本（金丝雀）；漏洞扫描只见由已核对包清单生成的 SBOM；入库宿主只读根、异常后与定期回收（R121）。
- **候选归档**：只存在于数据库与本任务目录中，从不进入任何包源视图。
- **敏感数据**：内容、路径与提取字符串都扫描；报告、接口、审计与日志只含规则与位置（路径以占位与杂凑）；豁免只限与公共注册表一致的依赖包；审核读取文件时路径逐字比对、内容再检测；条目文本、意见、理由、撤回原因写入前检测；生产必须显式配置标识格式并与网关一致。
- **平台表**：只经定义者函数，应用角色没有表权限；平台管理员函数核对 `p_actor`；系统函数的调用点由静态检查限定（R122）。
- **兜底审核**：只在单管理员租户、只对被分配的版本，租户上下文只取自分配行，审计写入被审核租户的链。
- **包源**：租户与视图在库内由准备授权推出；撤回清单立即生效；可见性每次请求以数据库为准。
- **撤回**：按杂凑跨租户定位，与开放 / 安装记录的后续变化无关；启动前复核阻止已撤回或不再可见的代被再次启动。
- **批准构建**：只对逐包批准的三元组、且该代取得的每个包都可在公共注册表核对时，在无网络、无上游、无凭据、只挂载该代目录的沙箱中执行；子集核对按完整三元组（R125）。
- **"不碰 DSH 内部"**：入库参考准备与构建命令在 CLAUDE.md 2026-11-18 收窄后的例外内；宿主侧从不读 profile 内容；构建后启动器以常量重写自己的文件，不读取。

## 新增依赖

- **Trivy**（用户决定 2026-11-18）：锁定版本的静态二进制，按上游发布的、经 cosign 验证签名的校验和文件中的 SHA-256 核对后放入个人宿主镜像的沙箱根 `/opt/trivy`；升级时重新做 cosign 验证并更新锁定值。理由：NFR-SEC-006 指定 Trivy；规格 029 已以容器形式使用；能离线扫描 CycloneDX SBOM。漏洞库由运维定期离线导入（`pnpm market:vulndb import`），早于 30 天（可配置）即拒绝入库，已发布的插件不受影响。被否决的更简单方案：`npm audit` / `pnpm audit`（需要联网）；在 server 容器中运行（不可信输入不在沙箱中处理）；只在域外打包时扫描（租户上传与晋升不覆盖，与 ADR-0047 不符）；扫描归档自带的锁文件（不可信，改为由已核对的包清单生成 SBOM）。
- 不新增 npm 依赖：Markdown 净化、SVG / PNG 检查、SBOM 生成与 semver 子集匹配都是 `packages/core` 中的小函数。

## 被否决的更简单方案

- **参考准备经中继到 `package-source`**（ADR-0047 字面）：需要为没有租户的平台导入设计宿主登记与视图授权，且候选归档要出现在包源中。
- **在租户已固定的个人宿主上做入库**：平台导入没有租户，且宿主按需固定。
- **平台表按列授权给应用角色、以代码纪律约束**（初稿方案）：数据库不阻止租户路径读取未开放的平台行；改为只经定义者函数（ADR-0047，协调者决定）。
- **一张带可空 `tenant_id` 的市场表**：违反"业务表带 `tenant_id` 与 RLS"。
- **按完整性值去重的包文件表**：跨租户共享行与引用计数复杂。
- **对象存储存归档**：ADR-0047 已否决。
- **server 解析归档建索引**：违反"宿主侧不解包"。
- **发布平台版本时冲突即拒绝发布**：任一租户可阻断全平台发布，并暴露租户的包。
- **按当前开放 / 安装记录找安全撤回的目标**：准备后关闭开放或卸载的实例会被漏掉；改为按杂凑从准备记录定位并有撤回清单。
- **读取 pnpm 的 `.modules.yaml`**：越出"不碰 DSH 内部"。
- **以归档锁文件为漏洞扫描输入**：锁文件不可信且可能与实际包不同；改为一致性核对 + 由包清单生成 SBOM。
- **维护者可查看未发布版本的全部内容**：与 REQ-PLG-002 第 4 条不符；改为元数据行。
- **最小控制台审核页**：完成标准经接口与 e2e 满足，界面随 9.7。

## 风险

| 编号 | 风险 | 缓解 |
|---|---|---|
| R108（补充） | 入库检查仍是静态的 | 见 arc42 R108；本规格补齐 Trivy、Markdown、`engines.dsh`、撤回与晋升 |
| R121 | 一个入库宿主处理全部租户与平台的归档；沙箱逃逸可读到其他任务目录，或在宿主上留下持久内容影响后续任务 | 一次性无网络沙箱、每沙箱只挂载本任务目录、任务后删除、同时 ≤ 2 个任务；宿主只读根、任务目录在 tmpfs；报告异常或崩溃后与每 N 个任务后回收重启；参考准备不执行组合包代码与构建脚本；生产形态改为每任务 Pod |
| R122 | 平台定义者函数的条件或调用点有缺陷，使租户路径读到未开放的平台行；`p_actor` / `p_member` 由调用方传入，**数据库不能验证它就是当前请求的身份**——这是代码纪律加静态检查，不是数据库强制 | 应用角色无平台表权限；平台管理员函数核对 `p_actor` 是平台管理员；`p_actor` / `p_member` 只从会话主体取得（仓储方法签名不接受外部传入，静态检查）；兜底上下文中仓储拒绝其他查询（单测）；系统函数调用点静态检查；授权矩阵与函数单测；包源可见性另由 `market_archive_visible` 判定 |
| R123 | 离线漏洞库过期使入库停摆，或长期不更新 | 过期即拒绝并告警 `market.vulndb-stale`；年龄取宿主侧导入记录；运维文档写明离线更新周期 |
| R124 | 安全撤回时宿主不可达，实例在恢复前继续运行已撤回的代码 | 撤回清单使包源立即拒绝；重试与告警；宿主重启即失去实例；启动前复核阻止再次启动 |
| R125 | 批准的构建脚本在准备沙箱中以可写 profile 执行第三方代码，可在 profile 中留下内容；DSH 的平铺布局使构建脚本能 `require` 闭包以外的已取得包（T001 E2） | 只限逐包批准的三元组，且该代取得的每个包都可在公共注册表核对；`hoist: false` 在平铺布局下无效而不启用（T001 E2）；无网络、无上游、无凭据；启动器重写自己的文件；产物所在归档必为可执行，离开即重建；核对行清单 |
| R126 | 平台与租户市场的同名根包在不同范围安装时，最窄者覆盖、成员可能不清楚实际版本 | 同一范围拒绝重复；`me/plugins` 标明被覆盖的安装；工作台展示（9.4） |

实施时写入 `docs/02-architecture/arc42/11-risks.md`（T016）。

## 需要同步的文档

- **已在规格阶段同步（2026-11-18）**：CLAUDE.md 硬规则例外（收窄后的两项）；ADR-0045 与 ADR-0047 修订注记（视图形态、例外、漏洞扫描与接受字段、兜底审核作为审核人决定的修订、平台表只经定义者函数）；REQ-KER-011、REQ-PLG-002 第 4 条、REQ-PLG-004 第 2、4 条注记；NFR-SEC-006 与 NFR-SEC-010 偏离注记；kernel-surface #14；规格 040 修订记录（`ArchiveStore` 异步与视图上下文、`checkServed` 的构建分支、`NoPlugins` 删除）。
- **实施时（T016）**：CLAUDE.md 常用命令 `pnpm plugin-archive:pack`、`pnpm market:import`、`pnpm market:vulndb`；arc42 第 5 章（入库宿主、`packages/core/src/market`）、第 7 章（`kernel-pi`）、第 11 章（R121–R126、R108 补充）；kernel-surface 中 T001 E2 决定的构建命令形式；`docs/07-operations/`（离线导入、漏洞库更新、安全撤回处置、入库宿主回收）；`docs/04-api/` 按"接口改动"。

## 验证方式

测试名与规格各 AC 中列出的完全一致；下表给出文件。

| AC | 文件 |
|---|---|
| AC1 | `packages/db/test/market.isolation.test.ts`（RLS、平台表无权限、`p_actor` 核对）；`apps/server/test/market.isolation.test.ts`（未发布版本可见性）；`tools/docs-gate/test/platform-functions.test.ts`（平台函数调用点） |
| AC2 | `apps/server/test/market.isolation.test.ts`；`packages/core/test/market-installs.test.ts`（关闭开放） |
| AC3 | `apps/server/test/market.isolation.test.ts` |
| AC4 | `apps/server/test/market.isolation.test.ts`；`packages/db/test/market.isolation.test.ts`（不可变）；`apps/runtime-host/test/intake.test.ts`（包文件上限） |
| AC5 | `apps/runtime-host/test/intake.test.ts`；`apps/runtime-host/test/launcher-intake.test.ts`（回收）；`pnpm runtime-personal:image:check`；`apps/server/test/market-intake.isolation.test.ts`（报告模式、回收） |
| AC6 | `packages/core/test/market-intake.test.ts`；`apps/runtime-host/test/intake.test.ts`；`apps/server/test/market-intake.isolation.test.ts`（冲突、并发、取锁顺序） |
| AC7 | `packages/core/test/market-intake.test.ts`；`apps/runtime-host/test/intake.test.ts`（路径与提取字符串）；`apps/server/test/market-intake.isolation.test.ts`（不含命中文本、豁免权限、撤销后暂停） |
| AC8 | `apps/runtime-host/test/intake.test.ts`（Trivy 测试库）；`packages/core/test/market-intake.test.ts`（接受字段、过期）；`apps/server/test/market-intake.isolation.test.ts`（SBOM 输入、库年龄、第二确认人）；`pnpm runtime-personal:image:check`（`vuln` 沙箱看不到归档） |
| AC9 | `packages/core/test/market-display.test.ts`；`apps/runtime-host/test/intake.test.ts`（嵌套压缩）；`apps/server/test/market-intake.isolation.test.ts`（复核） |
| AC10 | `apps/runtime-host/test/intake.test.ts` |
| AC11 | `pnpm runtime-personal:image:check`（参考准备、`intake-canary` 金丝雀）；`apps/server/test/market-intake.isolation.test.ts`（`engines-mismatch`）；`apps/runtime-host/test/launcher-intake.test.ts`（任务目录删除） |
| AC12 | `apps/server/test/market.isolation.test.ts`；`packages/db/test/market.isolation.test.ts`（兜底函数、审核人守卫、重新检查守卫） |
| AC13 | `packages/core/test/market-intake.test.ts`（`decideBuilds`、`build-closure`）；`packages/core/test/dsh-plugins.test.ts`（`checkServed` 三元组与闭包）；`pnpm runtime-personal:image:check`（无网络构建、只重建所列的包）；`apps/runtime-host/test/launcher-intake.test.ts` 与 `packages/core/test/preparation-pipeline.test.ts`（构建失败作废、重写自己的文件）；`pnpm runtime-personal:image:check` 的批准构建检查（build-closure 夹具两个带脚本的包只构建其一、伪造包清单被拒、构建沙箱无网络） |
| AC14 | `apps/server/test/market-installs.isolation.test.ts`；`packages/db/test/market.isolation.test.ts`（复合外键、成员核对） |
| AC15 | `packages/core/test/market-installs.test.ts`；`apps/server/test/market-installs.isolation.test.ts`；`apps/server/test/config.test.ts` |
| AC16 | `apps/server/test/market-installs.isolation.test.ts`；`packages/core/test/preparation-pipeline.test.ts`（启动前复核）；`packages/core/test/runtime-pool.test.ts`（崩溃恢复与原地重启同样复核） |
| AC17 | `apps/package-source/test/package-source-db.isolation.test.ts`；`apps/package-source/test/store.test.ts`（上下文与杂凑格式）；`packages/db/test/market.isolation.test.ts`（`pkgsrc_*`、授权矩阵） |
| AC18 | `apps/server/test/market-revocation.isolation.test.ts`；`apps/package-source/test/package-source-db.isolation.test.ts` |
| AC19 | `apps/server/test/market.isolation.test.ts` |
| AC20 | `tools/plugin-archive/test/pack.test.ts`；`apps/server/test/market.isolation.test.ts` |
| AC21 | `apps/server/test/market.isolation.test.ts` |
| AC22 | `e2e/market/market.isolation.test.ts`；`apps/runtime-host/test/intake.test.ts`；`pnpm runtime-personal:image:check` |
| AC23 | `e2e/market/install-revoke.isolation.test.ts` |
| AC24 | `tools/stack/src/market-checks.ts` |
| AC25 | `apps/server/test/config.test.ts`；`apps/server/test/market-intake.isolation.test.ts` |

**依赖边界**（`.dependency-cruiser.cjs`）：`packages/core/src/market/` 不依赖 `@deepseek-ai/*`、`packages/kernel-dsh`、`apps/*`；`apps/server` 与 `apps/runtime-host/src` 不导入 `untar` / `readArchive` / `packageJsonOf`（docs-gate 按导出名检查）；`apps/runtime-host/sandbox/` 不依赖 `src/`。

**命令**：`pnpm check`、`pnpm test:contract`（方言 `buildArgs` 与参考准备的契约用例）、`pnpm test:isolation`、`pnpm runtime-personal:image:check`、`pnpm plugin-fixtures:build --check`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`、`pnpm docs:check`。

**审查**：`security-reviewer`、`kernel-boundary-reviewer`、`docs-consistency-reviewer`。

## 实测

T001（实施时填写；不成立的项按风险表修订设计并重新评审）：

- E1 Trivy：离线库、`trivy sbom --offline-scan` 对 CycloneDX SBOM 在 gVisor 无网络沙箱中的结果、耗时与库大小。
- E2 批准构建：pnpm 12.11.2 是否支持按包（含版本）的构建许可（`onlyBuiltDependencies` / `allowBuilds` 写入准备沙箱 HOME 的 pnpm 配置或以命令行给出）——支持即用它；否则用 `pnpm rebuild <包名> --config.dangerously-allow-all-builds=true`，并以两个带构建脚本的包只列其一做对照（只重建所列者），结论成为镜像检查；无上游沙箱中构建脚本的网络尝试失败；`hoist: false` / `hoistPattern: []` 下 DSH 能否照常加载组合包，以及构建脚本 `require` 其闭包以外、本会被提升的包是否失败（应失败）。
- E3 pnpm 12.11.2 对包文件首段的处理：首段不是 `package/`、两个首段时的解包结果。
- E4 沙箱内回环视图库的参考准备：`dsh plugin add` 经 127.0.0.1 视图安装、引擎不兼容时的错误形态、耗时；`intake-canary` 在 `add` 与 `--dump-config` 后无标记。
- E5 入库扫描：64 MiB / 20 000 文件归档的耗时与内存；PX-E11 样本整批耗时。
- E6 包源从分块读取 16 MiB 包文件的延迟（冷 / 热缓存）。
- E7 安全撤回从接口返回到实例停止的耗时。

T001 结果（2026-11-18；脚本与输出在 `.tmp/p041/t001/`，合成包 `@guling-exp/e2-*`、`e3-*`、`e4-*`；容器为个人宿主镜像 0.2.2-rc.1、`--network none`）：

- **E1 Trivy（成立）**：Trivy 0.76.2（`trivy_0.76.2_Linux-ARM64.tar.gz`，SHA-256 `ab9d51f8…c367c3`）；校验和文件以 cosign 3.1.4 `verify-blob --bundle trivy_0.76.2_checksums.txt.sigstore.json`（证书身份 `https://github.com/aquasecurity/trivy/.github/workflows/…@refs/tags/v0.76.2`、签发者 `token.actions.githubusercontent.com`）验证通过，tar 包杂凑与校验和文件一致。二进制 156 MiB。漏洞库经 `--db-repository ghcr.io/aquasecurity/trivy-db:2` 下载（缺省的 `mirror.gcr.io` 在本机不可达；容器内须提供 CA 证书），解压后 `trivy.db` 1.6 GiB + `metadata.json`（`UpdatedAt`）。`trivy sbom --offline-scan --skip-db-update --cache-dir /vulndb --format json` 对手写 CycloneDX 1.5 SBOM：只读根、只读漏洞库、无网络、512 MiB 内存，2–5 s 完成；`lodash@4.17.20` 报 HIGH、`minimist@1.2.5` 报 CRITICAL，合成包无结果。gVisor 中的运行由 T007 的镜像检查覆盖。
- **E2 批准构建（按包构建许可成立；`hoist: false` 不启用）**：
  - DSH 0.2.2-rc.1 的 profile 由 DSH 写入 `pnpm-workspace.yaml`（`nodeLinker: hoisted`）；`--ignore-scripts` 的 `add` 之后，在 profile 目录中执行 `pnpm rebuild <包名…> --config.allowBuilds=<JSON：{"名@版本": true, …}>`：只构建所列的 `名@版本`；版本不符的键不构建；列出名而未许可的有脚本包使命令以 `ERR_PNPM_IGNORED_BUILDS` 失败（非零退出，失败即拒绝）；全部许可时退出 0；无网络下照常完成（不访问注册表）。`allowBuilds` 写在 HOME 的 `~/.config/pnpm/config.yaml` 中**不生效**（工作区级设置），只认命令行或 `pnpm_config_allow_builds` 环境变量。**决定**：方言 `buildArgs` = `['rebuild', …名, '--config.allowBuilds=' + JSON]`，键为 `名@版本`；不使用 `--config.dangerously-allow-all-builds`。完整性值由准备时的取得核对（中继按完整性值）保证。
  - 构建脚本的网络尝试：`127.0.0.1` 拒绝、外部地址 `ENETUNREACH`、主机名解析失败（`EAI_AGAIN`）。
  - **`hoist: false` / `hoistPattern: []`**：DSH 的 `nodeLinker: hoisted` 使 node_modules 为平铺布局，提升设置不起作用；构建脚本 `require` 其闭包以外的包**成功**（平铺）。按规格 AC13 的回退，build 代**不**设 `hoist: false`，R125 的缓解改为依赖方案 B（该代取得的每个包都可在公共注册表核对）、无网络无凭据、构建后重写与行清单核对。改 `nodeLinker` 会改变 DSH 自己的布局，越出例外，不做。
- **E3 包文件首段（成立，确认 H1）**：pnpm 12.11.2 去掉 tar 条目的第一段而不论其名称（`foo/` 照常安装）；两个首段（`package/` 与 `other/`）合并到同一目录，同名文件后者覆盖前者——`other/package.json` 在后时实际安装的 `package.json` 是另一个名与版本。入库脚本"唯一 `package/` 前缀"的要求成立，单元测试按此锁定。
- **E4 回环视图库参考准备（成立）**：`dsh plugin --profile acp add <包>@<版本> --registry=http://127.0.0.1:18082/ --ignore-scripts` 在无网络容器中经回环视图安装约 0.5 s；`engines.dsh` 不兼容时以退出 1 失败，输出含 `installation rejected: Plugin <名>@<版本> is incompatible with dsh <版本>: requirements {"engines.dsh":…}`（方言以该形态识别引擎错误）；`engines.node` 不兼容时 pnpm `ERR_PNPM_UNSUPPORTED_ENGINE`（`engineStrict`）。金丝雀（Host 代码顶层、`!!js` 配置值、`bin`）在 `add` 与 `--dump-config` 之后均无标记。
- **E5 入库扫描（成立）**：`sandbox/intake.ts` 对 34.9 MiB、20 个包共 20 000 个文件（随机文本）的归档：2.2 s、最大常驻内存 228 MiB、报告 2.5 MiB（macOS 宿主直接运行，无 gVisor；脚本 `.tmp/p041/t001/e5/bench.ts`），在 `scan` 沙箱的 512 MiB / 120 s 之内。gVisor 下的耗时由 T007 镜像检查记录。
- **E6（未单独测量）**：包源从分块读取 16 MiB 包文件的冷 / 热缓存延迟没有专门的基准；AC23 e2e 中 market-canary 与 mcp-stdio 经数据库存储准备成功，个人实例准备未超出 `PERSONAL_PREPARE_TIMEOUT_MS`。留作 `bench:personal` 的后续项。
- **E7（由 e2e 断言）**：安全撤回从接口返回到实例停止，`e2e/market/install-revoke.isolation.test.ts` 在 `MARKET_REVOKE_SWEEP_S=5` 下断言 < 60 s（实际在第一次撤回调用内完成定位与停止，未逐次记录秒数）。

## 修订记录

- 2026-11-20（规格 043，步骤 9.5）：9.5 钩子已实现——`origin = 'authoring'` 的版本与条目归属、作者指派审核人（`market_assign_reviewer` 的作者分支）、审核人在创作实例中试用（`market_review_trial_admissible`）与审核状态变化后的重新组合；入库路径不变。
- 2026-11-18 初稿（draft）。
- 2026-11-18 写入用户决定：硬规则例外扩充、Trivy 与 30 天过期、平台管理员兜底审核。
- 2026-11-18 按文档审查与安全审查及协调者决定修订（逐项见规格修订记录）：平台表只经定义者函数（新增函数表）；未发布版本内容只对提交者与审核人；撤回清单、`instances_with_archive`、启动前复核；构建闭包；SBOM 与 `vuln` 沙箱、锁文件一致；入库脚本加固与宿主回收；路径与提取字符串扫描；兜底审核函数与审核人守卫；包源函数库内推出租户、端口异步；安全撤回同事务；CLAUDE.md 例外收窄与 T001 E2；冲突比较集合与排序取锁；可重试重新检查；漏洞接受字段；审计前缀 `market.install-*`；`IDENTIFIER_FORMATS` 必填与杂凑比较；文件读取逐字比对；PNG 辅助块与嵌套压缩；未定义内核版本即不兼容；Trivy 签名校验与漏洞库导入记录；参考行标注与构建后重写；复合外键与成员范围；任务编号统一为 T016。
- 2026-11-18 按复审修订（N1–N7 与文档低项，见规格修订记录）：`tenant_revoked_archives`、`platform_revocation_requests`、`platform_decision_suspend`、`cleared_at`、HMAC 路径占位、方案 B 的构建条件与 `hoist: false`、重叠任务丢弃。批准（autonomous, 2026-11-18）。
- 2026-11-18 实施 T001（偏离）：E2 证实 pnpm 12.11.2 的按包构建许可只能经命令行 `--config.allowBuilds` 给出，方言 `buildArgs` 取此形式，不使用 `dangerously-allow-all-builds`；DSH profile 为 `nodeLinker: hoisted`，`hoist: false` 不起作用，按 AC13 的回退不启用并改写 R125；E1 Trivy 0.76.2 经 cosign 验证，漏洞库取自 `ghcr.io/aquasecurity/trivy-db:2`；E4 记录引擎错误形态供方言识别。
- 2026-11-19 实施 T009–T014（偏离与补充）：
  - 迁移 0025 原地修改：`platform_intake_claim` 另返回提交者所属租户（平台版本的入库结果审计写入该租户的链）；`platform_intake_pending` 按提交时间排序并跳过尚无审核人的晋升版本（晋升后由平台管理员指派审核人再入库，避免队首饿死）；`market_platform_catalog` 另返回审核提示种类 `hints`；新增 `market_block_entry`（开放全部时跳过冲突条目，为其版本写阻断行）。
  - 授权在 `MarketService` / `InstallService` 中按角色与分配行直接判定，未在 `authz.ts` 增加 `market.*` 动作（判定集中在两个服务内，测试覆盖越权路径）。
  - 同一条目同一版本号：租户版本在写结果前以 `versionTaken` 查询（同事务、冲突锁内），先于比较集合判定 `version-exists`；平台版本由部分唯一索引判定。
  - 回收：只丢弃回收开始时仍在该宿主上运行的任务的结果（重新排队、不计尝试次数）；回收前已提交的重叠结果不回滚（宿主为一次性无网络沙箱，残留风险见 R121）。
  - 参考准备记录的 MCP 服务器定义暂存空列表（9.6 钩子，数据插件行替换随 9.6）。
  - 兜底审核的仓储范围以 `fallbackScope`（只允许分配行的那一个版本的 `version` / `archive` / `decide`）实现，单测 `apps/server/test/market-repo.test.ts`。
  - 内核兼容过滤放在 `RuntimePool.acquirePersonal` 入口（在组合杂凑与准备之前），夹具引用由 `FixturePluginSet` 标 `fixture: true`。
  - `MARKET_PATH_HMAC_KEY` 经 OpenBao `platform/server/market-path-hmac#key` 交给 server（与规格 019 的其他服务密钥一致），`MARKET_PATH_HMAC_KEY_FILE` 仍可用；开发构建缺失时每进程生成。
  - 入库宿主：compose 中不另设监督容器（server 不经监督进程确认入库宿主重启；回收经 `/host/recycle`，容器 `restart: always`），不写入 `personal-hosts.json`（没有任何上游接受它）；冒烟 `intakeHostIsolated` 核对网络、只读根与无中继上游。
  - `tools/plugin-archive`：归档锁文件由解析出的闭包写出（沿用夹具锁文件格式，入库核对其与包清单完全一致），不运行 `pnpm install --lockfile-only`；`market:import` 的 `--token-file` 为平台管理员会话 cookie 值。开发栈的漏洞库来源为 `MARKET_VULNDB_DIR`（缺省 `.tools/trivy-db`），`stack:up` 只在 `metadata.json` 变化时复制到卷。
  - 冒烟 `packageSourceDbProbe` 以所有者连接直接调用包源定义者函数核对"视图外无结果、未开放不可见"（经中继的包源请求已由规格 040 冒烟覆盖）。
- 2026-11-19 按三份审查修订（安全 1 高 2 中 7 低、内核 1 高 3 中 6 低、文档 2 高 3 中 6 低；逐项见 tasks.md 实施状态）：
  - 安全 H1：漏洞接受只匹配扫描结果的 `{id, severity}` 摘要；`platform_market_decision_create` 对 `vuln-acceptance` 要求同摘要的包决定请求且级别一致；`acceptanceEffective` 以扫描结果的级别判定是否需第二确认。
  - 安全 M1：入库脚本核对整个归档的每个字节（外层结尾恰为两个零块后即 EOF、包 tar 结尾只允许零字节、条目填充为零、uname / gname / linkname 为空、gzip 消耗全部输入、`archive.json` 只允许已知键且全文按根包扫描）。
  - 安全 M2：回收以 `/healthz` 的启动标识确认（新标识才恢复派发），确认失败则该宿主一直排除（每轮复查），全部宿主不可用时入库以 `intake-unavailable` 拒绝；读文件经 worker 的选宿主逻辑。R121 记入"无监督容器"的削弱。
  - 安全 L1–L7 与提示：漏洞库摘要由启动器在无网络沙箱中计算（启动器自身不读文件内容，按大小与修改时间缓存）并随 vuln 结果返回，与导入记录不符即 `vulndb-unavailable`；`updatedAt` 晚于导入时间或在将来即不承认、登记接口拒绝将来时间；上传先核对角色再读请求体并有全局并发上限 4；参考准备沙箱的输入目录只含归档（硬链接）；平台发布先取平台锁再读开放租户；夹具标记只对市场表不知道的杂凑生效；被拒版本不保留展示资源、SVG 文本经敏感数据检测；按租户撤回审计失败进入重试队列（每次重扫重写）；成员看不到审核人 id；兜底审核在决定时复核"无其他合格审核人"。
  - 内核 H1：镜像检查加入批准构建（经中继与替身包源从 mTLS 准备 build-closure、只构建其一、伪造包清单 `launch-invalid`、构建脚本的网络尝试全部失败）；为此 `_deps/closure-dep` 也带构建脚本。
  - 内核 M1–M3、L1–L6：kernel-surface #14 机制列、新增四条升级复核行与 verified-by；内容类别仍取自包内容（不由参考行推导，见 #22 说明）；忙碌的入库宿主不再被跳过（`intake-busy` 重新排队），只有没有任何该版本镜像时记为不兼容；准备命令环境 `prepEnv` 取自方言；回环包视图地址与批准构建包数上限各只有一个来源（`kernel-port` 的 `PACKAGE_VIEW_URL`、`MAX_BUILD_PACKAGES`）；docs-gate 构建片段扩充到 camelCase、短横线、环境变量与 `--allow-build=` 写法；契约用例的 pnpm 配置与生产相同（启动器 `pnpmrc` 也写 `engineStrict`）；amd64 的 Trivy 杂凑未锁定，amd64 构建以校验和不符失败（失败即拒绝），见运维文档。
  - 文档 H1：崩溃恢复与原地重启（不经流水线时）对挂载的代调用 `market_generation_admissible`，不可接受或出错即放弃恢复（下次启动经流水线重建）。
  - 文档 M1（补记 T003–T008、T017 的偏离）：T003 另加函数 `market_platform_offer`、`market_conflicts`、`market_opening_conflicts`、`platform_intake_conflicts`、`platform_intake_requeue`、`platform_decisions_lapse`、`platform_revocation_rows`、`market_block_entry`，`decided_by` 须等于被分配的审核人（状态守卫），版本号在入库后写入（唯一性由部分唯一索引与 `versionTaken`），`profile_preparations.builds` 列；T005 kernel-port `ProfilePreparation` 加 `buildCommand`、`engineIncompatible`、`prepEnv`；T006 Trivy 部分改由镜像检查运行，敏感规则名为 egress 检测器的规则名与 `idfmt:<名>`；T007 runtime-host 请求形状（build 带 `exec`，reference 为 `{ job, runs, env, verify[] }`）、另加 `/intake/done`、Trivy 经 `trivy-dist` 构建上下文；T008 报告包项另带 `engines`；T017 AC22 平台未开放样例改用 `intake-canary`（避免与 9.2 兼容性样例集同杂凑）；`platform_intake_pending` 排除没有审核人的版本（修复队首饿死）。
  - 文档 M2：补齐 12 个规格测试名（AC2 并发开放、AC5 宿主侧不解包与 docs-gate 规则、AC6 取锁顺序、AC10 PX-E11 分类样本、AC13 构建失败与重写、AC15 市场插件只限域内、AC16 重建 / 不重建与崩溃复核、AC17 `guling_pkgsrc` 授权、AC19 继承的包决定、AC22 四种入库沙箱无网络——启动器单测核对四种沙箱的空网络命名空间与只挂载本任务目录，镜像检查覆盖真实 runsc 下的参考与构建无网络）。AC11 的测试名含"MCP 服务器定义"：实现只记录空列表（9.6 钩子），测试断言其为数组。
  - 安全复审（有条件通过）的剩余项（2026-11-19）：M1 残留——入库脚本另核对 ustar 头的每个字节：名字段与前缀字段在第一个 NUL 之后为零；mode、uid、gid、size、mtime 只允许八进制数字后跟 NUL 或空格（node-tar / npm 写出的正是这种形式，故按此接受）；magic / 版本须为 `ustar\0` + `00`（不接受 GNU 形式）；devmajor / devminor 为零或全空；头部 500–511 字节为零；包文件 gzip 头不得设置 FEXTRA、FNAME、FCOMMENT（zlib 与 npm 都不设置）。M2 边界——回收前取不到启动标识时，宿主一直排除，直到之后某轮先取得标识、成功发出 `/host/recycle`、再看到标识变化，从不按"未知"标识恢复。L4——单条开放与开放全部也先取平台锁再取本租户锁（与发布同序）。L6——SVG 文本内容中的字符引用（`&`）同属性值一样被拒。L7——见第 3 节撤回：重试队列在内存中，重启丢失（撤回本身已生效）。测试夹具：栈内 server 在市场测试准备阶段出错时也会恢复。
