# 插件市场运维（规格 041）

面向平台管理员与运维。界面随 9.4 / 9.7，9.3 只有接口与命令行。

## 平台导入（离线）

1. 在有外网的构建机上（域外）打包：`pnpm plugin-archive:pack <名@版本> --registry https://registry.npmjs.org/ --out <目录>`。得到 `<杂凑>.garchive` 与 `<杂凑>.registry.json`（每个包的名、版本与注册表 `dist.integrity`，打包时已逐个核对）。只接受精确版本的根包；依赖只接受精确、`^`、`~` 范围与注册表形式的说明。
2. 把两个文件带入域内，以平台管理员会话的 cookie 值写入一个只有本人可读的文件（`--token-file`），然后：
   - `pnpm market:import registry-import <杂凑>.registry.json --server <地址> --token-file <路径>`（公共注册表记录，同一 `name@version` 不同完整性值整批拒绝）；
   - `pnpm market:import <杂凑>.garchive --expect-sha <杂凑> --entry '<条目 JSON>' --reviewer <另一名平台管理员的成员 id> --server <地址> --token-file <路径>`。
3. 入库在入库宿主上自动进行；结论见 `GET /api/platform/market/versions/{id}`。`needs-decision` 的版本在平台管理员建立所需的包决定（`/api/platform/market/package-decisions`）后由维护者"重新检查"。

## 漏洞库更新

- 入库要求最近一次导入的漏洞库 `UpdatedAt` 不早于 30 天（`MARKET_VULNDB_MAX_AGE_DAYS`），否则版本以 `vulndb-unavailable` 拒绝（可重新检查），告警 `market.vulndb-stale`。已发布的插件不受影响。
- 更新：取得 Trivy 官方离线库（`db.tar.gz`，只含 `trivy.db` 与 `metadata.json`），`pnpm market:vulndb import <tar> --dest <入库宿主漏洞库卷的挂载目录> --server <地址> --token-file <路径>`：只接受这两个常规文件（拒绝链接、目录、其他文件与路径穿越），校验通过后才替换，并登记导入记录（摘要、`UpdatedAt`、导入人）。建议每周一次。
- 本地 compose：`pnpm stack:up` 在 `metadata.json` 变化时把 `MARKET_VULNDB_DIR`（缺省 `.tools/trivy-db`，内含 `db/trivy.db`、`db/metadata.json`）复制到卷 `market-vulndb`；冒烟与 e2e 自行登记导入记录。

## 安全撤回处置

- 平台版本：`POST /api/platform/market/versions/{id}/withdraw { reason, security: true }` 在一个事务中写 `revoked`、全局撤回清单与审计；之后包含该归档的个人实例在扫描间隔内（`MARKET_REVOKE_SWEEP_S`，生产 60 s）停止、会话收到 `plugin.revoked` 并中断；下次启动按重建规则重建。同一杂凑的租户市场行同样不可用，维护者收到 `market.revoked-elsewhere`。
- 租户版本：租户管理员的安全撤回只作用于本租户，并登记平台撤回请求（只含杂凑，告警 `market.revocation-escalation`）；平台管理员在 `GET /api/platform/market/revocation-requests` 处理（`revoke` 写全局清单，`dismiss` 只记为已处理）。
- 超过 `MARKET_REVOKE_DEADLINE_S`（300 s）仍有实例未停止：告警 `market.revocation-overdue`，重扫持续进行；先确认对应个人宿主的可达性。包源与启动前复核已在撤回提交时拒绝该归档。

## 镜像中的 Trivy

- 个人宿主镜像只锁定了 arm64 发行包的 SHA-256（cosign 验证过的校验和文件）；amd64 的杂凑尚未锁定，amd64 构建会以校验和不符失败（失败即拒绝）。在 amd64 机器上构建前须按同样流程验证并写入 `TRIVY_SHA256_amd64`。

## 入库宿主回收

