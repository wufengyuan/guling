---
status: approved (autonomous, 2026-11-21)
spec: 047-rc2-parity
adrs: [ADR-0002, ADR-0004, ADR-0045, ADR-0046, ADR-0047]
---

# rc.2 内核对齐 设计

## 方案

### 1. 原则

- **版本差异只写在两处**：`packages/kernel-dsh/src/dialects/`（`v0_2_2_rc2.ts` 与生成的 `base-rows-v0_2_2_rc2.ts`）和 `runtime/dsh-0.2.2-rc.2/`。`packages/core`、`apps/*` 的运行路径代码零改动（NFR-UPG-001）；它们只经 `KernelCapabilities` 与方言字段（`authoring`、`profilePreparation.mcpRows`、`tools.builtinNames`）间接得到 rc.2 的能力。
- **能力只在实测通过后打开**：每项能力（创作、MCP 定义、工具名）都先在 rc.2 的真实安装上实测（T002），再改方言并以 `kernel:check 0.2.2-rc.2` 的契约用例确认；不过即保持关闭并记录原因（失败即拒绝）。三项相互独立：创作不过不阻止 `mcpRows` 与工具名对齐。
- **不碰 DSH 内部**：实测只经 DSH 文档化的命令（`dsh --version`、`dsh --dump-config`、`dsh plugin --profile acp add`）与 ACP；Creator skill 目录是 DSH npm 包随附的文件，按 rc.1 的同一做法在**镜像构建时**复制到 `/opt/dsh/creator-skills`（不是 `DSH_HOME`）。
- **提交顺序**：T003（只含工具、无版本内容）→ T005–T009（升级提交，`packages/core` 与 `apps/*` 零改动）。之后对 `check.ts` 的任何修正都另起只含工具的提交，从不混入升级提交（内核审查 M2）。

### 2. 获取 rc.2（T001）

- **不下载即可得到的**：`.data/kernel-check/0.2.2-rc.2/` 的完整安装（锁文件与 `runtime/dsh-0.2.2-rc.2/pnpm-lock.yaml` 相同）。T002 的实测、基础行生成、契约套件都用它的 `node_modules/@deepseek-ai/dsh/lib/bin.js`（`KERNEL_CHECK_BIN`）。
- **需要下载的**：
  1. `kernel:check` 内部的 `pnpm install`（已有锁文件与 `node_modules`）：只取元数据，预计 < 10 MB。
  2. rc.2 镜像构建（`dsh` 阶段的 `pnpm install --frozen-lockfile --prod`，Linux 平台包）：预计 0.2–0.4 GB；与版本无关的阶段复用 rc.1 构建缓存。
- **量级核对**（AC1）：构建前执行只读检查并记入"实测"——`df -h`（余量 ≥ 10 GiB）、`docker system df`（只看不清理）、`du -sk .data/kernel-check/0.2.2-rc.2/node_modules/.pnpm` 与依赖树压缩量估计；构建时以 `docker build --progress=plain` 的日志核对实际下载量，**超过 1 GB 即中止并询问用户**；预计网络下载 > 5 GB 即先询问。磁盘估计 4–6 GB，含 rc.2 两个镜像、构建缓存与 rc.1 `-check` / `-dev` 镜像的重建（T003、T011）；T008 之后与 T011 之前各复核一次余量。
- 若本地安装缺失或损坏，`kernel:check` 会重新安装：下载约 0.2–0.3 GB 压缩包，仍在阈值内，T001 照样先估计再执行。

### 3. 实测（T002，宿主上、无 gVisor，脚本放 `.tmp/p047/`）

E2–E4 的注册表变量一律指向回环上的桩服务器（`127.0.0.1` 随机端口，只记录请求、不转发），并记录**域外请求数为 0**（内核审查 L4）。

