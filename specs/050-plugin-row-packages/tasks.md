---
status: approved (autonomous, 2026-11-22，安全 / 内核边界 / 文档一致性审查与复审通过)
spec: 050-plugin-row-packages
---

# 任务

## 前置

- 规格 050 的 spec 与 design 经安全审查、内核边界审查与文档一致性审查后批准；待决问题已由 spec"协调者决定（2026-11-22）"第 1–5 条决定，审查意见已按修订记录写入。
- 需求注记（REQ-KER-011，含"`kernel-package-row` 不重建、直接 refused（偏离第 4 条的重建一次）"与"一致性检查"定性收窄；REQ-PLG-004，含"导入仍是提示、含作用域包是拒绝"；REQ-KER-010；REQ-PLG-005）、ADR-0045 注记（不另立 ADR）/ ADR-0047 注记、路线图 9.5b 行（设计"需要同步的文档"第 7 项）由协调者写入。E2 不列入预设时的 REQ-PLG-001 偏离注记与进展日志待确认决定在 T002 之后写入。
- 9.7a 已合入（93aeef6）；`internal.yaml`、`authoring.yaml`、`intake-worker.ts`、`pipeline.ts` 以该提交为基础修改。
- 9.5a（规格 047）T008 / T009 未完成时：rc.1 的镜像检查与夹具照常；rc.2 的镜像检查与参考行随 9.5a T008 / T009。

**执行顺序**：T001 → T002 → T003 → T004 → T005 → T006 → T007 → T008 → T009 → T010 → T011 → T012（T004 的测试先于 T005–T009 的实现；T003 可与 T004 并行）。

## 实施代理的简报

- 不读取 `deploy/compose/.env` 与 `deploy/compose/.generated/`；不打开 `packages/core/test/fixtures/injection/blind/*`。
- 不打开、读取或解析任何 `DSH_HOME` 下的文件；实测只经 `dsh plugin --profile acp add`（回环注册表桩）、`--dump-config` 的标准输出与 ACP 会话；E2 的配置模式从 npm 包目录读取。安装树清单只取自 `runtime/dsh-<版本>/pnpm-lock.yaml`。
- 临时文件放 `.tmp/p050/`；只用合成数据；不执行 Docker 清理。
- 包名只写在 `packages/kernel-dsh/src/dialects/`（测试与夹具除外）。

## 任务

- [ ] T001 实测契约 E1、E3–E6（设计第 10 节；REQ-KER-011；验证：`packages/kernel-dsh/test/plugin-row-packages.contract.test.ts` 在 `pnpm test:contract`（rc.1）与 `pnpm kernel:check 0.2.2-rc.2` 下运行；结论写入设计"实测"）
  - 先以记录结论的形式写断言（DSH 行为），判定部分的断言在 T006 后转绿。
  - E6 结论决定判定第 4 步是否启用（方言常量）。
- [ ] T002 E2 agent 预设（AC8；REQ-PLG-001；验证：`packages/kernel-dsh/test/agent-preset-row.contract.test.ts` 或已提交的 `experiments/dsh-plugins/agent-preset/` 在 rc.1 与 rc.2 上的结果写入设计"实测"）
  - 配置键取自已安装预设包的真实配置模式；会话与子 agent（`tool-subagent` 派生 / 分叉，rc.2 `agent-team`）；`personal-no-local-tools` 与 `authoring`。
  - 两个版本都"既不能开启被禁用的行也不能加载其他包" → 两个版本都列入；任一版本具备该能力或不确定 → 两个版本都不列入，`agent-preset-row` 改为拒绝用例，交协调者在进展日志记待用户确认的决定并写 REQ-PLG-001 偏离注记。
- [ ] T003 接口（设计"接口改动"；REQ-PLG-004、REQ-KER-011；验证：`pnpm gen:contracts` 后生成文件随同提交，`pnpm lint:api`，`pnpm docs:check`）
  - `runtime-host.yaml`：`/intake/reference` 响应 `served`；`internal.yaml`：`MarketVersionMeta.rejectCode`、`Instance.lastPreparation.failureCode` 描述；`authoring.yaml`：`submitAuthoredPlugin` 描述。