- 入库宿主（`runtime-dsh-pi`，`HOST_CLASS=intake`）在报告异常（`intake-report-invalid`）或沙箱崩溃（`intake-crash`）后、以及每 `INTAKE_HOST_RECYCLE_JOBS`（50）个任务后由 server 请求 `/host/recycle`：进程退出、容器重启、tmpfs 中的任务目录清空。回收时仍在运行的任务结果丢弃并重新排队（不计入尝试次数）。
- 告警 `market.intake-host-recycle-failed` 时手工 `docker compose restart runtime-dsh-pi`（本地）或重建该 Pod（生产形态，随部署步骤）。
- 标识格式：server 与模型网关的 `IDENTIFIER_FORMATS` 必须同源；不一致时入库暂停（`intake-unavailable`），告警 `market.identifier-formats-mismatch`，每 60 s 重新比较。

## 对话内创作（规格 043）

- **非生产个人宿主**：`runtime-dsh-pn1`（个人宿主镜像，`HOST_CLASS=personal-nonprod`，网络 `kernel-pn1`）只承载创作实例，按租户固定；容量为 `MAX_INSTANCES=3`、3 GiB、2 核、数据预算 1536 MiB（开发机校准）。未配置 `RUNTIME_HOSTS_AUTHORING` 时创作接口一律 503 `authoring-unavailable`。宿主密钥在 OpenBao `platform/server/runtime-host-pn/<宿主 id>`；宿主清单中该宿主的 `class` 须为 `personal-nonprod`，三个服务（模型网关、数据平面、包源）在 `kernel-pn1` 上各开一个创作监听。
- **名额**：每成员同时运行的创作实例 `AUTHORING_MEMBER_MAX`（缺省 1）；每租户为租户设置 `authoringInstancesMax`（缺省 2，0 即本租户不提供创作）。
- **草稿清理**：对账任务每 10 分钟运行（server 启动时把本进程未持有的进行中草稿标 `pack-interrupted`）；每个创作实例最多保留 `AUTHORING_DRAFTS_PER_INSTANCE`（缺省 10）个草稿，不在试用集中且 `AUTHORING_DRAFT_RETENTION_DAYS`（缺省 30）天未使用的草稿与被拒草稿元数据（7 天）被删除；作者离开空间、成员停用或租户停用时停止其创作实例并删除 `DSH_HOME` 与 HOME、试用集与草稿。告警事件 `authoring.reconciled`。
- **重置创作实例**：成员在草稿面板中"重置创作实例"（二次确认；每成员每小时 ≤ `AUTHORING_RESETS_PER_HOUR`，缺省 6）；下次启动以 `member-reset` 重建 `DSH_HOME` 与 HOME 并隔离工作区项目配置，试用集保留。server 在重置后、下次启动前重启会丢失该标记（设计修订记录 T009 (3)），成员可再次重置。
- **打包**：打包沙箱时限 `AUTHORING_PACK_TIMEOUT_MS`（缺省 120 s），根包 ≤ 5 000 个文件、≤ 16 MiB；同时进行的草稿扫描 ≤ `AUTHORING_SCAN_CONCURRENCY`（内存中草稿字节上限 = 并发 × 64 MiB）。
- **创作参考行回填（规格 045 安全审查 M1，2026-11-21）**：入库自此在同一无网络参考沙箱中另记录 `authoring` 策略的参考行（只在方言有创作计划的内核版本上：0.2.2-rc.1，以及规格 047 / 步骤 9.5a 起的 0.2.2-rc.2）。修正前入库的版本没有创作参考行，在创作实例中被排除（"创作实例中不可用"，原因 `reference-missing`），从不借用个人参考行。回填步骤：
  1. 部署含此修正的 server 与入库宿主镜像后，列出受影响版本：以属主连接 `select id, tenant_id, state from market_versions where state in ('needs-decision', 'pending-review', 'published') and exists (select 1 from jsonb_each(reference_rows) e where e.key = any(array['0.2.2-rc.1', '0.2.2-rc.2']) and not e.value ? 'authoring')`（数组为有创作计划、且部署了宿主的内核版本；平台版本同理查 `platform_plugin_versions`）。按内核版本判定：某一内核版本有参考行而缺 `authoring` 即受影响（部署 rc.2 宿主后，只有 rc.1 创作参考行的版本同样列出）。不按版本、写成 `not exists (… e.value ? 'authoring')` 的旧写法在开发栈上还会列出隔离测试以合成内核版本 `1.0.0` 直接写入的行（演练中租户 181 行、平台 19 行），不要用它判断是否回填完毕。
  2. `needs-decision` 与以可重试原因码被拒的版本：维护者在控制台"重新检查"（租户：`POST /api/admin/market/versions/{id}/recheck`；平台：`POST /api/platform/market/versions/{id}/recheck`），入库重跑后即带创作参考行。
  3. `pending-review` 与 `published` 的版本不能重新检查（重新检查只接受上述两种状态，见规格 041 设计的状态图）；需要在创作实例中使用或试用时，由维护者以同一内容提交新版本号（平台版本重新导入）。在此之前它们只在个人实例中可用。要使第 1 步查询为空（规格 047 决定 3）：`pending-review` 的版本由被分配的审核人退回（`returned`），再以新版本号、同一内容重新提交；`published` 的版本先以新版本号发布，再由维护者撤回旧版本（`withdrawn`，已有安装照常生效）；平台版本重新导入新版本号、审核通过后撤回旧版本。
  4. 本地开发栈可直接 `pnpm stack:reset` 后重新导入夹具。
  5. **演练记录（规格 047 T010，2026-11-22，开发栈，生产 rc.1）**：脚本 `.tmp/p047/backfill-rehearsal.test.ts`（不进仓库）以合成夹具建租户 `needs-decision`（依赖有安装脚本）、`pending-review`、`published` 各一与平台 `published` 一个，在批准之前经属主连接去掉它们的 `authoring` 参考行（已发布版本在数据库中不可改）以构造修正前状态；第 1 步查询（按版本的写法）恰列出这 4 个版本；`needs-decision` 经租户接口重新检查后带创作参考行；`pending-review` 退回后以 1.0.1 重新提交并发布；`published` 以 1.0.1 发布后撤回旧版本；平台版本以 1.0.1 重新导入、批准后撤回旧版本；同一查询（租户与平台）为空，新版本都有创作参考行。不需要一次性命令。部署了 rc.2 宿主的环境同样适用。

