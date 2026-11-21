---
status: approved (autonomous, 2026-11-21)
spec: 047-rc2-parity
requirements: [REQ-PLG-005, REQ-PLG-001, REQ-KER-006, REQ-KER-007, REQ-KER-008, REQ-DP-009, NFR-UPG-001]
roadmap-step: 9.5a
---

# rc.2 内核对齐：个人 / 入库镜像、方言能力对齐、创作参考行回填演练

## 目标

阶段 9 只在 DSH 0.2.2-rc.1（生产版本）上完整交付了个人实例、profile 准备、市场入库、工作台工具来源、对话创作与数据插件；0.2.2-rc.2 方言（`packages/kernel-dsh/src/dialects/v0_2_2_rc2.ts`）只继承了 rc.1 的部分能力，并以失败即拒绝的方式关掉了未实测的部分：

- `capabilities.authoringComposition: false`、`authoring: undefined`（规格 043 协调者决定 6）；
- `profilePreparation.mcpRows: undefined`（规格 044 内核审查 L5：rc.2 不记录 MCP 定义，不接受数据插件入库与挂载）；
- `tools.builtinNames` 沿用 rc.1 的名单，`tool-agent-team` 的四个任务板工具名从未实测（规格 042 内核审查 L1，kernel-surface #24）；
- `runtime/dsh-0.2.2-rc.2/Dockerfile` 有 `personal` 目标，但从未构建、从未通过 `runtime-personal:image:check`；不带 Creator skill、打包脚本、`PACK_SHAPE` 与 `AUTHORING_ENV`；
- 夹具参考行（`e2e/fixtures/dsh-plugins/manifest.json`）22 个夹具中 11 个没有 rc.2 行（9.2、9.3 已知限制：没有 rc.2 个人镜像）。

本规格在**不改业务代码、不按版本号分支**的前提下，把 rc.2 补到与 rc.1 相同的能力面（能实测通过的部分），并对实测不过的部分以记录原因、保持关闭的方式结束。另做 9.7 安全审查 M1 的后续：按 `docs/07-operations/plugin-market.md`"创作参考行回填"在开发栈演练一次。

架构依据：[ADR-0002](../../docs/02-architecture/adr/0002-dsh-as-unmodified-kernel.md)（DSH 原样使用）、[ADR-0004](../../docs/02-architecture/adr/0004-kernel-port-and-dialects.md)（内核端口与方言）、[ADR-0045](../../docs/02-architecture/adr/0045-personal-instance-capabilities-and-profile-preparation.md)（个人 / 创作实例能力集与 profile 准备）、[ADR-0046](../../docs/02-architecture/adr/0046-data-plugins-and-data-gateway.md)（数据插件）、[ADR-0047](../../docs/02-architecture/adr/0047-plugin-markets-review-install-scope-supply-chain.md)（市场与入库）；[DSH 接触面清单](../../docs/02-architecture/kernel-surface.md)；升级流程 [dsh-upgrade.md](../../docs/07-operations/dsh-upgrade.md)。

相关需求：REQ-PLG-005（对话创作）、REQ-PLG-001（DSH 插件原样运行）、REQ-KER-006（契约测试与支持矩阵）、REQ-KER-007（升级检查工具）、REQ-KER-008（运行时镜像与多版本并存）、REQ-DP-009（数据插件，`mcpRows`）、NFR-UPG-001（L0–L2 升级业务零改动）。

## 本地现状（2026-11-21 起草时只读盘点，未下载任何内容）

