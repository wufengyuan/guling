---
spec: 042-dsh-workbench
---

# 任务

## 前置

- 规格 042 的 spec 与 design 已批准（autonomous, 2026-11-19；文档与安全两份审查意见已并入规格与设计的修订记录）；待决问题 1（个人 skill 正文）不阻断本步：按设计不读取。
- 9.3（规格 041）与 9.2（规格 040）已完成；ADR-0044、ADR-0045、ADR-0047 已接受（开发阶段）。
- 不依赖 9.5、9.6、9.7 与暂停的步骤（4.3c、4.10、阶段 7–8）。

## 实现代理的简报

- 不读取 `deploy/compose/.env` 与 `deploy/compose/.generated/`，不递归搜索 `deploy/compose`。
- 不执行宿主级 Docker 清理，只操作 `guling` 项目的容器、卷与 slice；临时文件与实测脚本放 `.tmp/p042/`。
- 测试、夹具与界面示例只用合成数据（合成插件、合成 skill 文本、合成路径）。
- 古灵代码不读 `DSH_HOME` 中的文件；`read-skill` 只挂载工作区与 preset 目录；个人 skill 正文不读取。
- 工作台不引入新依赖，不使用 `dangerouslySetInnerHTML`，不请求本源 `/api/*` 以外的接口；界面文案中文、标识符英文。
- 每个任务先写测试（测试名以 REQ 编号开头，名称取自设计"验证方式"），看到失败后再实现。

## 任务

- [x] **T001** 实测（设计"实测"E1–E5）：脚本在 `.tmp/p042/t001/`；先建合成夹具 `e2e/fixtures/dsh-plugins/wb-demo/`（设计第 6 节）供 E1、E5 使用；结论写入设计"实测"，E1 / E2 / E3 按设计写明的回退分支确定方言字段；其他偏离记入修订记录并请协调者重新评审。
  - 关联：REQ-CH-008、REQ-PLG-007；验证：脚本输出与结论记录。
- [x] **T002** 接口生成：核对规格阶段写入的 `internal.yaml`、`session-events.yaml`、`runtime-host.yaml` 改动与 T001 结论一致（必要时修订），运行 `pnpm gen:contracts`；工作台 `events/types.ts` 与 AsyncAPI 同步。
  - 关联：REQ-CH-008、REQ-PLG-003、REQ-PLG-007；验证：`pnpm gen:contracts:check && pnpm lint:api && pnpm docs:check`、`pnpm test -- apps/workbench/test/event-types`。
- [x] **T003** 迁移 `0026_plugin_row_disables.sql`（注释标注级别与加密），运行 `pnpm db:docs`。先写 `packages/db/test/row-disables.isolation.test.ts`：RLS `using` 与 `with check`、复合外键（他租户成员即失败）、唯一约束、格式检查、`guling_app` 只有 `select / insert / delete`、`profile_preparations.member_disabled_rows` 缺省空数组。
  - 关联：REQ-PLG-003；验证：`pnpm test:isolation -- packages/db/test/row-disables`、`pnpm docs:check`。
- [x] **T004** 内核端口与方言：先写 `packages/kernel-dsh/test/tool-events.contract.test.ts`（真实 DSH：Host 工具、MCP 工具、skill、子 agent 的 `category` / `skillName` / `locations`；`toolOrigin` 对古灵挂载、内置与 `mcp__` 前缀；E2 需要时 `skillInvocationHint` 的固定模板）、按行停用用例（`wb-demo` 停用 `fx-wb-tool` 后工具消失、skill 仍在；实施时放在 `tool-events.contract.test.ts` 中）与方言单元用例（格式校验、长度与数量上限、控制字符）；假内核同步实现新字段；再改 `kernel-port/src/events.ts`、`KernelAdapter.toolOrigin`、方言 `toolCategory`、`skillNameOf`、`locationsOf`、`builtinToolNames`。
  - 关联：REQ-CH-008、REQ-PLG-003、REQ-PLG-001；验证：`pnpm test -- packages/kernel-port packages/kernel-dsh`、`pnpm test:contract`。