- [ ] T004 测试先行（先红；验证：`pnpm vitest run --project unit packages/kernel-dsh packages/core tools/docs-gate tools/plugin-fixtures` 恰在下列用例失败）
  - `packages/kernel-dsh/test/dump-config.test.ts`：`REQ-KER-011 行加载的包：字面量、缺失与 !!js 为 null`。
  - `packages/kernel-dsh/test/dialects.test.ts`：`REQ-KER-006 rc.1 与 rc.2 插件行可加载的内核包相同；dsh-mcp-manager、dsh-tool-bash、dsh-tool-web 受限`（相等，除非有记录的实测差异；rc.2 `basePackages` === `BASE_ROW_PACKAGES_V0_2_2_RC2`）。
  - 新文件 `packages/kernel-dsh/test/restricted-rows.test.ts`（样本 `test/fixtures/dump-restricted.txt`）：`REQ-KER-011 受限行：基础行按包豁免、允许清单逐字匹配、本组合的包可加载；路径、冒名的内核包与 null 受限`（含 `own/../x`、`own/./x`、`own/.x`、`own/.`）；`REQ-KER-011 本组合声明但未安装或不含代码的包，以及内核安装树中的包名受限`；`REQ-KER-011 跨归档修补他包行的 name 在核对时受限`；`REQ-KER-011 Node 内置模块名的行受限`（`fs`、`child_process`）。
  - `packages/core/test/market-intake.test.ts`：`REQ-PLG-004 只含配置的组合包以新 id 加载 dsh-tool-bash、dsh-tool-web 或 dsh-mcp-manager 即以 kernel-package-row 拒绝`；`REQ-PLG-004 只含配置的组合包修补 tool-subagent 的配置即以 kernel-package-row 拒绝`；`REQ-PLG-004 归档含内核作用域的包即以 kernel-package-row 拒绝`（根包、依赖包、`bundledDependencies` 名、`node_modules/@deepseek-ai/` 路径，断言未运行参考准备）；`REQ-KER-011 适配器无 kernelScopePackage 时入库按全部包在作用域内处理`；`REQ-KER-011 适配器无 restrictedPluginRows 时入库拒绝每个归档`；E2 不列入时 `REQ-PLG-001 插入 agent 预设行的组合包以 kernel-package-row 拒绝`。
  - `packages/core/test/preparation-pipeline.test.ts`：`REQ-KER-011 每次核对都复查：已入库版本的受限行使准备以 kernel-package-row 拒绝且不重建`（恰一条 `profile.preparation-failed`：`failureCode = kernel-package-row`、`outcome = refused`、`restrictedArchives`；`hosts.rebuild` 0 次）；`REQ-KER-011 草稿与非草稿受限行同时出现时以 kernel-package-row 拒绝`；`REQ-KER-011 插件集中的归档含内核作用域的包即以 kernel-package-row 拒绝`（含审核试用项）；`REQ-KER-011 适配器无 restrictedPluginRows 时核对拒绝任何非空插件集，空插件集照常启动`；`REQ-KER-011 只核对启动沿用该代的取得集，自有包的行不受限`；`REQ-KER-011 loadable 从入库报告传到安装引用（自有包的行在核对时不受限）`。
  - `packages/core/test/authoring-preparation.test.ts`：`REQ-PLG-005 草稿行加载受限内核包时核对为 draft-row-rejected`。
  - `packages/core/test/draft-decision.test.ts`：`REQ-PLG-005 草稿含内核作用域的包即以 kernel-package-row 拒绝`。
  - `tools/docs-gate/test/dsh-internals.test.ts`：`REQ-KER-006 内核包名只能写在方言中`。
  - 数据插件既有用例（`data-kernel-import`）在 `declaration.ts` 改经端口后照常通过。
