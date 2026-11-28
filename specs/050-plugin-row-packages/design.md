---
status: approved (autonomous, 2026-11-22，安全 / 内核边界 / 文档一致性审查与复审通过)
spec: 050-plugin-row-packages
adrs: [ADR-0004, ADR-0044, ADR-0045, ADR-0047]
---

# 插件行可加载的内核包允许清单 设计

## 方案

### 1. 原则

- **允许清单，失败即拒绝**：一行能加载什么由方言的允许清单、内核安装树清单与组合自己可加载的包决定；新版本随带的新包、看不懂的 `name` 或行形状、适配器缺少该能力、生成值缺失，都按受限处理。
- **基础行只在原样时豁免**：id、包、行级键集合、配置杂凑全部等于生成值（古灵自己最后一层整体替换配置的行只比较前三项）。
- **版本差异只在方言**：内核作用域、允许的包、行级键、基础行形状、安装树清单只出现在 `packages/kernel-dsh/src/dialects/`；core 只经 `ProfilePreparation.restrictedPluginRows` / `kernelScopePackage` 得到结论，不知道任何包名。
- **判定只依据 DSH 自己的输出与宿主侧事实**：`--dump-config` 文本（核对沙箱中不运行组合包代码）、实际取得的包（中继记录（核对）/ 入库沙箱回环视图库记录（入库，经启动器过滤））、入库沙箱按包给出的静态可加载判定；不依据组合包的声明。

### 2. 解析（`packages/kernel-dsh/src/dump-config.ts`）

- `parseRows` 的每项增加：
  - `pkg: string | null`：`map.get('name', true)` 为 `Scalar`、`typeof value === 'string'`、`tag === undefined` 且不以 `!!js ` 开头时取其值；否则 `null`。与 `parseMcpServers` 中 `literal()` 的规则相同，抽成同一个私有函数。
  - `keys: string[]`：行级键（排序）；非字符串键即解析失败。
  - `configSha256: string`：`config` 节点的规范化序列化（映射键排序；标量带类型与标签；`!!js` 以其源文本计入、从不求值；别名先展开且受既有上限约束）的 SHA-256；没有 `config` 时为固定值 `absent`。
  - `nested: boolean`：`config` 子树中存在含 `id` 或 `name` 键的映射。
- 新导出 `parseRowShapes(stdout): RowShape[]` 与纯函数 `restrictedRows(stdout, rule, policy, ownPackages): string[]`（规则见第 4 节），便于单测；适配器只做装配。
- `parseDumpConfig` 的返回值不变（`KernelRow` 不加字段），因此 `compareRows`、行清单杂凑（`rowListSha256`）与已记录的参考行都不受影响。

### 3. 方言与生成（`dialects/types.ts`、`v0_2_2.ts`、`v0_2_2_rc2.ts`、生成的 `base-rows-*.ts`）

```text
profilePreparation.pluginRowPackages: { kernelScope: RegExp; allowed: readonly string[] }
profilePreparation.rowKeys:              readonly string[]                                    // 生成
profilePreparation.layerOwnedConfigRows: PolicyRecord<readonly string[]>                        // 手写，按策略
profilePreparation.basePackages:         Readonly<Record<string, string>>                     // 生成
profilePreparation.baseRowShapes:        PolicyRecord<Readonly<Record<string, { keys: readonly string[]; configSha256: string; otherSha256: string }>>> // 生成
profilePreparation.kernelTreePackages?:  ReadonlySet<string>                                  // 生成
```

- `v0_2_2.ts`：`kernelScope: /^@deepseek-ai\//`；`allowed: ['@deepseek-ai/dsh-mcp-client', '@deepseek-ai/dsh-skill-filesystem']`，T001 E2 在两个版本上都显示预设行既不能开启被禁用的行也不能加载其他包时加 `'@deepseek-ai/dsh-agent-preset'`（spec AC8）。MCP 客户端包名与 `mcpRows.clientPackage` 取同一常量。`layerOwnedConfigRows`：提供方层的 `llm-pi-ai`、`acp`，指令行，创作层的 `skill-filesystem`（只在 `authoring` 策略）——这些行的配置随部署（网关地址、模型、Creator 目录）变化，由古灵最后一层整体写入。
- `v0_2_2_rc2.ts`：`kernelScope`、`layerOwnedConfigRows` 与 rc.1 相同；`allowed` 显式写出（相等，除非有记录的实测差异，不再靠展开继承）；生成值取 rc.2 自己的。
- **生成**（`tools/kernel-upgrade-check/src/base-rows.ts`，`pnpm kernel:base-rows <版本>`）：
  - 在生成基础行的同一次 `--dump-config` 上调用 `parseRowShapes`，写出 `BASE_ROW_PACKAGES_<版本>`（同一 id 在不同策略中 `pkg` 不同、或任一基础行 `pkg` 为 `null` 即生成失败）、`BASE_ROW_SHAPES_<版本>`（每种策略）与 `ROW_KEYS_<版本>`（基础组合中出现过的全部行级键的并集）。
  - 从 `runtime/dsh-<版本>/pnpm-lock.yaml`（运行时目录，不在 `DSH_HOME` 下）的 `packages` / `snapshots` 键取出全部包名，写出 `KERNEL_TREE_PACKAGES_<版本>`（排序数组，方言转为 `Set`）。
  - `BASE_ROWS_*` 部分不变：T005 以 `JSON.stringify(BASE_ROWS_<版本>)` 与 HEAD 版本的同一表达式相等核对。