| 编号 | 内容 | 方法 | 决定什么 |
|---|---|---|---|
| E1 | Creator skill 与功能结论 | 列出 rc.2 `dsh-agent-preset` 包的 `skills/*/SKILL.md`（包文件，不是 `DSH_HOME`）；以 `authoring` 层（`customSkillDirs` 指向该目录）启动 ACP 会话，断言 `<available_skills>` 含这些 skill（沿用 `authoring-composition.contract.test.ts` 的方法）；**功能结论**：`dsh-doc` 引用的 `references/` 与模板是否都在 skill 目录内，以假模型按 skill 的流程走一遍"创建插件目录 → 经 `plugin_manager` 安装"，确认不需要网络、不需要任何在创作组合中停用的行 | `authoring.creatorSkills`（`['dsh-doc']`）；决定 2 的条件 (b) |
| E2 | `plugin_manager` | 在 `authoring` 策略下以假模型触发工具调用，记录动作枚举与输入形状（同规格 043 T001 E1） | `pluginManagerActions`、`parseInstallTarget` |
| E3 | 注册表变量 | 草稿安装时包管理器读取的注册表环境变量（同规格 043 T001 E2） | `registryEnv`、`registryEnvNames`、`AUTHORING_ENV` |
| E4 | 草稿行归属与创作策略差异清单 | 本地草稿安装后 `--dump-config` 的行归属；`authoring` 策略下 rc.1 与 rc.2 的**全部启用行差异**逐项列出并判定（允许 / 强制停用 / 不支持），清单随提交写入"实测"（rc.2 新包 `dsh-mcp-manager`、`dsh-computer-use`、`dsh-cua*`、`dsh-terminal-panel`、`dsh-tool-office` 必须各有一条判定） | `mandatoryDisabledRowPatterns`；是否支持 |
| E5 | 内置工具名 | 每种策略（baseline、personal、personal-no-local-tools，及 AC2 成立时的 authoring）无插件启动，读取模型可见工具清单；另以根会话开启 Team 模式取得 `tool-agent-team` 的任务板工具名（同规格 042 T001 E4）。**失败分支**：Team 模式不能经 ACP 开启时，这四个名字不进 `builtinNames`，kernel-surface #24 注记保留并写明原因 | `tools.builtinNames`（rc.2 自己的常量） |
| E6 | MCP 行 | `synth-data` 与 `dup-mcp-name` 夹具，加一个 `streamable-http` 传输的行（9.6a 的 `synth-data-http` 已合入时用它，否则在 `.tmp/p047/` 建最小夹具），经 `dsh plugin add` 后 `--dump-config` 的 MCP 行形状（包名、服务器名键、传输键与拼写）；测试 rc.2 是否接受裸 `http`；按行停用经最后一层 patch 生效、同名会话挂载（同规格 044 T001 E1、E2） | `profilePreparation.mcpRows` |
| E7 | 启动读取与 profile 布局 | (1) 在 rc.2 上重跑 PX-E12 的启动读取清单（DSH 启动时读取的文件与目录），覆盖新包 `dsh-mcp-manager`、`dsh-terminal-panel`、`dsh-computer-use` / `dsh-cua*`、`dsh-tool-office`；(2) profile 布局核对（`profileDir`、只读条目与 `PREP_SHAPE` 一致）；(3) 实测 rc.2 的 `--dump-config` 不求值 `!!js`（或引用入库金丝雀在 rc.2 镜像上的结果）；(4) `PACK_SHAPE` 与组合包标记键（`dsh.bundle`）相同（规格 043 复核项 7）；(5) MCP 客户端 `server/discover` → `initialize` 的回退与恢复时的挂载集合（规格 044 复核项 3） | 方言 `layout` / `packShape` 是否沿用 rc.1；kernel-surface 相应条目 |

### 4. 方言改动（T004、T005）

`v0_2_2_rc2.ts` 仍以 `...v0_2_2` 为基础，只覆盖实测得到的字段：

```text
capabilities.authoringComposition   决定 2 的 (a)(b) 同时成立 → true；否则 false
authoring                           成立 → { creatorSkills: ['dsh-doc'], creatorSkillsDir: '/opt/dsh/creator-skills',
                                              layer: authoringLayerFor(PERSONAL_ROWS, …, BASE_ROWS_V0_2_2_RC2),
                                              mandatoryDisabledRowPatterns: rc.1 的模式 ∪ E4 新增,
                                              parseInstallTarget / pluginManagerActions: E2（相同则复用 rc.1 实现）,
                                              registryEnv / registryEnvNames: E3, packShape: E7(4) }
                                    不成立 → undefined
profilePreparation.mcpRows          E6 通过 → 实测形状（与 rc.1 相同，除非实测并写明差异）；否则 undefined
profilePreparation.baseRows         `pnpm kernel:base-rows 0.2.2-rc.2 --bin <rc.2 bin>` 重新生成（有 authoring 段时多一种策略）
tools.builtinNames                  E5 的常量（每种策略；authoring 只在有 authoring 段时；Team 工具按 E5 分支）
```

- `mcpRows.transports` 采用规格 046（9.6a）T001 E1 确定的传输拼写；两步谁先合入，后合入的一方负责使 rc.1 / rc.2 一致。`data-rows.test.ts` 新增 rc.1 与 rc.2 `mcpRows` 相等的单测（有实测差异时以注释引用"实测"并改为断言该差异）。
- `authoringLayerFor`、`personalLayerFor` 等通用构造函数已在 `v0_2_2.ts` 导出；若 rc.2 需要 rc.1 没有的强制停用模式，只在 rc.2 方言追加，不改 rc.1。
- 方言注释中"rc.2 未实测"的说明随结论改写；结论为"仍为假"时注释写明原因与升级报告链接。

### 5. 运行时镜像（T006）

`runtime/dsh-0.2.2-rc.2/Dockerfile` 在 AC2 成立时与 rc.1 对齐：

- `dsh` 阶段：从 `@deepseek-ai+dsh-agent-preset@0.2.2-rc.2_*` 复制 `skills` 到 `/opt/dsh/creator-skills`，检查 `dsh-doc/SKILL.md` 存在，权限 `a+rX,go-w`；
- `sbxroot` 阶段：复制 `apps/runtime-host/sandbox/pack-draft.ts` 与 `packages/core/src/dsh-plugins/archive-build.ts`（与 rc.1 相同的源文件，不是版本差异）；
- `personal` 阶段最后的 `ENV`：`PACK_SHAPE`、`AUTHORING_ENV`（E3）、`CREATOR_SKILLS_DIR=/opt/dsh/creator-skills`、`CREATOR_SKILLS=dsh-doc`。

