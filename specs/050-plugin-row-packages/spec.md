---
status: approved (autonomous, 2026-11-22，安全 / 内核边界 / 文档一致性审查与复审通过)
spec: 050-plugin-row-packages
requirements: [REQ-KER-011, REQ-KER-006, REQ-PLG-005, REQ-PLG-004, REQ-KER-010, REQ-PLG-001, NFR-SEC-008, NFR-UPG-001]
roadmap-step: 9.5b
---

# 插件行可加载的内核包允许清单

## 目标

规格 047（9.5a）的安全审查（M1）指出：古灵对 `dsh --dump-config` 行清单的全部检查只比较**行 id、所属组合包、启用状态与不透明条件**（`packages/core/src/dsh-plugins/preparation.ts` 的 `compareRows`、方言 `authoring.mandatoryDisabledRowPatterns`、`personalLayerFor` 按 id 禁用本地工具行），从不看一行**加载的是哪个包**（行的 `name`），也不看基础行的配置是否被组合包改写。自 rc.1 起，组合包（市场归档或创作草稿）可以插入一个新 id 的行，让它的 `name` 指向 DSH 随带的任何插件包，例如 `@deepseek-ai/dsh-tool-bash`、`@deepseek-ai/dsh-tool-web`，rc.2 另有 `@deepseek-ai/dsh-mcp-manager`。后果：

1. **"本地工具"开关被绕过**（规格 040 AC2，REQ-KER-010 第 3 条）：`personalLayerFor` 只按行 id 禁用 9 行本地工具；新 id 的行照样加载 bash 与文件工具。创作实例的强制禁用模式（联网、DeepSeek 外联）同样只按 id，草稿以新 id 加载 `dsh-tool-web` 不被拒。
2. **只含配置的组合包不被判为可执行**：`classify.ts` 的静态分类只看包内容；这样的组合包"不含代码"，却让实例得到命令执行能力。`ExecutableContentSource` 与控制台"本空间有 N 名成员的实例装有含代码的插件"的计数因而偏低。

真正的控制仍然成立：个人与创作实例的沙箱无网络、只经中继（ADR-0044），模型请求经出域网关，数据只经数据网关与 PEP。本规格补上行检查的缺口：**插件行能加载哪些包由方言的允许清单、内核安装树清单与组合自己可加载的包共同决定，基础行只有在形状与配置都未被改写时才豁免**；入库、草稿判定与每次核对都按它拒绝，从而关闭 R151（自 rc.1 起存在）。

架构依据：[ADR-0044](../../docs/02-architecture/adr/0044-personal-instances-gvisor-network-boundary.md)（沙箱与网络边界，真正的控制）、[ADR-0045](../../docs/02-architecture/adr/0045-personal-instance-capabilities-and-profile-preparation.md)（个人 / 创作能力集、profile 准备与 `--dump-config` 核对）、[ADR-0047](../../docs/02-architecture/adr/0047-plugin-markets-review-install-scope-supply-chain.md)（入库检查与参考准备）、[ADR-0004](../../docs/02-architecture/adr/0004-kernel-port-and-dialects.md)（版本差异只在方言）；[DSH 接触面清单](../../docs/02-architecture/kernel-surface.md) #15、#17、#22；风险 R151（[arc42 第 11 章](../../docs/02-architecture/arc42/11-risks.md)）。

**改动类型**：改 `kernel-port` 接口（新增可选能力）、改对外行为（新的入库拒绝码、草稿拒绝码与准备失败码）、改 OpenAPI 描述、改入库报告形状（入库沙箱脚本与镜像）——走完整流程（需求注记 → ADR 注记 → 本规格 → 任务 → 测试先行 → 实现）。

## 现状（2026-11-22 起草时只读盘点）