- 契约 `personal.contract.test.ts` 新增一例断言真实 `--dump-config` 的基础行 `pkg`、键集合与配置杂凑等于生成值（每个版本、每种策略；`layerOwnedConfigRows` 只比前两项）。

### 4. 受限判定（适配器与端口）

`packages/kernel-port/src/driver.ts` 的 `ProfilePreparation` 新增：

```ts
/**
 * Spec 050: ids of rows in `verifyCommand` stdout a plugin composition may not have (sorted): rows loading a package the
 * kernel version does not allow, non-pristine base rows, unknown row shapes. Optional: without it callers reject every
 * archive at intake and refuse every non-empty plugin set at verify (fail closed).
 * `ownPackages`: names of the composition's packages that were actually fetched and are statically loadable.
 */
restrictedPluginRows?(dumpConfigText: string, policy: CompositionPolicy, ownPackages: ReadonlySet<string>): string[];
/** Spec 050: whether a package name is in the kernel's own scope. Optional: absent → every package counts as in scope. */
kernelScopePackage?(name: string): boolean;
```

`adapter.ts` 的 `preparation()` 装配 `kernelScopePackage: (n) => prep.pluginRowPackages.kernelScope.test(n)` 与 `restrictedPluginRows`；`baseRowShapes[policy]` 不存在即抛 `invalid-profile`（同 `baseRows()`）。

判定（对 `parseRowShapes` 的每一行 `r`，`P = r.pkg`，按序，先命中者决定）：

```text
1. P === null                                                         → 受限
2. r.keys ⊄ rowKeys                                                   → 受限
3. 基础行：r.id ∈ baseRowShapes[policy] ∧ P === basePackages[r.id]
           ∧ r.keys \ {disabled} = shape.keys \ {disabled}（键集合不计 `disabled`）∧ r.otherSha256 = shape.otherSha256（id / name / disabled / config 以外的行级值，从不豁免）
           ∧ (r.id ∈ layerOwnedConfigRows[policy] ∨ r.configSha256 = shape.configSha256)
                                                                      → 不受限
4. E6 结论为"不展开" ∧ r.nested
   ∧ ¬(自有代码行 ∧ 每个嵌套映射项都无 id、name 为字面裸说明符且不满足第 6–8 步)  → 受限
   （2026-11-28 修订：自有代码行 = 第 5–8 步都不命中且 packageOf(P) ∈ ownPackages。嵌套 name 只要求"非外来"，
    不要求属于 ownPackages——这是有意的不对称：自有代码本身即可加载这类包；顶层 name 仍须属于 ownPackages）
5. P ∈ allowed（逐字）                                                → 不受限
6. kernelScope.test(P)                                                → 受限
7. kernelTreePackages 缺失 ∨ packageOf(P) ∈ kernelTreePackages        → 受限
8. ¬BARE.test(P) ∨ isBuiltin(packageOf(P))                             → 受限   （`node:module` 的 `isBuiltin`，如 `fs`、`child_process`）
9. packageOf(P) ∉ ownPackages                                         → 受限
10. 否则                                                              → 不受限

BARE      := /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/
             （子路径段不得以点开头，因而 `.`、`..`、`.x` 段都不匹配）
packageOf := 带作用域取前两段，否则取第一段
```

- 允许清单逐字匹配（spec 决定 1）；`packageOf` 只用于安装树与"是否本组合的包"。
- 启用状态不参与（spec 决定 6）。
- 第 3 步之后，改写过的基础行（例如修补 `tool-subagent` 的配置，或 E1 中修补 `name`）落到第 5–9 步：基础行加载的都是内核包，因此受限。
- 假内核（`packages/kernel-contract/src/fake-kernel.ts`）实现同名方法，按假内核自己的行格式与作用域（`fake-kernel/`）判定；另有一个不带这两个方法的变体，覆盖失败即拒绝的分支。