AC2 不成立时 rc.2 Dockerfile 不加以上内容（现状）：`runtime-images.test.ts` 断言无 `PACK_SHAPE`、`AUTHORING_ENV` 为空、不声明 `CREATOR_SKILLS` / `CREATOR_SKILLS_DIR`。

### 6. 验证工具通用化（T003，独立的只含工具的提交，无版本相关内容，先于升级合入）

| 文件 | 改动 | 理由 |
|---|---|---|
| `runtime/dsh-0.2.2-rc.1/Dockerfile` | 只在最后的 `personal` 阶段 `ENV` 中声明 `CREATOR_SKILLS_DIR=/opt/dsh/creator-skills` 与 `CREATOR_SKILLS=agent-experience,cordis-composition-reference,cordis-plugin-development,editing-cordis-compositions`（运行时目录本就是版本相关位置） | 让镜像自己声明 Creator skill，检查脚本无需知道 |
| `packages/kernel-dsh/test/runtime-images.test.ts` | 有创作段的版本：两项 `ENV` 存在且分别等于方言 `authoring.creatorSkillsDir` / `creatorSkills`；无创作段：两项都不存在 | 钉住镜像声明与方言一致 |
| `apps/runtime-host/image/check.ts` | (1) `--version <v>`（缺省为支持矩阵生产版本，只接受支持矩阵中的版本），镜像名与 Dockerfile 路径随之；(2) Creator skill 一项改为"目录清单等于镜像 `CREATOR_SKILLS`"，**缺少 `CREATOR_SKILLS_DIR` 或 `CREATOR_SKILLS` 即失败**（去掉回退到 `/opt/dsh/creator-skills` 的写法，替代 `>= 4`）；(3) 镜像没有 `PACK_SHAPE` 时，非生产宿主一节只断言启动器的实际行为：`authoring-pack` 返回 `sandbox-unavailable`、`AUTHORING_ENV` 为空（执行环境带注册表变量即被拒绝）、镜像不声明 `CREATOR_SKILLS`（M1；启动器不改）；(4) 可选（L6）：第 182 行附近的内核入口改为从镜像 `ALLOWED_ENTRIES` 取得（现已如此取 `DSH`，核对其余用到入口的位置） | 现脚本只能检查生产版本，且写死 rc.1 的 skill 个数 |
| `tools/kernel-upgrade-check/src/cli.ts` | 第 28 行：候选目录的 `pnpm-workspace.yaml` 取 `runtime/dsh-<候选版本>/`（存在时），否则回退到生产版本的运行时目录（L6） | 现固定读 rc.1 目录 |
| `tools/docs-gate/src/dsh-internals.ts` | `DIALECT_ONLY_TERMS` 加入 `dsh-doc`（L1） | Creator skill 名只能出现在方言中（AC10） |

T003 提交中 `check.ts` 不含 `0.2.2` 字面量与任何 skill 名（AC8 的 `grep`）。T003 合入前以**当前**的 rc.2 Dockerfile（无创作内容）运行一次 `pnpm runtime-personal:image:check --version 0.2.2-rc.2`，证明工具在"无创作"分支上可用（M2）；rc.1 照常 42/42。提交说明写明：与 DSH 版本无关，不改运行路径，不计入 NFR-UPG-001 的测量。

### 7. 夹具参考行（T009）

`plugin-fixtures:build --write` 为支持矩阵的每个版本找 `guling-dsh-runtime-personal:<版本>-dev`，以 `PLUGIN_FIXTURES_IMAGE_0_2_2_rc_2` 覆盖为 T008 构建的 `guling-dsh-runtime-personal:0.2.2-rc.2-check`（不新增 `-dev` 标签）。9.6a 的 `synth-data-http` 已合入时，它的 rc.2 参考行同样经此生成。写入后核对：rc.1 行逐字节不变；rc.2 的 `prepareFails` 只允许出现在 rc.1 同样 `prepareFails` 的夹具上（`engines-mismatch`）。`manifest.json` 不在 `dsh-upgrade.md` 第 8 行的允许改动清单中：要么协调者把它（及 `packages/kernel-dsh/test/`）加入清单，要么 T009 单独提交（L2；缺省单独提交）。

### 8. 创作参考行回填演练（T010）

在开发栈（`pnpm stack:up`，生产 rc.1）上，脚本 `.tmp/p047/backfill-rehearsal.ts`（不提交）：