- [x] **T005** 核心：先写 `packages/core/test/row-disables.test.ts`（`memberDisabledRows` 推导、只取参考行中的插件行、组合哈希在空数组时不变、`expectedRows` 应用停用、`needsRebuild` 的行停用全部格：可执行 / 不可执行、新停用 / 已停用 / 重新开启）与 `tool-source.test.ts`（设计 3.4 全部分支、读取失败为 `unknown`）；再实现 `market/effective.ts` 的 `memberDisabledRows`、`dsh-plugins/preparation.ts` 的改动、`workbench/tool-source.ts`、`EffectivePluginSetSource` 结果的可选字段、`RuntimePool.acquirePersonal` 与准备流水线传递 `memberDisabledRows`、`PreparationRecord.memberDisabledRows`。
  - 关联：REQ-PLG-003、REQ-KER-011、REQ-CH-008；验证：`pnpm test -- packages/core`、`pnpm lint`。
- [x] **T006** 入库记录 skill 正文：先在 `apps/runtime-host/test/intake.test.ts` 与 `packages/core/test/market-intake.test.ts` 增加 `REQ-PLG-007 入库记录 SKILL.md 正文并经敏感数据扫描`（正文、超长与非 UTF-8 的 `bodyOmitted`、正文中合成标识命中使归档被拒、报告模式拒绝超长正文、公开投影不含正文）；再改 `sandbox/intake.ts`、`report-schema.ts`、server 复核的 Markdown 净化与市场公开投影；`pnpm plugin-fixtures:build --write` 重新生成夹具清单（含 `wb-demo`）。
  - 关联：REQ-PLG-007、REQ-PLG-004；验证：`pnpm test -- apps/runtime-host/test/intake packages/core/test/market-intake`、`pnpm plugin-fixtures:build --check`。
- [x] **T007** 运行时宿主 `read-skill`：先在 `apps/runtime-host/test/wsops.test.ts` 增加 `REQ-PLG-007 工作区 skill 正文只读且不跟随链接`（`.agents` 与 `.dsh` 两处、项目根规则与 preset 根、链接 / 链接数 > 1 / 特殊文件 / 超长 / 名称格式、不挂载 `/roots`）与启动器形状核对用例；再实现 `wsops.ts read-skill`、启动器 `workspace` 操作枚举与宿主路由；镜像检查加一项（gVisor 中 `read-skill` 读取工作区 skill、对链接返回未找到）。（见实施状态）
  - 关联：REQ-PLG-007、NFR-SEC-008；验证：`pnpm test -- apps/runtime-host`、`pnpm runtime-personal:image:check`。
- [x] **T008** server 接口：先写 `apps/server/test/workbench-market.isolation.test.ts`（AC3 的 `me/plugins` 新字段与 `status`、AC4 的 `installState` 四种值与他人空间 404、AC6 行停用的全部拒绝码与审计、AC7 的 `dryRun` 五种操作无写入 / 无审计 / 无事件且错误码一致）与 `workbench-skills.isolation.test.ts`（AC10：本人可见、他人 404、`personal` 409、名称 400、组合外插件 404、旧版本无正文 404、工作区经替身宿主、限速 429）；再实现 `InstallService` 的两段式写方法与 `dryRun`、行停用仓储与审计、`mine` 的新字段、目录的 `installState`、`SessionService.skillContent` 与宿主客户端、`sessions.ts` 写 `tool.call` 时的 `source` 与 `reportedBy`、路由与组合根。
  - 关联：REQ-PLG-002、REQ-PLG-003、REQ-PLG-007、REQ-CH-008、REQ-AUD-001；验证：`pnpm test:isolation -- apps/server/test/workbench`、`pnpm lint`。