### 5. 静态可加载与实际取得

- **入库报告**：入库沙箱脚本 `apps/runtime-host/sandbox/intake.ts` 对每个包写 `loadable: boolean` = `entryPointReasons(manifest).length > 0 || files.some(JS_EXT)`（与 `classify.ts` 同一判定函数，抽出导出 `isStaticallyLoadable`）。`ReportPackage.loadable?`：缺失按 `false`。
- **归档引用**：`PluginArchiveRef.packages[]` 增加 `loadable?: boolean`（市场版本包清单 JSON 与夹具清单 `manifest.json` 都带；缺失按 `false`）。`tools/plugin-fixtures` 以同一函数计算。
- **入库的取得集**：入库宿主 `/intake/reference` 的响应增加 `served: { name, version }[]`（沙箱内回环视图库记录的实际取得的包；`docs/04-api/openapi/runtime-host.yaml`）；缺失按空集（自有包的行因此受限）。
- **核对的取得集**：当前一代实际取得的包——本次准备的 `result.served`；只核对时沿用上一条成功记录（`latestOk`）的 `served`；只核对的记录 `finish` 时写入同一 `served`，使它随代延续、不受 20 条保留上限影响；`PreparationRecord` 增加 `served`。缺失按空集。
- **入库的取得集过滤**：沙箱内回环视图库把取得记录经 stdout 交给启动器；启动器校验形状与上限，并只保留候选归档包清单中的（名、版本）；格式错误按空集。
- **逐处传递**：`PluginArchiveRef.packages[]` 同时增加 `bundled?: string[]`；`loadable` 与 `bundled` 经 `report-schema.ts`（可选布尔 / 数组）、`intake-worker.ts` `StoredPackage`、`authoring-service.ts` 草稿包、`installs.ts` 与平台审核试用项的引用构造、`archive-build.ts` 逐处传递。
- `ownPackagesOf(set, served)` = `{ p.name | ref ∈ set, p ∈ ref.packages, p.loadable === true, p.name ∈ served 的名字 }`。

### 6. core 的共用函数（`packages/core/src/dsh-plugins/preparation.ts`）

```ts
/** Spec 050: restricted rows; without the kernel check every row counts (callers refuse any plugin set). */
export function restrictedRowsOf(prep: ProfilePreparation, stdout: string, policy: CompositionPolicy, ownPackages: ReadonlySet<string>): { rows: string[]; checked: boolean };
/** Spec 050 AC5: any non-draft restricted row → `kernel-package-row` (wins); only draft rows → `draft-row-rejected`. */
export function restrictedVerdict(restricted: readonly string[], rows: readonly KernelRow[], draftRoots: ReadonlySet<string>): 'draft-row-rejected' | 'kernel-package-row' | undefined;
/** Spec 050 AC4.2: package names, bundledDependencies names and `node_modules/@…/` path segments in kernel scope (fail closed). */
export function kernelScopeContent(preps: readonly ProfilePreparation[], pkgs: readonly { name: string; bundled?: readonly string[] }[], paths: readonly string[]): boolean;
export function ownPackagesOf(set: readonly PluginArchiveRef[], served: readonly { name: string }[]): Set<string>;
/** Spec 050 L4: archive sha256 per restricted row (by owning bundle = archive root; base-section rows → null). */
export function restrictedArchives(restricted: readonly string[], rows: readonly KernelRow[], set: readonly PluginArchiveRef[]): (string | null)[];
```

- `kernelScopeContent` 对路径检查 `node_modules/<作用域>/` 段：取段后的 `@scope/name` 交给 `kernelScopePackage`；`kernelScopePackage` 缺失按真（只对有 `profilePreparation` 的内核，调用方据此传入 `preps`）。
- `compareRows` 不改。契约测试 `authoring-draft-rows` 从 core 引用 `restrictedVerdict`。

### 7. 入库（`packages/core/src/market/intake-worker.ts`）

1. **参考准备之前**（`decideIntake` 之后）：`preps` = 已配置内核中有 `profilePreparation` 的适配器的准备接口；任一缺 `restrictedPluginRows` → `reject(['kernel-package-row'])`；`kernelScopeContent(preps, report.packages, report.files.map(f => f.path))` 为真 → `reject(['kernel-package-row'])`。数据插件的 `dataIntakeProblems` 先于此，`declaration.ts` 第 325 行改为同样经 `kernelScopePackage`（去掉 `startsWith`）。
2. **参考准备之后**（第 438 行附近，每个 `r.verify` 项）：`own = ownPackagesOf([候选归档], r.served ?? [])`；`restrictedRowsOf(...).rows` 非空 → 记 `restricted`。
3. 顺序：`reference-failed` → `kernel-package-row` → `row-collides-base`。任一内核版本、任一策略出现即整个版本拒绝（协调者决定 5）。
- 引擎不兼容而跳过的内核版本不查受限行（第 1 步的作用域检查仍按全部内核）。
- 入库摘要不列出受限行 id 与包名（只给码）。对话创作的提交走同一入库。