## 平台审核试用（规格 049）

- **含义**：平台版本的当前审核人（在职平台管理员）可以在其**所属租户**（成员行所在的租户）中、本人能进入且开启了本地工具的空间里，把待审平台版本加入本人创作实例的试用集。平台身份只回答"是不是当前审核人"；空间、本地工具、非生产个人宿主与创作名额都按该成员在所属租户中的普通身份判定（规格 048）。兜底审核不提供试用。
- **同意名单**：所属租户的租户管理员在控制台"个人实例与名额 › 平台审核试用名单"维护（接口为 `PUT /api/admin/tenant/personal-instances` 的 `platformReviewTrialMembers`），缺省为空。只能加入本租户在职、带平台标志的成员；加入时须确认"这些代码可能经晋升来自其他单位"，每次加入与审计 `tenant.personal-settings-changed`（`change: platform-review-trial-members`）同一事务，审计失败即不加入。移出是保护性的：立即生效，不因审计失败而拒绝（审计进入重试队列并告警）。
- **只经准备视图**：待审平台归档只经审核人本人创作实例的准备视图进入实例，不进入作者视图、个人实例或他人的视图；包源与启动前复核每次在数据库中判定（当前审核人、`pending-review`、在职平台管理员、在同意名单中、匹配的包决定未撤销或失效、杂凑不在全局与所属租户的撤回清单中）。
- **没有创作参考行的待审版本**：试用请求返回 409 `review-trial-unavailable`。`pending-review` 不能重新检查（重新检查只接受 `needs-decision` 与可重试的 `rejected`），须由审核人退回，再以新版本号重新导入。
- **变化的影响**：
  - 改派、退回、批准、平台重新检查、撤回请求处理与匹配的包决定撤销：经 server 的审核钩子立即对账，受影响的创作实例立即以新组合重启（会话收到"审核项已失效，创作实例已重启"），该试用项移除。包决定到期失效由过期定时任务与每 10 分钟的对账兜底。
  - 移出名单：该成员挂载或正在准备含平台审核项的创作实例立即停止（数据保留，`authoring.closed { platform-review-consent-removed }`）；成员可重新启动，组合中不再含该项。
  - 发现恶意的待审版本：退回（实例立即重启）；必要时以撤回请求处理写入全局撤回清单（5 分钟内停止含该杂凑的实例）。待审版本不能经接口撤回。