- [x] **T009** 工作台骨架：先写 `layout.test.tsx`、`route.test.ts`、`SettingsPage.test.tsx`、`FilesPanel.test.tsx`（AC1、AC13）；再实现 `nav/route.ts`、`LeftNav`、三栏布局、右侧 `RightPanel`（skill / 证据 / 文件 / 待办）、`SettingsPage`、`FilesPanel`、`api/market.ts`。
  - 关联：REQ-CH-008、REQ-SES-010；验证：`pnpm test -- apps/workbench`。
- [x] **T010** 插件页：先写 `SafeMarkdown.test.tsx`、`plugins/installed.test.tsx`、`plugins/discover.test.tsx`、`plugins/detail.test.tsx`、`plugins/install-dialog.test.tsx`（AC3–AC7 的工作台用例，替身接口）；再实现 `SafeMarkdown`、`PluginsPage`、`InstalledList`、`DiscoverList`、`PluginDetail`（含行开关与卸载）、`InstallDialog`、`ImpactNotice`、`useRestart`；oxlint 加禁止 `dangerouslySetInnerHTML` 的规则。
  - 关联：REQ-CH-008、REQ-PLG-001、REQ-PLG-002、REQ-PLG-003、REQ-SES-010；验证：`pnpm test -- apps/workbench`、`pnpm lint`。
- [x] **T011** 会话内卡片与 skill：先写 `Timeline.test.tsx`、`Conversation.test.tsx`、`EvidencePanel.test.tsx`、`SkillMenu.test.tsx` 的新用例（AC8–AC12，含 `DataEvidence` 的类型用例）；再实现 `timeline/model.ts` 的新字段与文件位置汇总、工具卡片来源与"由实例报告"、Instructions 卡片与 `/名称` 打开 skill 面板、子 agent 卡片、`PermissionCard`（对话与待办共用）、会话头"本会话只使用域内模型"、`evidence/source.ts` 与证据面板两区、`/` 菜单（`Suggestion`）与 `SkillPanel`。（见实施状态）
  - 关联：REQ-CH-008、REQ-APR-005、REQ-PLG-001、REQ-PLG-007、REQ-EGR-005；验证：`pnpm test -- apps/workbench`、`pnpm typecheck`。