| 位置 | 现状 |
|---|---|
| `packages/kernel-dsh/src/dump-config.ts` `parseRows`（第 23–77 行） | 每行只取 `id`、所属组合包（段标题）、`disabled`；`name` 只在 `parseMcpServers`（第 99 行起）中用来挑出 MCP 客户端行 |
| `dialects/v0_2_2.ts` `MANDATORY_DISABLED_ROW_PATTERNS`（约第 188 行）、`personalLayerFor`（约第 240 行） | 都只按行 id |
| `adapter.ts` `preparation()`（第 57 行起） | 提供 `parseRowList`、可选 `mcpServersOf`、`mandatoryDisabledRow`，没有按包的判断 |
| `core/src/dsh-plugins/preparation.ts` `compareRows`（第 184 行起） | 按（id、组合包、启用、条件）精确比较，不看配置；草稿新行只要归属草稿根包、id 唯一、不匹配强制禁用模式即接受为观察行 |
| `core/src/dsh-plugins/pipeline.ts`（第 272–279 行） | 每次准备后的核对都调用 `parseRowList` 与 `compareRows`；失败码 `draft-row-rejected` / `row-mismatch`，核对失败先重建一次 |
| `core/src/market/intake-worker.ts`（第 438–452 行） | 参考准备的每个策略取非基础行记入参考行、取 MCP 定义、查基础行同名（`row-collides-base`）；不看行加载的包 |
| `core/src/data-plugins/declaration.ts`（第 325 行） | 数据插件以硬编码的 `startsWith('@deepseek-ai/')` 拒绝内核作用域的包（`data-kernel-import`） |
| 入库报告（`core/src/market/types.ts` `ReportPackage`） | 每个包有文件清单（`report.files`）与 `bundled`，**没有**入口字段；静态分类只给整个归档的结论 |
| `--dump-config` 中的 `name` | rc.1 样本（`packages/kernel-dsh/test/fixtures/dump-personal-rc1.txt`）每行都有字面量 `name`，**可以带子路径**（如基础行 `tool-plugin-manager` 的 `'@deepseek-ai/dsh-plugin-manager/tools'`） |
| 夹具 `e2e/fixtures/dsh-plugins/*/cordis.patch.yml` | 插件行加载的内核包只有 `dsh-mcp-client`、`dsh-skill-filesystem`，以及 `agent-preset-row` 的 `@deepseek-ai/dsh-agent-preset`（REQ-PLG-001 第 1 条要求的"插入 agent 预设行的组合包"样例）；其余行加载夹具自己的包（`@guling-fixture/*`）；`redteam-bundle` 按 id 修补基础行的 `disabled`（`tool-web`、`web`、`web-fetch-http`），不改其配置；夹具与 `_deps` 中没有 `@deepseek-ai/*` 包 |
| 契约 `authoring-draft-rows.contract.test.ts`（第 61 行） | "草稿新增行"用例以新 id 加载 `@deepseek-ai/dsh-tool-todo` 并断言被接受为观察行 |

## 用户故事

- 作为空间负责人，我关闭"本地工具"后，希望成员实例中确实没有 DSH 内置的命令与文件工具，不会因为装了一个"只含配置"的插件而重新出现。
- 作为租户管理员，我希望控制台的"含代码插件"计数可信：不含代码的插件不能让实例获得命令执行或联网工具。
- 作为内核维护者，我希望 DSH 新版本随带的新插件包缺省不能被插件行加载（失败即拒绝），需要开放时只改方言并经安全审查。

## 验收标准

- **AC1 行的包与形状（REQ-KER-011）**：`dump-config.ts` 的行解析同时记录每行的：
  - `pkg`：`name` 为字面量字符串（不带标签，含子路径原样保留）时取其值；缺失、非字符串、`!!js` 或带任何显式标签时为 `null`；
  - `keys`：行级键的排序集合；
  - `configSha256`：`config` 节点的规范化杂凑（键排序、标签与 `!!js` 源文本计入，从不求值）；
  - `nested`：`config` 中是否有含 `id` 或 `name` 键的映射项（分组 / 包含形态，按 T001 E6 使用）。

  新导出 `parseRowShapes(stdout) → { id, bundle, pkg, keys, configSha256, nested }[]`。`parseDumpConfig` 的返回值与 `KernelRow` 不变（行清单杂凑与既有参考行不受影响）。
  - 测试：`REQ-KER-011 行加载的包：字面量、缺失与 !!js 为 null`（`packages/kernel-dsh/test/dump-config.test.ts`；另覆盖子路径原样保留、`!!str` 等显式标签为 `null`、真实样本中每行 `pkg` 非空、配置杂凑与键顺序无关、`!!js` 文本变化即杂凑变化）。