- **在应用之外去掉平台标志**（应用中没有此路径）：包源与启动前复核立即拒绝；运行中的创作实例要到下一次对账（≤ 10 分钟或 server 启动时）才以 `platform-role-removed` 停止。去掉平台标志后应重启 server 或等待对账（R157）。
- **工作区污染持久化（安全审查 M1）**：创作实例一旦挂载过含审核试用项的代，`kernel_instances.workspace_review_tainted` 即置位（迁移 0031），之后打包的草稿与提交的版本都带审核污染标记，直到成员或租户管理员**重置工作区**（重置创作实例不清理工作区）或实例数据被删除。应用角色不能直接清除该标记。
- **立即重启失败**：对账中重启失败或未发生时改为停止该创作实例（数据保留，`authoring.closed { review-item-invalid }`），会话收到"审核项已失效，创作实例已停止"；成员重新开始创作会话即以新组合启动。
- **审计**：试用项的加入 / 移除 `authoring.trial-added` / `authoring.trial-removed` 带 `source: platform`，写入审核人所属租户的审计链；载荷只含 id、杂凑与原因（R156）。

## 受限内核包行的存量处理（规格 050）

- **规则**：插件行只能加载方言允许的内核包（逐字匹配：MCP 客户端、skill 文件系统）或本组合自己实际取得且静态可加载的包；改写内核基础行（包、行级键或配置）、计算的或路径形式的 `name`、嵌套的分组 / 包含项一律受限。入库遇到受限行或含内核作用域包的归档即以 `kernel-package-row` 拒绝整个版本；每次准备后的核对同样复查，受限即 `refused`、**不重建**，实例不启动（草稿行为 `draft-row-rejected`）。
- **部署时**：运行中的实例只在下一次启动时复查，部署本规格时把个人与创作实例各重启一次（管理员控制台"实例"页逐个停止，成员下次打开会话即重新准备）。
- **找出受影响的版本**：
  1. 查审计 `profile.preparation-failed` 且 `after.failureCode = 'kernel-package-row'`，取 `after.restrictedArchives`（非空项为归档杂凑；`null` 表示受限行在基础段，即某个归档修补了基础行）与 `after.plugins`（该代的全部归档）；
  2. 杂凑 → 市场版本（租户与平台两张表）。注意：受限行所属的组合包未必是责任方——受限也可能来自另一个归档对该行的修补，须按 `plugins` 逐个核对；
  3. 引用的包清单缺少 `loadable` 的版本（规格 050 之前入库）：其自有包的行同样按受限处理，这类版本是**待重新入库**，不撤回——维护者以同一归档重新提交入库（新版本号）；
  4. 其余确有受限行的版本：维护者撤回（必填原因"插件行加载了不允许的内核包"），通知受影响成员卸载；不必安全撤回（受影响实例本就无法启动）。
- **开发栈演练**：脚本 `.tmp/p050/backfill-query.ts`（不提交）执行第 1–2 步，在注入 `redteam-kernel-row` 的隔离指派前后各运行一次（前：0 行；后：恰为该夹具）；结果记在规格 050 设计"实测"。