- [ ] T005 解析、端口与生成（设计第 2–4 节；REQ-KER-011、REQ-KER-006；验证：`dump-config.test.ts`、`restricted-rows.test.ts`、`dialects.test.ts` 转绿；`pnpm typecheck`）
  - `dump-config.ts`：`parseRowShapes`、`restrictedRows`；`parseDumpConfig` 输出不变。
  - `packages/kernel-port/src/driver.ts`：两个可选方法；`fake-kernel.ts` 实现它们并提供不带它们的变体。
  - `types.ts`、`v0_2_2.ts`、`v0_2_2_rc2.ts`：设计第 3 节字段（允许清单按 T002；rc.2 显式写出）。
  - `tools/kernel-upgrade-check/src/base-rows.ts`：生成 `BASE_ROW_PACKAGES_*`（`null` 即失败）、`BASE_ROW_SHAPES_*`、`ROW_KEYS_*`、`KERNEL_TREE_PACKAGES_*`；`pnpm kernel:base-rows 0.2.2-rc.1` 与 `pnpm kernel:base-rows 0.2.2-rc.2 --bin <rc.2 bin 绝对路径>`；**`BASE_ROWS_*` 不变**：`JSON.stringify(BASE_ROWS_<版本>)` 与 `git show HEAD:<文件>` 版本的同一表达式相等（脚本 `.tmp/p050/base-rows-equal.ts`）。
  - `adapter.ts` 的 `preparation()` 装配两个方法。
  - `tools/docs-gate`：`DIALECT_ONLY_TERMS`（含 `dsh-agent-preset`）、`TERMS_EXEMPT`、`cli.ts` 第 74 行提示。
- [ ] T006 入库报告与取得集（设计第 5 节；REQ-PLG-004；验证：`intake.test.ts` / `plugin-fixtures` 单测；`pnpm runtime-personal:image:check`（rc.1））
  - `classify.ts` 导出 `isStaticallyLoadable`；`apps/runtime-host/sandbox/intake.ts` 写 `loadable`；`ReportPackage.loadable?`、`PluginArchiveRef.packages[].loadable?`；`tools/plugin-fixtures` 写 `loadable`。
  - 入库宿主 `/intake/reference` 返回 `served`（回环视图库记录经 stdout 交给启动器，启动器校验形状与上限、只保留候选归档包清单中的（名、版本），格式错误按空集）；core 端口 `reference()` 的返回类型同步。
  - `PluginArchiveRef.packages[]` 增加 `loadable?`、`bundled?`，逐处传递：`report-schema.ts`（可选布尔 / 数组）、`intake-worker.ts` 的 `StoredPackage`、`authoring-service.ts` 的草稿包、`installs.ts` 与平台审核试用项的引用构造、`archive-build.ts`。
- [ ] T007 core（设计第 6–9 节；REQ-PLG-004、REQ-KER-011、REQ-PLG-005；验证：T004 的 core 用例转绿，`pnpm vitest run --project unit packages/core`）
  - `preparation.ts`：`restrictedRowsOf`、`restrictedVerdict`、`kernelScopeContent`、`ownPackagesOf`、`restrictedArchives`。
  - `intake-worker.ts`：参考准备前的能力与作用域检查；参考准备后的受限行（`reference-failed` → `kernel-package-row` → `row-collides-base`）；整个版本被拒。
  - `declaration.ts` 第 325 行改经 `kernelScopePackage`（失败即拒绝），去掉 `startsWith`。
  - `draft-decision.ts`：`kernelScopeContent`。
  - `PreparationStore.latestOk` 返回 `served`；只核对记录沿用 `served`（`finish` 时写入同一 `served`）；`PreparationRecord` 增加 `served`。
  - `pipeline.ts`：核对前的作用域检查（包名与 `bundled` 名）；`!checked` 时只在插件集非空时设 `kernel-package-row`，空插件集照旧比较；try 内只设 `verdict = { equal: false, code: 'kernel-package-row' }`；try 之后、重建判断之前 `if (verdict.code === 'kernel-package-row') return await fail('verify', 'kernel-package-row', 'refused')`；审计附加 `restrictedArchives`。
  - `apps/workbench/src/console/codes.ts` 与 `apps/workbench/src/api/authoring.ts` 的 `DRAFT_CODES`：中文说明。