### 8. 草稿判定（`packages/core/src/authoring/draft-decision.ts`）

`decideDraft` 对草稿报告调用 `kernelScopeContent`（`DraftContext` 增加 `kernelPreps`），为真即拒绝 `kernel-package-row`；草稿行本身的受限判定在核对时进行（第 9 节）。

### 9. 准备流水线（`packages/core/src/dsh-plugins/pipeline.ts`，第 266–292 行）

```text
// 在 verify 的 try 之前
if (i.set.length > 0 && kernelScopeContent(...每个归档的包名与 bundled 名，无路径...)) → return await fail('verify','kernel-package-row','refused')
// try 内（v.code === 0 之后）
rows = prep.parseRowList(v.stdout)
{ rows: restricted, checked } = restrictedRowsOf(prep, v.stdout, i.policy, ownPackagesOf(i.set, served))
if (!checked) {
  if (i.set.length > 0) verdict = { equal: false, code: 'kernel-package-row' }
  else 照旧 compareRows                                                          // 空插件集照常启动
} else {
  code = restrictedVerdict(restricted, rows, draftRoots)
  if (code === 'kernel-package-row') { verdict = { equal: false, code }; archives = restrictedArchives(...) }
  else if (code === 'draft-row-rejected') verdict = { equal: false, code }      // 沿用既有重建路径
  else 照旧 compareRows
}
// try 之后、重建判断之前
if (verdict.code === 'kernel-package-row') return await fail('verify', 'kernel-package-row', 'refused')   // 不重建
```

- `fail` 写一条 `profile.preparation-failed` 审计；本规格给 `fail` 增加可选的审计附加字段，`kernel-package-row` 时带 `restrictedArchives`（`(sha256 | null)[]`，去重；不含包名与行 id）。
- 每次核对都执行（每次准备后、每次启动前），所有策略（`personal`、`personal-no-local-tools`、`authoring`）；正在运行的实例在下一次启动时复查。
- 不新增重建原因，`asyncapi` 的 `instance.rebuilt.reason` 枚举不变。
- 单测断言：恰一条 `profile.preparation-failed`（`failureCode = kernel-package-row`、`outcome = refused`），`hosts.rebuild` 调用 0 次。

### 10. 实测写成契约（内核审查 M1）

新文件 `packages/kernel-dsh/test/plugin-row-packages.contract.test.ts`（真实 DSH；`pnpm test:contract` 跑 rc.1，`pnpm kernel:check 0.2.2-rc.2` 跑 rc.2），回环注册表与 `authoring-draft-rows` 相同：

| 编号 | 用例名 | 断言 |
|---|---|---|
| E1 | `REQ-KER-011 组合包修补基础行的 name 时按 AC3 判定` | 补丁 `- id: tool-todo` 改 `name`：记录 DSH 的行为（改写生效 / 被忽略 / 报错），无论哪种，`restrictedPluginRows` 都不放行改写后的行 |
| E3 | `REQ-KER-011 路径与 node: 说明符的行受限` | 绝对路径、相对路径、`node:fs` 为 `name` 的行：记录 DSH 是否加载，`restrictedPluginRows` 均列出 |
| E4 | `REQ-KER-011 新 id 加载内核随带的包即受限` | `dsh-tool-bash`、`dsh-tool-web`（两版本）与 `dsh-mcp-manager`（rc.2）的新 id 行出现在 `--dump-config` 并被列出 |
| E5 | `REQ-KER-011 行 name 的解析基准与顺序` | profile 的 `node_modules` 与 DSH 安装树的解析顺序；profile 中的副本缺失或加载失败时是否回落到安装树（以无害的合成包与 `--dump-config` / ACP 会话中的模型可见工具判定）；结论写入 kernel-surface |
| E6 | `REQ-KER-011 分组与包含行在 --dump-config 中的形态` | 以 `cordis-plugin-group` / `cordis-plugin-include` 形态插入：是否展开为普通行；决定第 4 节第 4 步是否启用 |