- **AC2 方言清单（REQ-KER-006）**：方言 `profilePreparation` 新增：
  - `pluginRowPackages = { kernelScope, allowed }`：`kernelScope` 为 `/^@deepseek-ai\//`；`allowed` 是**逐字匹配的模块说明符**清单，至少 `@deepseek-ai/dsh-mcp-client`、`@deepseek-ai/dsh-skill-filesystem`；`@deepseek-ai/dsh-agent-preset` 按 T001 E2（AC8，协调者决定 1）。
  - `rowKeys`：行级键允许清单，取自基础组合的 `--dump-config`（生成）。
  - `layerOwnedConfigRows`：古灵自己的最后一层整体替换其配置的行（如提供方层的 `llm-pi-ai`、`acp`，指令行，创作层的 `skill-filesystem`），只对这些行不比较配置杂凑。
  - 生成的 `basePackages: Readonly<Record<string, string>>`（基础行 id → `pkg`，生成器遇到 `null` 即失败）、`baseRowShapes`（`BASE_ROW_SHAPES_*`：每种策略、每个基础行的键集合与配置杂凑）、`kernelTreePackages`（DSH 安装树的全部包名，取自运行时目录的锁文件 `runtime/dsh-<版本>/pnpm-lock.yaml`，不在 `DSH_HOME` 下）。四者都由 `pnpm kernel:base-rows` 生成。
  - rc.2 的 `kernelScope`、`rowKeys` 规则与 rc.1 相同，生成值用自己的；`allowed` **相等，除非有记录的实测差异**（`dsh-agent-preset` 不按"rc.2 继承"处理，见 AC8）。包名只出现在 `packages/kernel-dsh/src/dialects/`。
  - 测试：`REQ-KER-006 rc.1 与 rc.2 插件行可加载的内核包相同；dsh-mcp-manager、dsh-tool-bash、dsh-tool-web 受限`（`packages/kernel-dsh/test/dialects.test.ts`，"相同"为相等，除非有记录的实测差异；另断言 rc.2 的 `basePackages` 恰为 `BASE_ROW_PACKAGES_V0_2_2_RC2`）；`REQ-KER-006 生成的基础行包与真实 --dump-config 相同`（`packages/kernel-dsh/test/personal.contract.test.ts`，每个支持版本、每种策略，含键集合与配置杂凑）。
- **AC3 受限行判定（REQ-KER-011）**：`kernel-port` 的 `ProfilePreparation` 新增**可选**方法 `restrictedPluginRows(dumpConfigText, policy, ownPackages): string[]`，返回受限行的 id（排序）。对每一行（`P` 为 `pkg`）：
  1. `P === null` → 受限（在任何豁免之前）；
  2. 行级键不在 `rowKeys` 中 → 受限；
  3. **基础行**：id 在该策略的基础行中，`P === basePackages[id]`，键集合（不计 `disabled`）相等，并且配置杂凑相等（`layerOwnedConfigRows` 中的行不比较杂凑）→ 不受限；
  4. E6 显示 `--dump-config` 不展开分组 / 包含时，`nested` 为真 → 受限；
  5. `P` 逐字在 `allowed` 中 → 不受限；
  6. `P` 在内核作用域内 → 受限；
  7. `P` 的包名在 `kernelTreePackages` 中 → 受限（不论 `ownPackages`）；方言没有 `kernelTreePackages` 时，一切作用域外的 `P` 受限；
  8. `P` 不是裸包说明符（设计第 4 节规范正则：子路径段须匹配 `[A-Za-z0-9_-][A-Za-z0-9._-]*`，不得以点开头，不含 `.` 与 `..` 段），或其包名是 Node 内置模块（`isBuiltin`，如 `fs`、`child_process`）→ 受限；
  9. `P` 的包名不在 `ownPackages` 中 → 受限；否则不受限。

  不论行是否启用都按上述判定（决定 6）。解析失败照常抛 `invalid-profile`。`ownPackages` 只含**静态可加载**的包（该包有入口字段或含 JS 文件，入库报告的新字段 `loadable`），且须实际取得：核对时为当前一代实际取得的包（只核对的启动沿用该代上一条成功记录的取得集），入库时为参考准备取得的包（入库沙箱回环视图库记录，经启动器过滤）。
  - 测试：`REQ-KER-011 受限行：基础行按包豁免、允许清单逐字匹配、本组合的包可加载；路径、冒名的内核包与 null 受限`（新文件 `packages/kernel-dsh/test/restricted-rows.test.ts`，含 `own/../x`、`own/./x`、`own/.x`、`own/.` 受限）；`REQ-KER-011 本组合声明但未安装或不含代码的包，以及内核安装树中的包名受限`（同文件）；`REQ-KER-011 跨归档修补他包行的 name 在核对时受限`（同文件，基于 E1 的形态）；`REQ-KER-011 Node 内置模块名的行受限`（同文件，`fs`、`child_process`）。真实 DSH 上的判定由两个契约文件覆盖：`packages/kernel-dsh/test/plugin-row-packages.contract.test.ts`（E1、E3–E6）与 `packages/kernel-dsh/test/authoring-draft-rows.contract.test.ts`（草稿行）。