| 项 | 现状 |
|---|---|
| rc.2 包 | `.data/kernel-check/0.2.2-rc.2/` 已有上次 `kernel:check`（2026-11-14）的完整安装：`dsh --version` 自报 `0.2.2-rc.2`，`node_modules` 实占约 837 MiB（按链接重复计约 3.9 GiB），锁文件与 `runtime/dsh-0.2.2-rc.2/pnpm-lock.yaml` 逐字节相同（669 个包）。整棵依赖树 `tar | gzip -6` 约 227 MB。 |
| rc.2 Creator skill | rc.2 的 `@deepseek-ai/dsh-agent-preset` 只随包一个 skill：`dsh-doc`（描述覆盖插件、bundle、MCP 连接、preset、工具与 skill 的设计、构建、安装与调试）；rc.1 的四个 Creator skill（`agent-experience`、`cordis-composition-reference`、`cordis-plugin-development`、`editing-cordis-compositions`）在 rc.2 中不存在。 |
| rc.2 新包 | 相对 rc.1：`dsh-agent-team`、`dsh-tool-agent-team`、`dsh-mcp-manager`、`dsh-computer-use`、`dsh-cua*`、`dsh-terminal-panel`、`dsh-tool-office`、`libreoffice-kit-wasm` 等。已生成的 rc.2 基础行（`base-rows-v0_2_2_rc2.ts`，三种策略）中新增的只有 `agent-team`、`tool-agent-team` 两行；`@deepseek-ai/dsh-mcp-client` 仍在。 |
| rc.2 镜像 | 本地没有任何 rc.2 镜像（只有 `guling-dsh-runtime*:0.2.2-rc.1-{dev,check}`）。rc.1 参照：运行时镜像 741 MB（其中 `/opt/dsh` 层 493 MB），个人镜像 1.82 GB（其中沙箱根层 941 MB）。 |
| `kernel:check` | 上次报告 `docs/07-operations/kernel-check/0.2.2-rc.2.md`：16/16（当时没有创作、MCP 定义、工具事件契约）。如今的契约套件对 rc.2 中 `mcp-servers.contract.test.ts` 会因 `mcpServersOf` 未定义而失败，创作用例按能力跳过。 |
| 夹具参考行 | rc.2 行缺 11 个夹具：`build-closure`、`console-build`、`console-demo`、`dup-mcp-name`、`intake-canary`、`market-canary`、`platform-demo`、`redteam-bundle`、`redteam-data`、`synth-data`、`wb-demo`（另 `engines-mismatch` 两版本均为 `prepareFails`）。所有夹具都没有 `authoring` 策略行（参考准备只跑三种个人 / 基线策略）。 |
| 宿主磁盘 | 数据卷剩余约 26 GiB（已用 94%）；Docker 镜像合计约 78 GB（可回收 71 GB，**本规格不做任何清理**）。 |

**下载量估计（T001 以实测核对）**：重新运行 `kernel:check` 复用已有安装，只取注册表元数据（约数 MB）。构建 rc.2 镜像时容器内 `pnpm install --frozen-lockfile --prod` 重新下载 Linux 版依赖树，估计 0.2–0.4 GB（上限为未压缩安装 0.86 GB）；其余构建阶段（Node 基础镜像、gVisor、pnpm 原生二进制、Trivy、yaml）与 DSH 版本无关，按 rc.1 的构建缓存复用（缓存失效时另加约 0.1 GB）。**网络合计约 0.3–0.5 GB，远低于 5 GB 的询问阈值**；构建日志显示实际下载超过 1 GB 即中止并询问用户。新增本地磁盘估计 **4–6 GB**（rc.2 运行时镜像约 1.1 GB、个人镜像约 2.5 GB、构建缓存，另含 T003 与 T011 对 rc.1 `-check` / `-dev` 镜像的重建）。

## 用户故事

- 作为平台运维，我希望把空间切到 0.2.2-rc.2 后，个人实例、profile 准备、入库参考准备、对话创作与数据插件都与 rc.1 一样工作，或在升级报告中清楚写明哪项不可用及原因，以便安排灰度。
- 作为内核维护者，我希望 rc.2 的全部差异只出现在方言与运行时目录中，`packages/core` 与 `apps/*` 的业务代码零改动，以便证明升级可持续。
- 作为市场维护者，我希望按运维文档的回填步骤演练一次，确认修正前入库、缺创作参考行的版本都能被找出并处理完毕。

## 验收标准

- **AC1 获取与量级核对**（REQ-KER-007；T001）：任何下载前先以只读方式核对本地已有内容、预计下载量与磁盘余量；预计网络下载 > 5 GB、构建日志显示实际下载 > 1 GB、或磁盘余量 < 10 GiB 即停止并询问用户；磁盘余量在 T008 之后、T011 之前各复核一次。
  - 验证：T001 的命令输出摘要写入设计"实测"（`df -h`、`docker system df`、`du`、构建日志下载统计）。