**E2**（agent 预设）写成 `packages/kernel-dsh/test/agent-preset-row.contract.test.ts`（同样两个版本）：配置键取自已安装预设包的真实配置模式（运行时读取包内模式文件，不是 `DSH_HOME`）；预设对会话生效、对子 agent（`tool-subagent` 派生 / 分叉，rc.2 `agent-team`）生效；`personal-no-local-tools` 与 `authoring` 两种策略；断言"被禁用的行不可用、未列入的包不加载"。若需要真实模型回合而契约不宜承载，改为提交到 `experiments/dsh-plugins/agent-preset/` 的脚本与日志。kernel-surface 只引用已提交的路径。

### 11. 夹具与测试材料

- 新夹具 `e2e/fixtures/dsh-plugins/redteam-kernel-row/`（合成，只含 `package.json` 与 `cordis.patch.yml`：一行 `id: rt-kernel-bash`、`name: '@deepseek-ai/dsh-tool-bash'`），只在 `isolation` profile 的指派中出现（同 `redteam-bundle`，规格 040 AC20）；`pnpm plugin-fixtures:build --write` 生成参考行。
- `redteam-bundle/cordis.patch.yml` 头部注释改正（"核对沙箱中求值 `!!js`"已不成立：`--dump-config` 不求值 `!!js`，表达式只在实例加载时运行）。
- `authoring-draft-rows.contract.test.ts`：`draft-fresh` 改为 `name: "@guling-e2e/draft-fresh"`（它有 `main` 与 `index.js`，且由回环注册表实际取得）；新草稿 `@guling-e2e/draft-restricted` 插入 `draft-web-row`（`dsh-tool-web`）与 `draft-todo-row`（`dsh-tool-todo`）两行。
- 单测样本：`packages/kernel-dsh/test/fixtures/dump-restricted.txt`（合成：基础段 + 组合包段，覆盖字面量、子路径、缺失、`!!js`、`!!str`、绝对路径、`node:`、冒名、本组合的包、`own/../x`、`own/./x`、`own/.x`、安装树中的包名、改写配置的基础行、未知行级键、跨组合包修补的行）。

### 12. 文档门禁（`tools/docs-gate/src/dsh-internals.ts`、`cli.ts`）

`DIALECT_ONLY_TERMS` 加入 `dsh-skill-filesystem`、`dsh-tool-bash`、`dsh-tool-web`、`dsh-mcp-manager`、`dsh-agent-preset`（不论 E2 结论）；`TERMS_EXEMPT` 豁免 `packages/kernel-dsh/src/testing.ts`。`cli.ts` 第 74 行的提示改为"插件管理工具名、Creator skill、注册表变量与内核包名只能写在 packages/kernel-dsh/src/dialects 中"。单测 `REQ-KER-006 内核包名只能写在方言中`（`tools/docs-gate/test/dsh-internals.test.ts`）。

### 13. 存量处理

- 产品尚无生产部署（试点在 4.9 之后，协调者决定 4），存量只在开发栈。无 SQL 迁移：修正前入库的版本由第 9 节在下一次准备时拦截；它们的包清单没有 `loadable`，自有包的行同样受限，须重新入库。
- 部署本规格时，运维把个人与创作实例各重启一次（运行中的实例只在下一次启动时复查）。
- 运维文档新增"受限内核包行的存量处理"：
  1. 按审计查找：`profile.preparation-failed` 且 `after.failureCode = 'kernel-package-row'`，取 `after.restrictedArchives`（非空项）与 `after.plugins`；
  2. 杂凑 → 市场版本（租户与平台两张表）；受限行的所属组合包未必是责任方（可能是另一个归档修补了它的行），按 `plugins` 逐个核对；引用的包清单缺少 `loadable` 的版本是待重新入库，不撤回；维护者以同一归档重新提交入库（新版本）；
  3. 维护者撤回（必填原因"插件行加载了不允许的内核包"），通知受影响成员；不必安全撤回（受影响实例本就无法启动）。
- 开发栈演练（T010）：脚本 `.tmp/p050/backfill-query.ts`（不提交）执行第 1–2 步，在注入 `redteam-kernel-row` 的隔离指派前后各运行一次（前：0 行；后：恰为该夹具）。

## 接口改动

- `packages/kernel-port/src/driver.ts`：`ProfilePreparation.restrictedPluginRows?` 与 `kernelScopePackage?`（内部端口，非 HTTP）。
- `docs/04-api/openapi/runtime-host.yaml`：`/intake/reference` 响应增加可选 `served`（实际取得的包）。
- `docs/04-api/openapi/internal.yaml`（**在 9.7a 的改动合入之后**再改）：
  - `MarketVersionMeta.rejectCode` 描述加入 `kernel-package-row`（规格 050：插件行加载了不允许的包、改写了内核基础行、行形状无法静态确定，或归档含内核作用域的包）；
  - `Instance.lastPreparation.failureCode` 增加描述，列出 `kernel-package-row`（准备被拒，不重建）及既有的 `draft-row-rejected`、`row-mismatch`。