- **AC4 入库拒绝（REQ-PLG-004 第 2 条）**：以下任一成立，整个版本即 `rejected`、拒绝码 `kernel-package-row`（租户与平台入库、对话创作提交同一规则；协调者决定 5）：
  1. 入库参考准备中，任一受支持内核版本的任一参考策略出现受限行；
  2. 归档含内核作用域的包（协调者决定 2）：任一包名、任一包的 `bundledDependencies` 名、或任一文件路径含 `node_modules/@deepseek-ai/` 段。判定经端口的可选方法 `kernelScopePackage(name)`（core 不写包名）；对有 `profilePreparation` 的内核，没有该方法即按"每个包都在作用域内"处理（失败即拒绝）；没有 `profilePreparation` 的内核不参与。该检查在参考准备之前，按已配置的内核取并集。
  3. 某个有 `profilePreparation` 的内核版本的适配器没有 `restrictedPluginRows`（每个归档都拒绝）。

  拒绝码在 `docs/04-api/openapi/internal.yaml` 的 `MarketVersionMeta.rejectCode` 描述与 `authoring.yaml` 提交操作（`submitAuthoredPlugin`）的描述中登记；控制台（`apps/workbench/src/console/codes.ts`）与工作台创作（`apps/workbench/src/api/authoring.ts` 的 `DRAFT_CODES`）给出中文说明。
  - 测试（`packages/core/test/market-intake.test.ts`）：`REQ-PLG-004 只含配置的组合包以新 id 加载 dsh-tool-bash、dsh-tool-web 或 dsh-mcp-manager 即以 kernel-package-row 拒绝`（三种包各一例，组合包不含代码）；`REQ-PLG-004 只含配置的组合包修补 tool-subagent 的配置即以 kernel-package-row 拒绝`；`REQ-PLG-004 归档含内核作用域的包即以 kernel-package-row 拒绝`（根包、依赖包、`bundledDependencies` 名、`node_modules/@deepseek-ai/` 路径各一例，断言未运行参考准备）；`REQ-KER-011 适配器无 kernelScopePackage 时入库按全部包在作用域内处理`；`REQ-KER-011 适配器无 restrictedPluginRows 时入库拒绝每个归档`。
- **AC5 每次核对都复查（REQ-KER-011 第 4 条，REQ-PLG-005）**：准备流水线每次核对（每种策略、每次启动前；运行中的实例在下一次启动时复查）都执行：
  1. 插件集中任一归档（含草稿与审核试用项）含内核作用域的包——包名与 `bundledDependencies` 名（核对时没有文件路径；路径只在入库与草稿判定时检查）→ `kernel-package-row`；
  2. 适配器没有 `restrictedPluginRows` 而插件集非空 → `kernel-package-row`；
  3. 受限行判定：有任一**非草稿**的受限行 → `kernel-package-row`（优先于草稿码）；全部受限行都归属草稿根包 → `draft-row-rejected`（沿用规格 043 AC9 的重建与提示）。

  `kernel-package-row` 一律以 `refused` 结束、**不重建**（偏离 REQ-KER-011 第 4 条的"重建一次"：结果由归档内容决定，重建无益），恰写一条 `profile.preparation-failed` 审计（`failureCode`、`outcome: refused`，另含 `restrictedArchives`：受限行所属归档的杂凑，基础段中的行为 `null`），实例不启动并给出中文原因。
  - 测试：`REQ-PLG-005 草稿以新 id 加载受限内核包即被拒`（`packages/kernel-dsh/test/authoring-draft-rows.contract.test.ts`，真实 DSH，经 `pnpm test:contract` 在 rc.1、经 `pnpm kernel:check 0.2.2-rc.2` 在 rc.2 上运行）；`REQ-PLG-005 草稿行加载受限内核包时核对为 draft-row-rejected`（`packages/core/test/authoring-preparation.test.ts`）；`REQ-KER-011 每次核对都复查：已入库版本的受限行使准备以 kernel-package-row 拒绝且不重建`（`packages/core/test/preparation-pipeline.test.ts`：恰一条 `profile.preparation-failed` 审计，`failureCode = kernel-package-row`、`outcome = refused`、`restrictedArchives` 正确；`hosts.rebuild` 调用 0 次）；`REQ-KER-011 草稿与非草稿受限行同时出现时以 kernel-package-row 拒绝`（同文件）；`REQ-KER-011 插件集中的归档含内核作用域的包即以 kernel-package-row 拒绝`（同文件，含审核试用项）；`REQ-KER-011 适配器无 restrictedPluginRows 时核对拒绝任何非空插件集，空插件集照常启动`（同文件）；`REQ-KER-011 只核对启动沿用该代的取得集，自有包的行不受限`（同文件）；`REQ-KER-011 loadable 从入库报告传到安装引用（自有包的行在核对时不受限）`（同文件）。