1. 以 e2e 市场夹具建合成版本：租户 `needs-decision`（`console-build`，有构建请求）、`pending-review`、`published` 各一，平台 `published` 一个。
2. **构造修正前状态**（演练专用）：属主连接 `update market_versions set reference_rows = (select jsonb_object_agg(k, v - 'authoring') from jsonb_each(reference_rows) as e(k, v)) where id = any($1)`（平台表同理，只作用于第 1 步的合成 id）。
3. 运维文档第 1 步查询（租户与平台各一）→ 断言恰为这 4 个版本。
4. 第 2 步：对 `needs-decision` 版本调用重新检查（租户接口），等待入库完成。
5. 第 3 步（决定 3）：`pending-review` 版本由被分配审核人退回（`returned`），以新版本号、同一内容重新提交并发布；`published` 版本以新版本号发布后由维护者撤回旧版本（`withdrawn`）；平台版本以新版本号重新导入、审核后撤回旧版本。
6. 再次查询 → 两张表都为空；新版本都有 `authoring` 参考行。
7. 记录写入"实测"与运维文档（协调者）。

若第 5 步需要一次性命令（例如批量撤回），按路线图 9.5a 文字另行以简化流程交付，不在本规格中实现。

## 接口改动

无。

## 数据改动

无（演练只改开发栈合成数据）。

## 安全与隐私影响

- **租户隔离**：不变；方言与镜像不接触租户数据。回填演练只操作开发栈合成数据，属主连接只在演练脚本中使用。
- **令牌 / PEP / 出域 / 审计**：不变。rc.2 的创作组合沿用规格 043 的强制停用模式（网络、出站、DeepSeek 账户），E4 对创作策略下全部差异行逐项判定；E2–E4 只连回环桩并记录域外请求为 0。
- **内核边界**：只经文档化命令与 ACP 实测；Creator skill 在镜像构建时从 npm 包复制，宿主与古灵脚本不读取 `DSH_HOME`。`dsh-doc` 引导模型读取 `/opt/dsh` 是沙箱内 DSH 自身行为（只读根），不扩大硬规则例外。启动器不改。
- **供应链**：rc.2 依赖树由已提交的锁文件固定；构建沿用 `minimumReleaseAge` 与 `allowBuilds`；不放宽。
- **敏感数据**：只用合成夹具。
- **须审查**：内核边界审查（方言、Dockerfile、镜像检查、基础行）；文档一致性审查；**AC2 结论为真时安全审查为必须**（复核 E1 功能结论与 E4 差异清单的判定）。

## 被否决的更简单方案

- **rc.2 继续沿用 rc.1 的工具名与能力、只补镜像**：工具名与创作能力未实测即打开，违反"拿不准就拒绝"；且 `mcp-servers` 契约在 rc.2 上本就失败。
- **把 rc.1 的四个 Creator skill 拷进 rc.2 镜像**：混用版本的包内容，DSH 原样使用被破坏；skill 内容与 rc.2 的插件管理不一定一致。
- **在 `check.ts` 中按版本写 skill 名或个数**：版本知识泄漏到 `apps/*`（违反 NFR-UPG-001 与内核审查 4）；改为比较镜像自己声明的 `CREATOR_SKILLS`。
- **`check.ts` 改动随升级提交一起合入**：使升级提交改动 `apps/*`，NFR-UPG-001 的测量失真；改为先行的只含工具的提交。
- **把开发栈切到 rc.2 以覆盖入库与创作**：改变生产版本与全部既有测试的基线，范围过大；镜像检查已在真实 runsc 上覆盖个人、入库、构建与非生产宿主。
- **夹具参考行加 `authoring` 策略**：入库已在真实宿主上记录创作参考行；夹具只服务兼容性测试，增加策略会使 rc.1 的清单一并变化。

## 验证方式

| 项 | 命令 / 文件 |
|---|---|
| 方言单测 | `pnpm vitest run --project unit packages/kernel-dsh`（`authoring-capability.test.ts`、`data-rows.test.ts`、`dialects.test.ts`、`runtime-images.test.ts`） |
| rc.2 契约 | `pnpm kernel:check 0.2.2-rc.2`（报告 `docs/07-operations/kernel-check/0.2.2-rc.2.md`：契约全部通过；创作行"方言声明支持；创作契约 N/N 通过"或"未声明"及原因） |
| 生产版本契约 | `pnpm test:contract` |
| 基础行 | `pnpm kernel:base-rows 0.2.2-rc.2 --bin .data/kernel-check/0.2.2-rc.2/node_modules/@deepseek-ai/dsh/lib/bin.js`，契约断言相等 |
| 镜像 | T003：`pnpm runtime-personal:image:check --version 0.2.2-rc.2`（无创作分支）与 rc.1 42/42；T008：`pnpm runtime-personal:image:check --version 0.2.2-rc.2`（最终 Dockerfile） |
| 工具无版本内容 | `grep -nE '0\.2\.2|dsh-doc|agent-experience|cordis-|editing-cordis' apps/runtime-host/image/check.ts` 为空 |
| 夹具 | `PLUGIN_FIXTURES_IMAGE_0_2_2_rc_2=guling-dsh-runtime-personal:0.2.2-rc.2-check pnpm plugin-fixtures:build --write`，随后 `--check` |
| 回填 | `.tmp/p047/backfill-rehearsal.ts` 的输出（查询前 4 行、处理后 0 行） |
| 零改动 | 升级提交（T005–T009）的 `git diff --stat -- packages/core apps` 为空 |
| 全部 | `pnpm check`；`pnpm stack:up && pnpm stack:smoke`（rc.1 镜像因 `CREATOR_SKILLS` 重建）；`pnpm docs:check` |