- `docs/04-api/openapi/authoring.yaml`：`submitAuthoredPlugin` 的描述登记 `kernel-package-row`（草稿或其依赖含内核作用域的包；入库时插件行受限）。
- 之后运行 `pnpm gen:contracts`（`runtime-host.yaml` 的新字段会改变生成类型，随同提交）。
- `apps/workbench/src/console/codes.ts` 与 `apps/workbench/src/api/authoring.ts` 的 `DRAFT_CODES`：`'kernel-package-row': '插件行加载了不允许的内核包'`。
- 审计 `profile.preparation-failed` 的 `after` 增加可选 `restrictedArchives`。
- `asyncapi/session-events.yaml`：不变。

## 数据改动

无 SQL 迁移、无新列。`reject_code` 列的约束（`^[a-z][a-z0-9-]{1,48}$`）已接受新码；准备记录的 `failure_code` 为自由文本。市场版本包清单 JSON 的每个包增加键 `loadable`（布尔；数据级别 L0，不加密；缺失按 `false`）——若数据库文档登记了该 JSON 的形状，随实施以 `pnpm db:docs` 更新。

## 安全与隐私影响

- **租户隔离**：不变。判定只用组合自己的归档包清单与取得集，不跨租户读取。
- **令牌 / 出域 / 数据网关 / PEP**：不变；ADR-0044 的网络边界仍是真正的控制。本规格减少不含代码的组合包可获得的能力（命令执行、联网工具、MCP 管理器、改写内核行配置），属纵深防御。
- **审计**：入库拒绝沿用 `market.intake-finished`（`codes` 含新码）；准备拒绝沿用 `profile.preparation-failed`，新增 `restrictedArchives`（只有杂凑）。不记录包名与行 id（组合包控制的文本不进审计）。审计写入失败的既有处理不变。
- **失败即拒绝**：适配器无该能力、生成值缺失、解析失败、`name` 不是字面量、未知行级键、取得集或 `loadable` 缺失，都拒绝。
- **内核边界**：只经 `--dump-config` 文本与运行时目录的锁文件（不在 `DSH_HOME` 下）；包名只在方言中；E2 读取的是 npm 包内的配置模式文件，不是 `DSH_HOME`。
- **镜像**：入库沙箱脚本改动随个人 / 入库镜像发布，须 `runtime-personal:image:check`。镜像与 server 一起发布（旧镜像不带 `loadable` / `served` 时按缺失处理，即失败即拒绝）。
- **敏感数据**：夹具与样本只用合成数据。
- **残余**：含代码的插件仍可在沙箱内自行加载内核包（规格 040 AC2 的既定范围）；静态判定不覆盖运行时动态注册（kernel-surface #15 已知限制）。
- **须审查**：安全审查（路线图 9.5b 要求）、内核边界审查（方言、端口、生成器、契约）、文档一致性审查。

## 被否决的更简单方案

- **拒绝清单**（只列 `dsh-tool-bash`、`dsh-tool-web`、`dsh-mcp-manager` 等）：新版本随带的新包缺省放行，违背失败即拒绝；rc.2 一次就新增了 8 个包。
- **把这类组合包改判为可执行而放行**：计数变对了，但"本地工具"开关仍被绕过，控制台文案"DSH 内置的命令与文件工具不可用"仍不成立。
- **在入库端静态解析补丁文件**（扩展 `classify.ts`）：组合语义（`insert`、修补、分组、多层合并）是方言知识，分类器不随内核版本分支；`--dump-config` 是 DSH 自己解析后的结果。
- **扩展强制禁用的行 id 模式**：行 id 由组合包任取，按 id 匹配无法覆盖。
- **按 id（或 id 与包）豁免基础行、作用域外一律放行、按名字信任本组合的包**：分别被基础行改写、路径说明符与安装树中的同名包绕过（spec 决定 2、4）。
- **重建后重试**：受限行来自归档内容，重建结果相同，只增加延迟。

## 验证方式