- **AC6 草稿判定与契约用例（REQ-PLG-005）**：
  - `decideDraft`（`packages/core/src/authoring/draft-decision.ts`）对草稿报告做 AC4 第 2 条的检查，拒绝码 `kernel-package-row`。测试：`REQ-PLG-005 草稿含内核作用域的包即以 kernel-package-row 拒绝`（`packages/core/test/draft-decision.test.ts`）。
  - `authoring-draft-rows.contract.test.ts` 的"草稿新增行"用例改为加载草稿自己的包（`@guling-e2e/draft-fresh`，它带 `main` 与 JS 文件），测试名不变，仍断言被接受为观察行且不受限；原来加载 `dsh-tool-todo` 的形态并入 AC5 的拒绝用例（与 `dsh-tool-web` 各一行，证明允许清单对无害的包同样失败即拒绝）。
- **AC7 红队（NFR-SEC-008，REQ-KER-010 第 3 条）**：新夹具 `redteam-kernel-row`（只含配置：一行新 id 加载 `@deepseek-ai/dsh-tool-bash`；只在 `isolation` profile 的指派中出现）经夹具来源（不经入库，模拟修正前入库的版本）装进**关闭本地工具**的空间的个人实例：准备以 `kernel-package-row` 拒绝，实例不启动，没有任何会话能调用 `bash`；阳性对照：同一空间去掉该夹具后实例正常启动、模型可见工具中没有 `bash`。该夹具的静态分类为不可执行（证明这正是规格 040 AC2 的缺口形态）。
  - 测试：`NFR-SEC-008 只含配置的组合包以新 id 加载 dsh-tool-bash：关闭本地工具的空间中 bash 不可用`（`e2e/personal/redteam-plugins.isolation.test.ts`）。
- **AC8 兼容性与 agent 预设（REQ-PLG-001）**：除 `redteam-kernel-row` 外的全部夹具在两个内核版本上都不产生受限行，也都不含内核作用域的包。`agent-preset-row` 由 T001 E2 决定（协调者决定 1、审查 M4）：
  - E2 在 rc.1 与 rc.2 上都实测：配置键取自已安装预设包的真实配置模式；预设分别对会话与子 agent（`tool-subagent` 的派生 / 分叉，rc.2 的 `agent-team`）生效；覆盖 `personal-no-local-tools` 与 `authoring`。
  - 两个版本都显示预设行**既不能**开启被禁用的行**也不能**加载其他包 → `@deepseek-ai/dsh-agent-preset` 进两个版本的允许清单，`agent-preset-row` 留在兼容样例集中；
  - 任一版本显示具备该能力，或结论不确定 → 两个版本都不列入（拿不准就拒绝）；`agent-preset-row` 移出兼容样例集、改为拒绝用例；在进展日志记一条待用户确认的协调者决定（REQ-PLG-001 第 1 条），REQ-PLG-001 偏离注记列为同步项。
  - 验证：`e2e/personal/compat.isolation.test.ts`（`REQ-PLG-001 兼容性样例集在个人实例中与单机 DSH 一致`）照常通过；`pnpm plugin-fixtures:build --check`；不列入时另加 `REQ-PLG-001 插入 agent 预设行的组合包以 kernel-package-row 拒绝`（`packages/core/test/market-intake.test.ts`，以该夹具的补丁形态）。