## 风险

- **R151 rc.2 创作与个人组合的行检查只按行 id**（实测后改写，安全审查 M1；见 arc42 第 11 章 R151）：组合包（草稿或市场归档）可用任意新 id 的行加载 DSH 随带的任何插件包，强制停用模式与"本地工具"开关不能阻止。应对：沙箱无网络、只经中继（真正的控制）；跟踪：路线图 9.5b（插件行可加载的内核包允许清单）。原"rc.2 不能提供创作"的风险未发生（AC2 成立）。
- 实施风险（不进风险登记）：磁盘余量（宿主数据卷约 26 GiB，估计占用 4–6 GB，AC1 门槛与两次复核）；rc.2 真实 DSH 契约在高负载下偶发超时（失败用例单独重跑并在报告中注明）。

## 需要同步的文档（本规格不改，由协调者或实施时写入）

1. **路线图 9.5a 行**：指向规格 047（原文"无新规格"，决定 1）；状态随实施更新。
2. **进展日志**：开始、实测结论、完成三条。
3. **规格 043 修订记录**：指向本规格；rc.2 的 `authoringComposition` 结论（真：引用本规格与升级报告；假：原因）；决定 6 的后续；复核项 2（rc.2 结论）与复核项 7（E7(4) 结果）。
4. **规格 044**：设计第 573 行附近 rc.2 `mcpRows` 的注记（内核审查 L5 的后续）与复核项 3（E7(5) 结果）。
5. **`docs/02-architecture/kernel-surface.md`**：
   - #15（MCP 行形状 / 传输拼写，rc.2 结论）、#17（Creator skill 改为按版本经 `CREATOR_SKILLS` 声明）、#19、#23、#24（Team 工具名按 E5 结论去掉或保留"rc.2 未实测"）；
   - 第 73 行附近（rc.2 新包，附 E4 判定）、第 93 行（`!!js` 不求值，"rc.2 未实测"按 E7(3) 结论改写）、第 120 行附近（复核清单第 7 项与"rc.2 为假"一句按结论改写）；
   - "verified-by"加入 `runtime-personal:image:check --version`；
   - 新增复核项：镜像 `CREATOR_SKILLS` / `CREATOR_SKILLS_DIR` 的声明与方言一致；`dsh-doc` 是否依赖网络或停用行。
6. **`docs/07-operations/dsh-upgrade.md`**：第 8 行允许改动清单加入 `packages/kernel-dsh/test/` 与 `e2e/fixtures/dsh-plugins/manifest.json`（或保持 T009 单独提交，L2）；第 73 行的升级记录表增加本次 rc.2 对齐一行（L1，方言 + 运行时目录 + 先行的工具提交）；步骤中加入 `runtime-personal:image:check --version`。
7. **`docs/07-operations/plugin-market.md` 第 42 行起"创作参考行回填"**：第 42 行"0.2.2-rc.2 没有"按 AC2 结论改写；第 3 步补"退回待审版本 / 发布新版本后撤回旧的已发布版本，使第 1 步查询为空"（决定 3）；写入演练日期与结果；rc.2 宿主部署后同样适用。
8. **arc42 风险登记**：R151。
9. **`docs/07-operations/kernel-check/0.2.2-rc.2.md`** 与 **`packages/kernel-dsh/support-matrix.json`**：由 `kernel:check` 与实施提交更新（不是共享文档，列出备查）。

## 实测

（T001、T002、T003、T008、T010 填写；E4 的差异清单与判定写在这里。）

### T001 获取与量级核对（2026-11-22，只读）

- `df -h .`：数据卷剩余约 **11 GiB**（已用 98%），低于协调者规定的构建前门槛 15 GiB（规格门槛 10 GiB 之上另留余量）——**本次不构建任何镜像**，T008、T009、T011 中依赖新镜像的项待用户清理磁盘后执行（见 tasks"实施状态"）。
- `docker system df`：镜像 386 个 83.55 GB（可回收 76.94 GB，**未做任何清理**）、构建缓存 1.718 GB；`guling-dsh-runtime*` 只有 rc.1 的 `-dev` / `-check`（运行时 741 MB、个人 1.82 GB），没有任何 rc.2 镜像。
- `.data/kernel-check/0.2.2-rc.2/`：`dsh --version` 自报 `0.2.2-rc.2`；`node_modules/.pnpm` 实占 857 064 KiB。
- **与起草时不同**：该目录的 `pnpm-lock.yaml` 与 `runtime/dsh-0.2.2-rc.2/pnpm-lock.yaml` **不再逐字节相同**（SHA-256 `b1b86f21…` 与 `ca121958…`）：差异只在传递依赖（`@aws-sdk/*`、`@smithy/core`、`@earendil-works/pi-ai` 1.5.1 / 1.5.2 等与随之变化的 peer 杂凑）；全部 `@deepseek-ai/*` 包版本相同（只有 peer 杂凑后缀不同）。实测用该安装；之后（内核审查 M2）改为以运行时锁文件 `--frozen-lockfile` 重装并重新运行 `kernel:check`（见 T007），`kernel:check` 自身也改为如此准备候选目录（提交 7317757）。
- 环境：契约测试的临时目录 `$TMPDIR/guling-dsh-*` 有 1192 个（约 15 GB）。本步修正了测试清理（`packages/kernel-dsh/test/temp-root.ts`，每个契约文件 `afterAll(removeTempRoots)`；`kernel-contract` 套件在 `afterAll` 中删除工作区）；修正后整套 rc.2 契约运行前后计数不变（1192 → 1192）。既有目录未删除（在仓库外，交用户处理）。
- 下载：`kernel:check` 的 `pnpm install` 只取元数据；镜像构建未执行，无下载。