- **AC2 创作能力门**（REQ-PLG-005）：rc.2 的 `authoringComposition` 为真**当且仅当**两项同时成立（决定 2）：(a) `pnpm kernel:check 0.2.2-rc.2` 的创作契约用例（名称含"创作组合"或 `plugin_manager`，个数 > 0）全部通过；(b) E1 的功能结论成立——`dsh-doc` 在无网络、不依赖任何停用行的创作组合中能完成创作流程。此时方言有自己的 `authoring` 段，`creatorSkills = ['dsh-doc']`。任一不成立即保持 `false` 与 `authoring: undefined`，原因写入规格 043 修订记录与升级报告。
  - 测试：`REQ-PLG-005 能力门缺任一前提即不提供创作`（`packages/kernel-dsh/test/authoring-capability.test.ts`，期望按结论改写）；`authoring-composition`、`authoring-draft-rows`、`plugin-manager-actions`、`plugin-manager-input`、`tool-events` 契约在 rc.2 上经 `kernel:check` 运行。
- **AC3 `mcpRows`**（REQ-DP-009）：`mcp-servers.contract.test.ts` 与 `data-mounts.contract.test.ts` 在 rc.2 上通过后，方言给出 rc.2 的 `mcpRows`（形状以 E6 实测为准，含 `streamable-http` 行与裸 `http` 的接受情况）；rc.1 与 rc.2 的 `mcpRows` 相等，除非有实测并写明的差异。不通过即保持 `undefined`（rc.2 不接受数据插件入库与挂载），原因写入升级报告与规格 044 注记。
  - 测试：`REQ-DP-009 rc.2 在契约测试通过前没有 mcpServersOf（不接受数据入库与挂载）`（`data-rows.test.ts`，按结论改写）；新增 `REQ-DP-009 rc.1 与 rc.2 的 mcpRows 相同（除非有实测记录的差异）`（`data-rows.test.ts`）。
- **AC4 内置工具名**（REQ-KER-006）：rc.2 的 `tools.builtinNames` 为 rc.2 自己实测的常量（每种策略；创作策略只在 AC2 为真时）。Team 模式能经 ACP 开启时含 `tool-agent-team` 的四个任务板工具名，kernel-surface #24 的"rc.2 未实测"注记移除；不能经 ACP 开启时这四个名字不进 `builtinNames`、#24 注记保留并写明原因（E5 失败分支）。
  - 测试：新增 `REQ-KER-006 rc.2 的内置工具名为 rc.2 自己实测的常量`（`packages/kernel-dsh/test/dialects.test.ts`）；`tool-events.contract.test.ts` 在 rc.2 上经 `kernel:check` 通过。
- **AC5 rc.2 个人 / 入库镜像**（REQ-KER-008）：`runtime/dsh-0.2.2-rc.2/Dockerfile` 的 `personal` 目标构建成功；`pnpm runtime-personal:image:check --version 0.2.2-rc.2` 全部通过（个人宿主、入库宿主、批准构建、非生产宿主）。非生产宿主一节在镜像没有 `PACK_SHAPE` 时只断言启动器的实际行为：`authoring-pack` 返回 `sandbox-unavailable`、`AUTHORING_ENV` 为空（执行环境中的注册表变量被拒绝）、镜像不声明 `CREATOR_SKILLS`；"不提供创作"由 core 的能力测试负责。rc.1 的 `runtime-personal:image:check` 仍 42/42。
  - 测试：`REQ-KER-006 运行时镜像与方言一致`（`runtime-images.test.ts`，新增 `CREATOR_SKILLS` / `CREATOR_SKILLS_DIR` 一致性）；命令 `pnpm runtime-personal:image:check --version 0.2.2-rc.2`。