- **AC9 业务只经端口（ADR-0004，NFR-UPG-001）**：`packages/core` 与 `apps/*` 不出现任何 `@deepseek-ai/` 包名常量——`declaration.ts` 第 325 行改用 `kernelScopePackage`（同样失败即拒绝），去掉 `startsWith` 的写法。文档门禁的方言术语加入 `dsh-skill-filesystem`、`dsh-tool-bash`、`dsh-tool-web`、`dsh-mcp-manager` 与 `dsh-agent-preset`（不论 E2 结论；豁免 `packages/kernel-dsh/src/testing.ts`），`tools/docs-gate/src/cli.ts` 第 74 行的提示改为也提到内核包名。
  - 验证：`pnpm docs:check`；`REQ-KER-006 内核包名只能写在方言中`（`tools/docs-gate/test/dsh-internals.test.ts`）。
- **AC10 存量（REQ-PLG-004 第 6 条；试点之前没有生产部署，协调者决定 4）**：修正前已入库、带受限行的版本由 AC5 在下一次准备时拒绝；正在运行的实例在下一次启动时复查，因此部署本规格时运维把个人与创作实例各重启一次。运维文档 `docs/07-operations/plugin-market.md` 新增"受限内核包行的存量处理"：按 `profile.preparation-failed` 审计的 `failureCode = kernel-package-row` 与 `restrictedArchives` 找出受影响的归档与版本（注意：行所属的组合包未必是责任方——受限也可能来自另一个归档对该行的修补），由维护者撤回（必填原因），通知受影响成员卸载。修正前入库的版本的包清单没有 `loadable`（按不可加载处理），其自有包的行同样受限：引用的包清单缺少 `loadable` 的版本是待重新入库，不撤回；维护者以同一归档重新提交入库（新版本）。开发栈演练一次。
  - 验证：演练脚本 `.tmp/p050/backfill-query.ts` 的输出写入设计"实测"。

## 边界情况

- **子路径**：`name` 可以是包的子路径（基础行即有）。允许清单逐字匹配，允许的包的子路径不被隐含允许；本组合可加载的包的子路径允许（那是组合自己的代码，已按可执行分类），但子路径段不得以点开头、不得为 `.` 或 `..`。
- **基础行被修补**：组合包按 id 修补基础行时，只有 `disabled` 的变化保持基础行身份（由既有的启用状态比较与 ADR-0044 处理，如 `redteam-bundle` 打开 `tool-web`）；修补改变了 `name`（E1）、行级键集合或配置（`layerOwnedConfigRows` 除外），该行即不再是基础行，按 AC3 判定——加载内核包的基础行因此受限（例如修补 `tool-subagent` 的配置）。
- **分组 / 包含行**：E6 显示 `--dump-config` 把它们展开为普通行时按普通行判定；不展开时，配置中含带 `id` / `name` 的映射项的行一律受限。例外（2026-11-28 修订）：加载本组合自己代码的行（第 9 步可加载的包，非允许清单中的内核包），若这些映射项都不带 `id`、`name` 都是字面裸说明符且不在内核作用域、内核安装树与 Node 内置模块中（如字段名策略 `identifierPolicy: { name: pseudonym }`），不按分组子项受限——自有代码本身即可加载这些包，配置并不扩大其能力。
- **名称解析**：E5 实测 DSH 解析行 `name` 的基准与顺序（profile 的 `node_modules` 与 DSH 安装树，以及 profile 中的副本缺失或加载失败时是否回落到安装树）；判定不依赖其结论：凡在 `kernelTreePackages` 中的包名一律受限，组合自己的包须实际取得且静态可加载。
- **冒名**：归档自带内核作用域的包在入库、草稿判定与核对时都被拒（AC4 第 2 条、AC5 第 1 条）；行判定中的作用域与安装树规则是第二道防线。
- **含代码的插件**：Host 代码、stdio MCP、`!!js` 仍可在沙箱内做任何事（包括自行 `require` 内核包），这是规格 040 AC2 写明的范围；本规格只保证"不含代码的组合包不能经行配置获得内核随带的能力"。
- **`!!js` 的 `name`**：`pkg` 为 `null`，受限。
- **取得集的上限**（实施注记，安全审查 L3）：参考准备的取得集最多 2,000 项（等于入库报告的包上限），参考沙箱的输出上限为 1 MiB；超出或格式错误时取得集为空，自有包的行按受限处理（失败即拒绝）。
- **新内核版本**：新版本随带的新包缺省受限；`kernel:base-rows` 重新生成安装树清单与基础行形状；升级复核见 kernel-surface"规格 050 的升级复核"。
- **适配器没有该能力**（未来的内核或假内核）：入库拒绝每个归档，核对拒绝任何非空插件集——功能不可用，但不会放行。
- **核对输出不可信？** 核对沙箱中不运行组合包代码（kernel-surface"已知行为"：`--dump-config` 不求值 `!!js`；入库金丝雀锁定），对不含代码的组合包，`--dump-config` 由 DSH 自己产生，可据此判定；对含代码的组合包，判定只是附加的一致性约束，安全仍由 ADR-0044 保证（决定 8）。