### T002 实测 E1–E7（rc.2 本机安装，宿主上、无 gVisor；脚本 `.tmp/p047/`，日志 `.tmp/p047/logs/`）

方法上的偏离：E2–E4 没有单独的桩脚本，而是以 rc.2 方言的**试验性 `authoring` 段**（与 rc.1 相同的动作枚举、解析器、注册表变量、打包形状，`creatorSkills = ['dsh-doc']`）在 rc.2 安装上运行既有创作契约文件（这些文件即规格 043 T001 E1–E4 的固化形式）；E7(1) 用 Node `--import` 钩子记录 fs 调用代替 strace（macOS 宿主、无 rc.2 镜像；rc.1 与 rc.2 用同一方法对照）。

| 编号 | 结论 | 依据 |
|---|---|---|
| E1 Creator skill | rc.2 的 `@deepseek-ai/dsh-agent-preset/skills/` 只有 `dsh-doc`（`SKILL.md`、`references/` 16 个文件、`templates/decoration`、`templates/mcp`），全部在 skill 目录内。创作组合中 `dsh-doc` 出现在 `<available_skills>` 中（`authoring-composition.contract.test.ts` 在 rc.2 上通过）。**功能结论成立**：以假模型按 skill 流程走一遍（`.tmp/p047/e1-flow.ts`）——`skill` 载入并报告基目录；以 `read` 读 `references/mcp-bundle.md` 与 `templates/mcp/package.json`；以 `write` 在工作区写出配置型组合包（`dsh.bundle.patch`）；`plugin_manager install_bundle`（绝对目录）先询问；全程只用创作组合中开启的行（`skill`、`read`、`write`、`plugin_manager`）；注册表变量生效（回环桩收到宿主 pnpm 自身的版本切换请求）。**宿主上只证明注册表变量生效；无出域由 T008 在 runsc（`--network=none`）中证明**（宿主没有网络边界，钩子也看不到全部套接字）。宿主上 `install_bundle` 因本机 pnpm 试图下载 pnpm 12.21.0 而失败，**rc.1 在同一宿主上结果完全相同**（`e1-flow-rc1.json`），与版本无关；产品中草稿经平台试用（准备视图）安装，profile 只读，`install_bundle` 本就失败（NFR-SEC-008 契约）。`dsh-doc` 可选使用的 `cordis_inspect_*` 工具不存在时它自行回退到已安装文档，不依赖任何停用行 | `logs/e1-e4-authoring.log`、`logs/e1-flow*.json` |
| E2 `plugin_manager` | 动作枚举与输入形状与 rc.1 相同（`plugin-manager-input.contract.test.ts` 两项在 rc.2 上通过；`plugin-manager-actions` 每个动作都先询问、拒绝后重启行清单不变） | `logs/e1-e4-authoring.log` |
| E3 注册表变量 | 不随 DSH 版本变化：包管理器是镜像的 pnpm 12.11.2（DSH 不随带 pnpm），读 `pnpm_config_registry`；创作组合中该变量到达实例工具（契约通过） | 同上 |
| E4 草稿行与差异清单 | 草稿行归属、重复 id 拒绝、修补他包行归属不变：三项在 rc.2 上通过（"重复 id"一项在四文件并跑时超时一次，单独重跑通过）。创作策略下 rc.1 / rc.2 全部行的差异见下表 | `logs/e4-authoring-diff.txt` |
| E5 内置工具名 | baseline `todo_write`；personal-no-local-tools 为 `create_goal`、`get_goal`、`list_agents`、`send_message`、`skill`、`subagent`、`subagent_fork`、`todo_write`、`update_goal`、`wait_agent`；personal 再加 13 个本地工具；authoring 再加 `plugin_manager`。相对 rc.1：多 `wait_agent`、少 `interrupt_agent`（rc.2 的 `tool-subagent-control` 缺省不提供）。**Team 模式不能经 ACP 开启**（失败分支）：`session/new` 只有 `model` 配置项、没有 modes、没有命令；只有 Web 界面菜单与行配置 `defaultEnabled` 能开启。实验专用的 `defaultEnabled: true` 补丁下四个任务板工具为 `team_task_create`、`team_task_get`、`team_task_list`、`team_task_update`（产品从不设置）。因此四个名字不进 `builtinNames`，kernel-surface #24 注记保留并写明原因 | `logs/e5-*.json` |
| E6 MCP 行 | 与 rc.1 完全相同：行形状（`@deepseek-ai/dsh-mcp-client`、`serverName`、`transport`、`url`）；只接受 `stdio` 与 `streamable-http`；裸 `http`、`sse`、`Streamable-HTTP`、`HTTP`、`STDIO` 出现在 `--dump-config` 中但不连接、无工具、DSH 照常启动；停用的 HTTP 行不连接；`failOnStartupError: true` 而不可达时仍可开会话。`mcpRows` 采用 rc.1 的值（含 `urlKey: 'url'`）；`data-mounts.contract.test.ts`（含同名会话挂载、恢复时挂载集合、HTTP 数据插件）在 rc.2 上通过 | `logs/e6.out` |
| E7 启动读取与布局 | (1) 实验在一次性的临时实例目录中直接放置合成文件（工作区各级 `AGENTS.md`、`.guling-root`、`.agents/skills`、`.dsh/skills`、包管理器钩子文件，以及临时 `DSH_HOME` / `DSH_AGENTS_HOME` 下的 `AGENTS.md` 与 `skills/*/SKILL.md`；同 PX-E12 的做法，古灵代码从不读这些目录），然后只记录 DSH 的访问。同一方法下 rc.1 与 rc.2 在工作区、`DSH_HOME`、HOME、`DSH_AGENTS_HOME`、启动目录中触及的非模块路径**完全相同**（只差 `agent-team` 两个包与 `@modelcontextprotocol/sdk` 等模块解析路径；新包 `dsh-mcp-manager`、`dsh-terminal-panel`、`dsh-computer-use` / `dsh-cua*`、`dsh-tool-office` 不在 acp 组合中，没有任何读取）；钩子看不到工作线程、原生代码与非 Node 子进程的读取——在 T008 于 rc.2 个人镜像中以 strace 复测并与 PX-E12 对照之前，本项只作参考。(2) profile 布局与 rc.1 相同（`profiles/acp` 下同样的条目；`PREP_SHAPE` 不变，`runtime-images.test.ts` 通过）。(3) `--dump-config` 不求值 `!!js`：`personal.contract`、`mcp-servers.contract` 的 `!!js` 用例在 rc.2 上通过。(4) `dsh-doc` 模板的组合包标记为 `dsh.bundle.patch`，`PACK_SHAPE` 沿用 rc.1。(5) MCP 客户端仍先发 `server/discover` 探测再 `initialize`（E6 桩记录与 rc.1 相同） | `logs/e7-reads-rc*.txt` |