- **AC6 夹具参考行含 rc.2**（REQ-PLG-001）：`pnpm plugin-fixtures:build --write` 以 rc.2 个人镜像（`PLUGIN_FIXTURES_IMAGE_0_2_2_rc_2`）写入全部夹具的 rc.2 参考行（或 `prepareFails`，须与 rc.1 同因）；含 9.6a 的 `synth-data-http`（已合入时）；`--check` 通过；rc.1 参考行与改动前逐字节相同。
  - 验证：`pnpm plugin-fixtures:build --check`；`git diff` 中 rc.1 参考行无变化。
- **AC7 `kernel:check 0.2.2-rc.2`**（REQ-KER-006、REQ-KER-007）：契约与安全基线全部通过、创作行如 AC2、报告与支持矩阵（`checkedAt`）更新；`pnpm test:contract` 通过（生产版本 rc.1 的契约不退化）。
  - 验证：`pnpm kernel:check 0.2.2-rc.2`（报告 `docs/07-operations/kernel-check/0.2.2-rc.2.md`）；`pnpm test:contract`。
- **AC8 业务零改动**（NFR-UPG-001）：
  1. 验证工具的通用化（T003）是**独立的、只含工具的提交**，**没有任何版本相关内容**，在升级提交**之前**合入，**不计入** NFR-UPG-001 的测量范围；之后对 `check.ts` 的任何修正同样是另一个只含工具的提交，从不放进 T005–T009 的提交。
  2. T003 提交中的 `apps/runtime-host/image/check.ts` 不含 `0.2.2` 字面量、不含任何 skill 名——以 `grep -nE '0\.2\.2|dsh-doc|agent-experience|cordis-|editing-cordis' apps/runtime-host/image/check.ts` 为空核对，并由 docs 门禁的方言术语检查（T003 把 `dsh-doc` 加入）持续保证。
  3. 方言升级提交（T005–T009）中 `git diff --stat -- packages/core apps` 为空。
  - 验证：上述 `grep` 与 `git diff --stat`；`pnpm docs:check`。
- **AC9 创作参考行回填演练**（REQ-PLG-005）：在开发栈（生产 rc.1）按运维文档演练：构造修正前状态的合成版本（租户 `needs-decision` / `pending-review` / `published` 各一，平台 `published` 一个），第 1 步查询列出它们；按第 2、3 步处理（决定 3：发布新版本后撤回旧的已发布版本）后，同一查询（租户与平台）结果为空。
  - 验证：`.tmp/p047/backfill-rehearsal.ts` 的输出（查询前 4 行、处理后 0 行），记录写入设计"实测"。
- **AC10 不按版本号分支**（REQ-KER-006、NFR-UPG-001）：业务代码仍只按 `KernelCapabilities` 与方言字段分支；Creator skill 名（含 `dsh-doc`）只出现在 `packages/kernel-dsh/src/dialects/` 与运行时目录。
  - 验证：`pnpm docs:check`（`dialectTermsOutsideDialects`，T003 加入 `dsh-doc`）。

## 边界情况

- **rc.2 的 Creator skill 不等价**：`dsh-doc` 指示模型"从已安装版本的文档与源码回答"，可能引导模型读取 `/opt/dsh` 下的包文件或使用创作组合中停用的工具。这是 DSH 自身在沙箱内的行为，不是古灵代码读取 DSH 内部；但若它依赖网络或被强制停用的行才能工作，E1 功能结论不成立，按 AC2 rc.2 不提供创作。
- **rc.2 新包引入新行**：`kernel:check` 的"新增插件行"（`addedRows`）**只覆盖共享实例组合**，不覆盖个人与创作策略。个人 / 创作策略下的差异由 E4（创作策略下 rc.1 与 rc.2 全部启用行差异的逐项判定清单，随提交）与 E7（新包的启动读取清单）覆盖；`dsh-mcp-manager`、`dsh-computer-use`、`dsh-cua*`、`dsh-terminal-panel`、`dsh-tool-office` 若有启用行，按规格 043 AC9 加入 `mandatoryDisabledRowPatterns` 或判为不支持。
- **Team 模式不能经 ACP 开启**：E5 走失败分支（AC4）。
- **构建时注册表不可达或供应链策略拒绝**：`minimumReleaseAge` 对锁文件内的传递依赖生效（1.10 曾因此失败）；不放宽策略，按 1.10 的做法删除缓存的候选锁文件重新解析并记录。镜像构建失败不影响 AC2–AC4 的方言结论（契约在宿主上跑），但 AC5、AC6 不能完成，步骤不得标为 done。
- **磁盘不足或下载超量**：见 AC1；不执行任何 Docker 清理。
- **回填演练与真实数据**：只用合成夹具；构造修正前状态只在开发栈经属主连接移除合成版本的 `authoring` 参考行，脚本放 `.tmp/p047/`，不进入产品代码。
- **rc.2 宿主未部署**：开发栈仍只部署生产版本（rc.1）的宿主；rc.2 宿主上的入库与创作只经镜像检查验证。部署了 rc.2 宿主的环境，修正前入库的版本同样没有 rc.2 参考行，回填步骤同样适用（运维文档写明）。