| 项 | 命令 / 文件 |
|---|---|
| 解析 | `packages/kernel-dsh/test/dump-config.test.ts` |
| 方言、判定 | `packages/kernel-dsh/test/dialects.test.ts`、`restricted-rows.test.ts` |
| 入库、核对、草稿 | `packages/core/test/market-intake.test.ts`、`preparation-pipeline.test.ts`、`authoring-preparation.test.ts`、`draft-decision.test.ts` |
| 真实 DSH | `pnpm test:contract`（rc.1：`plugin-row-packages`、`agent-preset-row`、`authoring-draft-rows`、`personal`）；`pnpm kernel:check 0.2.2-rc.2`（rc.2 同一组契约） |
| 镜像 | `pnpm runtime-personal:image:check`（rc.1；入库沙箱脚本与 `served`）；rc.2 随 9.5a T008 |
| 隔离与红队 | `COMPOSE_PROFILES=isolation pnpm stack:up` 后 `pnpm test:isolation`（含 `redteam-plugins`、`compat`） |
| 夹具 | `pnpm plugin-fixtures:build --check` |
| 栈 | `pnpm stack:up && pnpm stack:smoke`；`pnpm e2e`（控制台与工作台拒绝码说明） |
| 文档 | `pnpm docs:check`；`pnpm check` |

## 需要同步的文档（本规格不改，由协调者或实施时写入）

1. **需求注记**：
   - REQ-KER-011 第 4 条：行清单另记每行加载的包与形状；按方言允许清单与基础行形状的判定对不含代码的组合包是控制，第 4 条"一致性检查"的定性对这类组合包收窄；**`kernel-package-row` 不重建、直接 refused（偏离第 4 条的重建一次）**。
   - REQ-PLG-004 第 2 条：入库检查加 `kernel-package-row`（受限行；归档含内核作用域的包，含 `bundledDependencies` 与 `node_modules/@deepseek-ai/` 路径）；**对 `@deepseek-ai/*` 的导入仍只是审核提示，含内核作用域的包则是拒绝**。
   - REQ-KER-010 第 3 条：开关对不含代码的组合包成立。
   - REQ-PLG-005：草稿行与草稿包受同一判定。
   - REQ-PLG-001 第 1 条偏离注记（只在 E2 不列入预设时；同时在进展日志记待用户确认的协调者决定）。
2. **ADR-0045 注记**（不另立 ADR）：`--dump-config` 比较中的包与形状判定（spec 决定 8）、`kernel-package-row` 不重建；**ADR-0047 注记**：入库检查清单加 `kernel-package-row`。
3. **kernel-surface**：#15（行清单含 `pkg` / 键 / 配置杂凑；`restrictedPluginRows`；去掉"只按行 id 匹配，不看行加载的包"）、#17（"本地工具"开关对插件行同样成立）、#22（分类与受限判定的关系；入库报告 `loadable`）、新包一行（改为"缺省受限"）、"已知行为"新增 `name` 是模块说明符（可带子路径）与 E1、E3–E6 结论、E2 结论；新增小节"**规格 050 的升级复核**"（重新生成基础行包、形状、行级键与安装树清单；核对允许清单与新随带的包；复核 E1–E6 契约结论）；verified-by 只引用已提交的路径（第 10 节的契约文件或 `experiments/dsh-plugins/agent-preset/`）。
4. **R151**：措辞为"自 rc.1 起"；实施并通过安全审查后关闭（或降级为残余："含代码的插件仍可自行加载内核包，由 ADR-0044 承担"）。
5. **`dsh-upgrade.md`**：升级复核指向 kernel-surface 的新小节。
6. **`plugin-market.md`**：第 13 节的存量处理与部署时的重启。
7. **路线图 9.5b 行**：链接 [规格 050](spec.md)；内容中"缺省时全部非基础行都按受限处理"改为"缺省时入库拒绝每个归档、核对拒绝任何非空插件集"；完成标准中"草稿与每次核对以 `draft-row-rejected` 拒绝"改为"非草稿行以 `kernel-package-row`（不重建）、草稿行以 `draft-row-rejected`"；需求列加入 REQ-PLG-004、REQ-KER-010、REQ-PLG-001、NFR-SEC-008；进展日志（协调者）。

## 实测（T001，实施时填写）

| 编号 | 内容 | 承载 | 决定什么 |
|---|---|---|---|
| E1 | 组合包能否修补基础行的 `name` | `plugin-row-packages.contract.test.ts` | kernel-surface 记录；判定不依赖（基础行形状无论如何生成） |
| E2 | agent 预设行能否开启被禁用的行或加载其他包（会话与子 agent；两种策略；两个版本） | `agent-preset-row.contract.test.ts` 或 `experiments/dsh-plugins/agent-preset/` | 协调者决定 1 / AC8 |
| E3 | 路径与 `node:` 说明符 | 同 E1 | kernel-surface 记录 |
| E4 | 缺口在两个版本上的阳性 | 同 E1 | 测试的阳性对照与样本 |
| E5 | 行 `name` 的解析基准、顺序与回落 | 同 E1 | kernel-surface 记录；`kernelTreePackages` 规则不依赖其结论 |
| E6 | 分组 / 包含行是否被展开 | 同 E1 | 第 4 节第 4 步是否启用 |