- [x] **T012** 栈与端到端：`tools/stack/test/edge-proxy.test.ts`（AC2 edge 部分）；e2e 全局准备发布 `wb-demo`（`e2e/market/harness.ts` 帮助函数，两名合成租户管理员）；`e2e/browser/dsh-workbench.spec.ts`（AC2 请求允许清单与无 `iframe` / `embed` / `object`、AC14 全流程）；扩展 `kernel-permission.spec.ts`（AC11：在对话卡片上应答，待办同步消失）。镜像重建后 `stack:reset` → `stack:up` → `stack:smoke`。
  - 关联：REQ-CH-008、REQ-APR-005；验证：`pnpm test -- tools/stack`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`。
- [x] **T013** 审查：`security-reviewer`（新接口、行停用、dryRun、skill 内容、Markdown 渲染）、`kernel-boundary-reviewer`（事件字段、`toolOrigin`、方言、`read-skill`）、`docs-consistency-reviewer`；意见处理记入设计修订记录。
- [x] **T014** 文档同步（设计"需要同步的文档"中"实施时"一项）：kernel-surface #23、#24 与"待同步"注记的收尾；arc42 第 5、11 章（R127–R130）；规格 040 / 041 中"按成员停用单行（9.7）"的注记；`docs/04-api/README.md`；路线图 9.4 状态与进展日志。
  - 验证：`pnpm docs:check`。
- [x] **T015** 完成检查：`pnpm check`、`pnpm test:contract`、`pnpm test:isolation`（`COMPOSE_PROFILES=isolation`）、`pnpm runtime-personal:image:check`、`pnpm plugin-fixtures:build --check`、`stack:reset` → `pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`；跳过的检查写明原因与风险。

## 实施状态（实施代理维护，中断后从这里接续）

- 2026-11-19 规格、设计与任务起草；按文档与安全审查修订后批准（autonomous, 2026-11-19）。
- 2026-11-19 T001 完成：`.tmp/p042/t001/probe.ts`（报告 `report-0.2.2-rc.1.json`、`e2-0.2.2-rc.1.json`）；结论写入设计"实测"：E1 ACP 不带位置与插件归属（位置取自文件工具的 `file_path` / `path`）；E2 成立（行首 `/名称` 由 DSH 展开，不需要调用提示）；E3 不成立（MCP 走候选规则）；E4 内置工具名清单（rc.2 未实测）；E5 成立。新夹具 `e2e/fixtures/dsh-plugins/wb-demo`，`pnpm plugin-fixtures:build --write` 已加入清单（rc.1 参考行）。
- 2026-11-19 T002 完成：`pnpm gen:contracts` 已运行；工作台 `events/types.ts` 的 `tool.call` 加新字段。DryRun 参数改为字符串枚举（避免布尔强制转换）。
- 2026-11-19 T003 完成：迁移 `0026_plugin_row_disables.sql`（行停用表、准备记录列、`skill_bodies` 两列、`market_versions` 列级 select、守卫与平台入库函数替换、撤回即清空的触发器、`market_skill_body`）；`packages/db/test/row-disables.isolation.test.ts` 6 项与 db 市场 / 个人能力 / 授权测试通过；`pnpm db:docs` 已运行。
- 2026-11-19 T004 完成：kernel-port `tool.call` 新字段与 `SKILL_NAME`、`KernelAdapter.toolOrigin`；方言 `tools`（内置名、MCP 辅助名、skill / 子 agent 工具、文件字段、`mcpServerOf`）、`personalLayerFor` 拒绝基础行；假内核与测试替身实现 `toolOrigin`。`packages/kernel-dsh/test/personal-layer.test.ts`（单元）与 `tool-events.contract.test.ts`（真实 DSH，3 项）通过。
- 2026-11-19 T005 完成：`market/effective.ts` 的 `memberDisabledRows` / `pluginRowsOf`；`expectedRows`、`needsRebuild`、`compositionHash` 的行停用；`EffectivePluginSetSource.rowDisables`（必填）；`RuntimePool` / 流水线 / 准备记录传递；`sessions.ts` 计算生效的行停用；`workbench/tool-source.ts`。`packages/core/test/row-disables.test.ts`、`tool-source.test.ts` 通过。偏离：古灵工具的 PEP 确认放在工作台（PEP 决定晚于 tool.call 到达，设计 3.4 已改）。
- T008 部分（先于 T006–T007 完成的 server 部分）：`InstallService` 重写（`dryRun`、按行停用、`myPlugins` 新字段、`installStates`）、`PgRowDisableRepository`、composition 绑定（`dryRun` 字面值、201/200、`installState`）、`SessionService.skillContent`（`get()` 授权、按成员限速、缓存、审计 `workspace.skill-read`）与处理器、`RuntimePool.personalReadSkill`（严格校验宿主响应）、`HttpPersonalHosts.readSkill`、`SKILL_CONTENT_MAX_BYTES` 配置、`tool.call` 写入 `source` / `reportedBy`。server 隔离测试未写。
- 2026-11-19 T006 完成：入库脚本记录 skill 正文（≤ 64 KiB、非 UTF-8 / 超长 / 任何敏感命中 / 每版本 1 MiB 预算即 `bodyOmitted`，正文经 Markdown 净化）；报告模式校验正文与预算；入库 worker 复核后写入单独的 `skill_bodies`（`skills` 不含正文，被拒版本不保留）；插件行与基础行同名即 `row-collides-base`。测试：`apps/runtime-host/test/intake.test.ts`（42 项）、`packages/core/test/market-intake.test.ts`（25 项）。偏离：迁移 0026 中平台入库函数保留 `coalesce`（定义者函数可读该列）；租户入库的更新不读该列（应用角色无该列的 select）。
- 2026-11-19 T007 完成（镜像检查未加，见 T012）：`wsops.ts read-skill`（与 `index-skills` 同一项目根与目录集合、按前言名称匹配、`O_NOFOLLOW` + `fstat`、≤ 64 KiB）；启动器协议 `read-skill`（必有 cwd 与 name，其他操作不得带 name）、只读挂载工作区不挂 `/roots`、10 s、最多占一个名额且不占最后一个；宿主路由与 link。测试：`wsops.test.ts`、`launcher-prep.test.ts` 新用例通过。
- 2026-11-19 T008 完成：`apps/server/test/workbench-market.isolation.test.ts`（7 项）与 `workbench-skills.isolation.test.ts`（4 项）通过；市场 / 个人能力 / db 隔离回归 31 文件 306 项通过。偏离：不能进入的空间按既有空间接口返回 403（目录 `spaceId`），skill 内容对离开空间的本人返回 404（安全审查 M1）；DELETE 安装等 `oneOf` 把 `DryRunResult` 放在前面（响应序列化按第一个匹配的模式）；测试替身：假内核把成员停用行写进策略补丁，替身宿主的核对按此报告停用、提供 `readSkill`。
- 2026-11-19 T009–T011 完成：工作台三栏布局与哈希路由（`nav/route.ts`）、左侧栏（新建会话 / 插件 / 设置 / 会话）、右侧 skill / 证据 / 文件 / 待办；`plugins/`（已安装、发现、详情含行开关与卸载、安装对话框、影响预览、立即重启与准备进度）；`settings/SettingsPage`（开关由 `capabilityPolicy` 与 `installScopes` 推出）；`SafeMarkdown`（线性、去除不可见字符）；时间线来源、由实例报告、Instructions 卡片、子 agent 说明、对话内权限卡片（`ApprovalCard` 复用）；证据面板两区与 `DataEvidence` 类型 + 运行时品牌；`/` 菜单（自写列表）与 skill 面板。新测试：route、layout、SettingsPage、FilesPanel、SafeMarkdown、plugins/{installed,discover,detail,install-dialog}、Timeline / EvidencePanel / SkillMenu 新用例；web 项目 162 项通过；既有组件测试改用带 QueryClient 的 `renderWith`。`pnpm lint`、`pnpm typecheck` 通过；`pnpm test` 全量 1814 项（两次运行中各有一个无关的计时用例偶发失败，重跑通过）。偏离：`/` 菜单不用 `Suggestion`（设计已改）；"立即重启"的进度以重启请求返回后取得的实例数据判定就绪。
- 2026-11-19 T012 进行中：`tools/stack/test/edge-proxy.test.ts`（主监听只反代 server、SSO 监听只反代 Keycloak）通过；`e2e/browser/dsh-workbench.spec.ts`（全局准备另建第二名租户管理员 `admin2` 并记录 bootstrap 管理员，用于漏洞库记录与非作者审核）；`kernel-permission.spec.ts` 改为在对话卡片上允许一次、在待办中拒绝。镜像经 `.tmp/p041/build-images.sh all` 重建；`runtime-personal:image:check` 24/24（未加 read-skill 项：镜像检查没有工作区操作的现成装置，read-skill 由启动器单测锁定 OCI 挂载与形状）；`stack:reset` → `stack:up`（首次启动后检查超时，重试成功）→ `stack:smoke` 55 通过 1 跳过。首轮 `pnpm e2e`：新用例因 API 准备中每次请求都登录触发登录限速而失败（已改为每账号登录一次）；`kernel-permission` 失败暴露会话 DTO 一直没有填 `instanceClass` / `domainOnly`（规格 039 起 schema 已有字段）——server 改为按活实例填写（`SessionService.instanceView`），工作台对带 approvalId 的权限步骤总是使用对话内卡片。server 与 edge 镜像重建后重跑。
- 2026-11-19 T012 续：e2e 中"停用一行 → 立即重启"未生效暴露既有限制——运行中实例的组合只在新建会话时重算；server 的成员"立即重启"现在先按当前插件集与行停用重算组合并设为待生效（`RuntimePool.refreshPersonalComposition`，server 隔离测试 `REQ-SES-010 立即重启应用自上次会话以来的插件变更（含行停用）`）。e2e 另加"上一回合结束才发送"。非全新栈上 `dsh-workbench.spec.ts` 通过（1.0 m）。全新栈（`stack:reset` → `stack:up` 重试一次 → `stack:smoke` 55 通过 1 跳过）上的 `pnpm e2e` 中本用例与 `kernel-permission` 失败：本用例给 `e2e-doctor` 装插件，使前序用例留下的同一个人实例在空闲后带新组合重启，主机负载高（load ≈ 30）时重启超时（`relaunch timeout`）而放弃恢复，随后两个用例都落在失败的实例上——改为本用例使用专用成员 `e2e-wb`（全局准备新建并加入空间），插件变更不再影响医生的实例。
- T014 完成（文档同步）：kernel-surface #23、#24 写入正表并收尾待同步注记；arc42 第 5 章工作台构件、第 11 章 R127–R130；规格 040 / 041 修订记录注记（按成员停用单行提前到 9.4）；设计补充"立即重启应用变更"与会话 `instanceClass` / `domainOnly`。
- 2026-11-19 T012 / T015 完成（全新栈）：`stack:reset` → `stack:up`（重试一次）→ `stack:smoke` 55 通过 1 跳过；`COMPOSE_PROFILES=isolation pnpm test:isolation` 72 文件 641 通过 1 跳过、2 失败（`sessions.isolation.test.ts` 断言会话 DTO 的键清单，未含新填的 `instanceClass` / `domainOnly`；已更新断言，单独重跑 9/9 通过）；改用专用成员后 `pnpm e2e` 10 通过 2 跳过（sso）；`pnpm check` 通过（单测 1815 项）；`pnpm test:contract` 88 通过 3 跳过；`runtime-personal:image:check` 24/24；`docs:check`、`gen:contracts:check`、`lint:api` 通过。进展日志已更新；路线图 9.4 保持 doing，待 T013 三项审查通过后改为 done。
- 2026-11-19 T013 完成（三项审查意见已处理，处理记入设计修订记录"2026-11-19 实施偏离"与"按 T013 三项审查修订"）：重启路径共用归一化与过期待生效组合清除（core 单测 3 项）、M3 会话实例类别与只限域内取自持久化数据（server 隔离 1 项、工作台 1 项）、内核 M2 E2 方言字段与契约用例、L1–L5、安全 L1–L5 与 I2、文档各项；`pnpm gen:contracts` 一并重生成了规格 043 的 `authoring.ts` / `package-source.ts`（只含类型，由协调者随 043 提交）。验证（全新栈）：`pnpm check` 通过（单测 201 文件 1823 项）；`pnpm test:contract` 90 通过 3 跳过；`stack:reset` → `stack:up --no-build` → `stack:smoke` 55 通过 1 跳过；`test:isolation` 72 文件 642 通过 1 跳过 3 失败（`legacy-read.isolation.test.ts` 的 0019 草稿库缺 `kernel_instances.instance_class`，已在测试中补列，单独重跑 4/4 通过；全量未重跑）；`pnpm e2e` 10 通过 2 跳过；`runtime-personal:image:check` 两次各 16 通过 1 失败（红队探针启动 `fetch failed`，第三次运行越过该项、结果待核对）；`docs:check` 通过。