**E4 创作策略下 rc.1 → rc.2 的行差异与判定**（`kernel:base-rows` 生成的 `AUTHORING` 清单逐行比较）：

| 行 / 包 | rc.2 状态 | 判定 |
|---|---|---|
| `agent-team`（`@deepseek-ai/dsh-base`） | 新增，启用 | 允许：与个人能力集相同（ADR-0045 能力表的 `agent-team` 行，规格 040 AC1）；共享实例禁用 |
| `tool-agent-team`（`@deepseek-ai/dsh-base`） | 新增，启用 | 允许：同上；任务板工具只在 Team 模式下可见，而 Team 模式不能经 ACP 开启（E5） |
| `@deepseek-ai/dsh-mcp-manager` | 基础组合中没有行 | 基础组合不加载；无启用行，不需要强制停用模式。**但**规格 043 AC9 的观察行条件从不看行加载的包：草稿以新 id 插入加载它的行即被接受并加载（与任何其他随带包相同；其服务器定义在该行 `config.servers` 中，不进入 `mcpServersOf`）。控制是实例无网络、只经中继；见 R151，跟踪 9.5b |
| `@deepseek-ai/dsh-computer-use`、`dsh-cua`、`dsh-cua-bundle`、`dsh-experimental-cua-macos` | 基础组合中没有行 | 同上：新 id 的草稿行可加载它（沙箱内也没有显示设备） |
| `@deepseek-ai/dsh-terminal-panel` | 基础组合中没有行 | 同上：新 id 的草稿行可加载它（Web 界面面板，古灵不使用 DSH Web 界面） |
| `@deepseek-ai/dsh-tool-office`（`libreoffice-kit-wasm`） | 基础组合中没有行 | 同上：新 id 的草稿行可加载它 |
| 其余全部行 | 与 rc.1 逐行相同（id、归属、启用、条件） | — |

**结论**：创作（决定 2 的 (b) 成立；(a) 以 T007 的 `kernel:check` 为准）、`mcpRows` 与 rc.1 相同、工具名为 rc.2 自己的常量（Team 工具走失败分支）、布局与打包形状沿用 rc.1。

### T007 `kernel:check 0.2.2-rc.2`（2026-11-22）