## 不做

- 不把生产版本切到 rc.2（`support-matrix.json` 的 `production` 不变），不改 compose 的 `DSH_VERSION`，不在开发栈增加 rc.2 宿主。
- 不为 rc.2 复用 rc.1 的 Creator skill（不混用版本的包内容；DSH 原样使用）。
- 不在夹具参考行中加入 `authoring` 策略（入库在真实宿主上记录创作参考行，夹具清单只服务兼容性与 e2e）。
- 不改市场、入库、创作服务的代码，不改启动器；回填若需要一次性命令，按简化流程另行交付（路线图 9.5a 文字），不在本规格范围内实现。
- 不做 rc.3 或更新版本的适配。

## 决定 — 已确认 2026-11-21

1. **规格形式**：规格 047 独立成立；路线图 9.5a 行与规格 043 的修订记录指向本规格（见设计"需要同步的文档"）。
2. **Creator skill**：`creatorSkills = ['dsh-doc']` 只在两项同时成立时接受——`kernel:check 0.2.2-rc.2` 的全部创作契约用例通过，且 E1 功能结论成立（无网络、不依赖停用行即可工作）；任一不成立，rc.2 不提供创作。
3. **回填演练的终态**：`published` 版本发布新版本后撤回旧的已发布版本；`pending-review` 版本退回后以新版本号重新提交；使第 1 步查询为空。运维文档第 3 步补写这一做法。
4. **验证工具通用化**：`check.ts` 等改动是独立的、只含工具的提交，在升级提交之前合入（设计第 6 节，内核审查 M2）；之后的修正同样另行提交。

## 修订记录

- 2026-11-21 初稿（draft）。
- 2026-11-21 按文档审查与内核审查（均为"修后批准"）修订，协调者批准（autonomous）：决定 1–4 已确认；AC 逐条带需求编号与测试 / 命令，AC4 新增 `dialects.test.ts` 用例；AC8 写明 T003 无版本相关内容、先于升级合入、不计入 NFR-UPG-001，并以 `grep` 核对；AC5 改为断言启动器的实际行为（M1）；E7 与 E5 失败分支（M3）；E4 差异清单与 `addedRows` 范围更正（M4）；E6 含 `streamable-http` 与 rc.1 / rc.2 `mcpRows` 相等测试（M5）；磁盘估计 4–6 GB、下载 > 1 GB 中止、磁盘复核（L5）；风险 R-047-1 改为 R151。
- 2026-11-21 注记（规格 046 实施，内核审查）：AC3 / E6 中 rc.2 的 `mcpRows` 除 `streamable-http` 的传输映射外还须带 `urlKey`（规格 046 起 `McpRowShape.urlKey` 为必填，rc.1 方言为 `'url'`）。
- 2026-11-22 按内核审查与安全审查（"修后批准"）修订（逐项见设计修订记录）：R151 改写为"rc.2 创作与个人组合的行检查只按行 id"（跟踪路线图 9.5b）；T008 的完成条件加入 E7(1) 的 strace 复测、创作一节在 runsc 中无出域、rc.1 镜像全新重建后 42/42、40652a7 版 rc.2 Dockerfile 的无创作分支核对。**rc.2 宿主在 T008 通过之前不部署**（开发栈与生产都只部署 rc.1 宿主，与"不做"一致）。