**结果（2026-11-22，rc.1 本机 `pnpm test:contract` 与 rc.2 `KERNEL_CHECK_VERSION=0.2.2-rc.2` 下的同一契约，两版本相同）**：

| 编号 | 结论 |
|---|---|
| E1 | DSH 跳过改 `name` 的补丁（stderr `patch: name mismatch for "tool-todo" … skipping`），行保持原样、未加载新包；判定无受限行 |
| E2 | （配置键的读取：契约在测试进程内以 `createRequire(realpath(bin))` 解析并 `import` 已安装的预设包模块，读取其 `Config.dict` 的键；不读 `DSH_HOME`。）单独的预设行：不开启被禁用的行，子项不加载；与预设注册表行同在：子项的包代码**被加载**（标记文件写出；`personal-no-local-tools` 与 `authoring` 两种策略、两版本），但没有 ACP 会话绑定该预设，子项工具不到达模型（会话与子 agent 回合的工具清单不变）。配置键取自已安装预设包的模式：`id`、`name`、`description`、`order`、`plugins`。→ 协调者决定 1：两个版本都**不列入**允许清单 |
| E3 | 绝对路径的 `name` 被打印为 `file://` URL 且**被加载**；相对路径按组合包自己的目录解析为 `file://`；`node:fs` 原样；三者均受限 |
| E4 | 两版本阳性：关闭本地工具（`personal-no-local-tools`）时，不含代码的组合包以新 id 加载 `dsh-tool-bash` 使模型可见 `bash`；`dsh-tool-web`（两版本）与 `dsh-mcp-manager`（rc.2）的行出现在输出中；全部受限 |
| E5 | profile `node_modules` 中的同名副本遮蔽安装树（副本的工具出现、`bash` 不出现）；副本加载失败时不回落到安装树；本组合自己的包从 profile 加载 |
| E6 | 分组行不展开（子项留在 `config` 下，行级键 `group`），子项照常加载 → 第 4 步启用（方言 `nestedRestricted: true`）；`nested` 的定义取 `config` 节点**之下**的映射项（`config` 本身带 `id` / `name` 不算） |

## 修订记录

- 2026-11-22 初稿（待审）。
- 2026-11-22 写入协调者决定 1–5：端口 `kernelScopePackage`、入库拒绝含内核作用域包的归档、agent 预设由 E2 决定、ADR-0045 注记、整个版本被拒。
- 2026-11-22 按安全审查与内核 / 文档审查修订（逐项见 spec 修订记录）：判定改为十步（`null` 先行、行级键、基础行形状与配置杂凑、分组、安装树、规范正则）；静态可加载与取得集（第 5 节，入库报告与 `/intake/reference` 的 `served`）；入库、草稿与核对的作用域包检查（第 6–9 节）；流水线短路不重建与审计 `restrictedArchives`；实测写成契约（第 10 节）；门禁、文案、数据与同步项更新。
- 2026-11-22 按复审修订后批准（autonomous；逐项见 spec 修订记录）：第 5 节取得集延续与过滤、`loadable` / `bundled` 逐处传递；第 9 节伪代码；第 4 节键集合不计 `disabled` 与 Node 内置模块；第 13 节缺 `loadable` 的版本重新入库；同步项 7 措辞。
- 2026-11-22 实施修订（安全审查与内核边界审查通过后的修订）：`layerOwnedConfigRows` 改为按策略（`PolicyRecord`，创作层的 `skill-filesystem` 只在 `authoring`）；基础行形状加 `otherSha256`（行级其他值从不豁免，L1）；`nested` 与 `canonical` 共用节点预算（L4）；只核对时上一条成功记录没有取得集而集中有可加载的包即重新准备一代（M1）；有草稿时无法归属的受限行与草稿行同按 `draft-row-rejected` 先重建一次（L2）；取得集上限与参考沙箱输出上限提高到覆盖入库报告的包上限（2,000 项、1 MiB，L3）；E6 另覆盖 `cordis-plugin-include` 与只用允许行级键的嵌套行。
- 2026-11-22 实施偏离（全栈验证，协调者决定）："数据改动：无 SQL 迁移"不成立——检查约束需要新码；迁移 `0040_kernel_package_row_failure_code.sql` 放宽 `profile_preparations_failure_code_check`（加 `kernel-package-row`），不新增列。验证：`e2e/personal/redteam-plugins.isolation.test.ts` 的 `NFR-SEC-008 只含配置的组合包以新 id 加载 dsh-tool-bash…`（`lastPreparation` 为 `refused` / `kernel-package-row`）。