契约与安全基线 **68/68**，创作契约 **9/9**，结论"已在支持范围内"（第一次运行 67/68：`tool-events` 第一项在高负载下超时，单独重跑通过，第二次整套通过）。**内核审查 M2 后重新运行**：kernel-check 目录改用运行时锁文件（`ca121958…`，`pnpm install --frozen-lockfile`，+29 −22 个传递依赖包，无下载），`kernel:check 0.2.2-rc.2` 仍为 68/68、创作 9/9——实测的依赖树与 rc.2 镜像相同。决定 2 的 (a)(b) 同时成立 → rc.2 `authoringComposition: true`；`mcp-servers` / `data-mounts` 通过 → `mcpRows` 与 rc.1 相同；`tool-events`（含 authoring 策略的工具集）通过 → `builtinNames` 为 rc.2 常量。

### T010 创作参考行回填演练（2026-11-22，开发栈，生产 rc.1）

脚本 `.tmp/p047/backfill-rehearsal.test.ts`（以 `.tmp/p047/vitest.rehearsal.config.ts` 运行，日志 `logs/t010-backfill.log`），合成夹具在 `.tmp/p047/fx/` 现场生成。与第 8 节的偏离：

1. **修正前状态在批准之前构造**：数据库触发器 `market_version_state_guard` 使已发布版本的 `reference_rows` 不可改，因此在 `pending-review` 时（批准之前）经属主连接去掉合成版本的 `authoring` 参考行，再批准。
2. **第 1 步查询的写法**：运维文档原写法（`not exists (… e.value ? 'authoring')`，不按内核版本）在开发栈上另列出隔离测试以合成内核版本 `1.0.0` 直接写入的行（租户 181、平台 19），不能作为"回填完毕"的判据。演练同时运行原写法与按版本的写法（`e.key = any(array['0.2.2-rc.1','0.2.2-rc.2']) and not e.value ? 'authoring'`）：原写法在构造后**恰好多出**这 4 个版本、处理后回到基线；按版本的写法构造前为空、构造后恰为这 4 个、处理后为空。运维文档第 1 步改为按版本的写法。
3. `needs-decision` 夹具的依赖有安装脚本，须先登记公共注册表记录（同 `admin-console.spec` 的 `marketPrerequisites`），否则入库为 `build-closure-unverifiable`。

结果：查询前 4 行（租户 3、平台 1）；`needs-decision` 重新检查后仍为 `needs-decision` 且带创作参考行；`pending-review` 退回（`returned`）后 1.0.1 发布；`published` 1.0.1 发布后旧版本撤回（`withdrawn`）；平台 1.0.1 导入、批准后旧版本撤回；处理后租户与平台均 0 行；新版本都有创作参考行。不需要一次性命令。

## 修订记录

- 2026-11-21 初稿（draft）。
- 2026-11-21 按文档审查与内核审查修订，协调者批准（autonomous）：内核 M1（无 `PACK_SHAPE` 时断言启动器实际行为，启动器不改）、M2（`CREATOR_SKILLS_DIR` / `CREATOR_SKILLS` 只在两个 Dockerfile 最后的 `personal` ENV 中声明并由测试钉住、`check.ts` 缺失即失败；T003 先以当前 rc.2 Dockerfile 运行一次；docs 门禁 `dsh-doc` 与 `kernel-upgrade-check/cli.ts:28` 移入 T003；之后的 `check.ts` 修正另起只含工具的提交）、M3（E7；E5 失败分支）、M4（E4 差异清单随提交；AC2 为真时安全审查必须；`addedRows` 只覆盖共享实例组合）、M5（E6 含 `streamable-http` 与裸 `http`；rc.1 / rc.2 `mcpRows` 相等单测；`synth-data-http` 的 rc.2 参考行）、M6（kernel-surface 同步清单补全）、L2、L4、L5、L6；文档审查（风险编号 R151、同步清单补 kernel-surface 第 93 / 120 行、`plugin-market.md` 第 42 行、规格 044 设计第 573 行）。
- 2026-11-22 按内核审查与安全审查（均为"修后批准"）修订：内核 M2——实测依赖树与镜像对齐（kernel-check 目录改用 `runtime/dsh-0.2.2-rc.2/pnpm-lock.yaml`，`--frozen-lockfile`，重新运行 `kernel:check`；工具改动另行提交 7317757）；措辞——非 `stdio` / `streamable-http` 拼写的行写入 `--dump-config` 但从不连接、古灵映射为 `unknown`；E4 中随带包的草稿行会被接受并加载（AC9 只看行 id）；E1 宿主上只证明注册表变量生效、无出域由 T008 在 runsc 中证明；E7 披露在临时 `DSH_HOME` 中放置合成文件与钩子的盲区；安全 M1——风险 R151 改写为"行检查只按行 id"，跟踪路线图 9.5b；T008 增加 strace 复测、runsc 中无出域、rc.1 全新重建与 40652a7 版 rc.2 Dockerfile 的无创作分支核对。**T008 通过之前不部署任何 rc.2 宿主。**