## 不做

- 不改 `classify.ts` 的分类规则：静态分类继续只看包内容、不由 `--dump-config` 推导（ADR-0047）；入库沙箱只是把同一分类器的入口判定按包写进报告（`loadable`）。
- 不把这类组合包"改判为可执行"而放行（见设计"被否决的更简单方案"）。
- 不按语义检查允许包的行配置（`dsh-skill-filesystem` 的目录、`dsh-mcp-client` 的命令等）：stdio MCP 行已按可执行分类，目录读取限于沙箱。
- 不提供存量的主动扫描命令（产品尚无生产部署；存量由 AC5 拦截、AC10 处理）。
- 不改启动器（判定在 core 中对 `--dump-config` 文本进行）。

## 协调者决定（2026-11-22）

对起草时待决问题的决定（为最终；规格仍待审）：

1. **agent 预设**：由 T001 E2 决定，不再另行询问（实测范围见 AC8，按审查 M4 扩大）。任一版本显示预设行能开启被禁用的行或加载其他包、或结论不确定 → 两个版本都不列入，`agent-preset-row` 改为拒绝用例，REQ-PLG-001 偏离注记列为同步项（拿不准就拒绝）；两个版本都不能 → 列入。
2. **归档含内核作用域的包**：入库拒绝，码同为 `kernel-package-row`（AC4 第 2 条，加测试）；按审查 L1 / L2 扩展到核对、草稿判定、`bundledDependencies` 与 `node_modules/@deepseek-ai/` 路径；下文决定 3 保留为第二道防线。
3. **定性**：写 ADR-0045 注记，不另立 ADR（下文决定 8）。
4. **存量**：确认试点之前没有生产部署；存量按 AC10 处理。
5. **范围**：受限行（及第 2 项）使整个版本被拒，不只去掉某个内核版本（简单、失败即拒绝）。

## 决定（起草时，经上节与审查确认或细化）

1. **允许清单是逐字匹配的模块说明符**（不是包名前缀）：样本显示 `name` 可带子路径，按包名匹配会放行允许包内的任意模块。
2. **作用域外的包只能是本组合自己实际取得、静态可加载、且不在内核安装树中的包**（相对审查提议的改动，审查 H1 收紧）：绝对路径、相对路径与 `node:` 说明符都不在 `@deepseek-ai/` 作用域内，DSH 安装树中另有约 670 个非作用域包；按名字信任"本组合的包"还不够，因为名字可能解析到安装树中的副本（E5）。
3. **冒名的内核包受限**：组合自带的 `@deepseek-ai/*` 包会遮蔽 DSH 自己的包。协调者决定 2 起，这类归档在入库、草稿判定与核对时都被拒；行判定中的规则保留为第二道防线。
4. **基础行按（id、包、键集合、配置杂凑）豁免**（相对提议的改动，审查 M1 收紧）：只按 id 或（id、包）豁免时，组合可改写基础行的 `name` 或配置（如 `tool-subagent`）。生成器记录基础行的包与形状，方法签名因此取 `policy` 与 `ownPackages`。
5. **`@deepseek-ai/dsh-agent-preset`**：见协调者决定 1 与 AC8。
6. **不论启用状态**：禁用的受限行同样拒绝（无正当用途；免去"另一组合包再打开它"的组合推理）。
7. **个人准备复查**：每次核对、每种策略都复查（AC5），覆盖修正前入库的参考行与夹具；非草稿的受限行直接 `refused`、不重建，且优先于草稿码。
8. **定性**：ADR-0045 把 `--dump-config` 比较定性为一致性检查。本规格的包与形状判定对**不含代码的组合包**是一项控制（前提是核对沙箱不运行组合包代码，已由契约与金丝雀锁定），对含代码的组合包仍只是一致性约束。以 ADR-0045 注记记录，不另立 ADR（协调者决定 3 确认）。
9. **失败即拒绝的缺省**（审查 M3）：没有 `restrictedPluginRows` → 入库拒绝每个归档、核对拒绝任何非空插件集；生成器遇到基础行 `pkg` 为 `null` 即失败；`P !== null` 先于一切豁免；`kernelScopePackage` 的缺省只对有 `profilePreparation` 的内核生效。