- [ ] T008 真实 DSH 契约（AC2、AC5、AC6；REQ-PLG-005、REQ-KER-006；验证：`pnpm test:contract` 通过；`pnpm kernel:check 0.2.2-rc.2` 契约全部通过）
  - `authoring-draft-rows.contract.test.ts`：`draft-fresh` 改加载自己的包（测试名不变）；新增 `REQ-PLG-005 草稿以新 id 加载受限内核包即被拒`（`draft-restricted`：`dsh-tool-web` 与 `dsh-tool-todo` 两行；断言两行受限、`restrictedVerdict` 为 `draft-row-rejected`）。
  - `personal.contract.test.ts`：`REQ-KER-006 生成的基础行包与真实 --dump-config 相同`（含键集合与配置杂凑）。
  - T001 契约中判定部分的断言转绿。
- [ ] T009 夹具与红队（AC7、AC8；NFR-SEC-008、REQ-KER-010、REQ-PLG-001；验证：`pnpm plugin-fixtures:build --check`；`COMPOSE_PROFILES=isolation pnpm stack:up` 后 `pnpm test:isolation`）
  - 新夹具 `e2e/fixtures/dsh-plugins/redteam-kernel-row/`，只进 `isolation` profile 指派（`tools/stack` 的 `NFR-SEC-008 红队夹具只在 isolation profile 中出现` 覆盖它）；`pnpm plugin-fixtures:build --write`（同时写入各夹具的 `loadable`）。
  - 改正 `e2e/fixtures/dsh-plugins/redteam-bundle/cordis.patch.yml` 头部关于核对沙箱求值 `!!js` 的过时注释。
  - `e2e/personal/redteam-plugins.isolation.test.ts`：`NFR-SEC-008 只含配置的组合包以新 id 加载 dsh-tool-bash：关闭本地工具的空间中 bash 不可用`（含阳性对照与"静态分类为不可执行"断言）。
  - `compat.isolation.test.ts` 照常通过（`agent-preset-row` 按 T002：留在样例集，或移出并改为拒绝用例）。
- [ ] T010 文档同步（设计"需要同步的文档"第 3–6 项；验证：`pnpm docs:check`）
  - kernel-surface #15、#17、#22、新包一行、"已知行为"（E1–E6）、"规格 050 的升级复核"小节、verified-by（只引用已提交路径）；R151（"自 rc.1 起"）；`dsh-upgrade.md`；`plugin-market.md`"受限内核包行的存量处理"与部署时重启个人 / 创作实例。
- [ ] T011 存量演练（AC10；验证：`.tmp/p050/backfill-query.ts` 在注入前 0 行、注入 `redteam-kernel-row` 指派并触发一次准备后恰为该夹具（`restrictedArchives` 指向它）；记录写入设计"实测"）
- [ ] T012 完成的定义（验证：全部命令通过）
  - `pnpm check`；`pnpm test:contract`；`pnpm kernel:check 0.2.2-rc.2`；`pnpm runtime-personal:image:check`（rc.1；rc.2 随 9.5a T008）；`pnpm test:isolation`；`pnpm stack:up && pnpm stack:smoke`；`pnpm e2e`；`pnpm plugin-fixtures:build --check`；`pnpm docs:check`。
  - 审查：安全审查（必须）、内核边界审查、文档一致性审查。
  - 路线图 9.5b 状态与进展日志（协调者）；R151 关闭或降级。

## 实施状态（实施代理维护，中断后从这里接续）

- 2026-11-22 规格起草（待审），尚未开始实施。
- 2026-11-22 写入协调者决定 1–5（agent 预设由 E2 决定、入库拒绝含内核作用域包的归档、ADR-0045 注记、存量确认、整个版本被拒）；仍待审。
- 2026-11-22 按安全审查与内核 / 文档审查（"修后批准"）修订：任务重排为 T001–T012（实测写成契约、E2 两个版本、接口含 `served`、入库报告 `loadable` 与镜像检查、流水线短路、门禁与文案）；仍待审。
- 2026-11-22 按复审修订后批准（autonomous，安全 / 内核边界 / 文档一致性审查与复审通过），尚未开始实施。