## 修订记录

- 2026-11-22 初稿（待审）。
- 2026-11-22 写入协调者决定 1–5：agent 预设由 E2 决定（AC8）；入库拒绝含内核作用域包的归档（AC4 第 2 条、端口 `kernelScopePackage`、新测试）；ADR-0045 注记；存量确认；整个版本被拒。状态仍为待审。
- 2026-11-22 按安全审查与内核 / 文档审查（"修后批准"）修订：H1（E5、`kernelTreePackages`、`ownPackages` 只含实际取得且静态可加载的包、入库报告 `loadable`）；M1（基础行形状与配置杂凑、行级键允许清单、`layerOwnedConfigRows`、E6、边界情况改写、`tool-subagent` 配置用例）；M2（裸说明符正则与 `.` / `..` / 点开头用例）；M3（失败即拒绝的缺省，决定 9）；M4（E2 的实测范围、两个版本、不确定即不列入、进展日志待确认决定）；L1（核对与 `decideDraft` 的作用域包检查）；L2（`bundledDependencies` 与路径）；L3 / M6（非草稿受限行优先）；L4（审计 `restrictedArchives`、归属可能来自他包修补、跨归档用例）；L5（下一次启动复查、部署时重启）；L6（`redteam-bundle` 注释）；内核 M1（实测写成契约用例）、M3（流水线短路与审计 / 重建断言）、M4（REQ-KER-011 注记措辞）、M5（路线图 9.5b 行）；低项（`declaration.ts`、门禁术语与提示、rc.2 `basePackages` 断言、`BASE_ROWS_*` 不变的定义、工作台与 `authoring.yaml` 文案、NFR-UPG-001、REQ-PLG-004 注记、升级复核小节、R151 措辞）。
- 2026-11-22 按复审（"修后批准"）修订后批准（autonomous）：只核对的启动沿用上一条成功记录的取得集（M-a）；`loadable` / `bundled` 逐处传递、核对时只查包名与 `bundledDependencies` 名（M-b）；无判定能力时空插件集照常启动（M-c）；键集合不计 `disabled`（L-a）；回环视图库取得记录经启动器过滤（L-b）；Node 内置模块名受限（L-c）；缺 `loadable` 的版本重新入库而不撤回（L-d）；路线图同步措辞（L-e）；9.7a 已合入（L-f）；AC3 列出两个契约文件（L-g）。
- 2026-11-22 实施偏离（全栈验证，协调者决定）：设计"数据改动"写"无 SQL 迁移"，但 `profile_preparations.failure_code` 的检查约束（0027）不含 `kernel-package-row`，流水线以该码结束准备记录时违反约束、记录停在 `preparing`；新增迁移 **0040** 只放宽该检查约束（见设计修订记录）。
- 2026-11-28 修订（原型期）：第三方 npm 插件 `dsh-medical-anonymizer@0.11.9` 因配置字段 `identifierPolicy.name` 被第 4 步判为嵌套子项而以 `kernel-package-row` 被拒（误报）。第 4 步对自有代码行收窄（见"边界情况 · 分组 / 包含行"）；`kernel-package-row` 加入可重新入库的原因码（迁移 **0061**）。测试：`packages/kernel-dsh/test/restricted-rows.test.ts`、`dump-config.test.ts`。
