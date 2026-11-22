---
status: approved (autonomous, 2026-11-21)
spec: 047-rc2-parity
---

# 任务

## 前置

- 规格 047 的 spec 与 design 已批准（autonomous，2026-11-21，文档审查与内核审查"修后批准"后修订）；spec"决定 — 已确认 2026-11-21"第 1–4 条已由协调者确认：本步以规格 047 承载，路线图 9.5a 行与规格 043 修订记录指向本规格（由协调者写入，见设计"需要同步的文档"第 1、3 项）。
- 9.7 已完成（提交 2c3d33a）；`.data/kernel-check/0.2.2-rc.2/` 的 rc.2 安装仍在（否则 T001 估计重新安装的下载量）。
- 与 9.6a（规格 046）并行：两者都可能改 `packages/kernel-dsh/src/dialects/`（9.6a 改 `mcpRows` 的传输拼写）。**T005 开始前与 9.6a 的实施代理对齐 `mcpRows` 的形状**（采用规格 046 T001 E1 的传输拼写，见设计第 4 节）；方言文件冲突由协调者按合入顺序解决。
- 提交顺序（内核审查 M2）：T003 为独立的只含工具的提交，先于 T005–T009 合入；之后对 `check.ts` 的任何修正都另起只含工具的提交。

## 实施代理的简报

- 不读取 `deploy/compose/.env` 与 `deploy/compose/.generated/`；不打开 `packages/core/test/fixtures/injection/blind/*`。
- 不执行任何 Docker 清理（`prune`、删除他人镜像、清构建缓存）；只创建 `guling-dsh-runtime*:0.2.2-rc.2-*` 与 `guling-p039-imgcheck*` 资源，以及 rc.1 `-check` / `-dev` 镜像的重建。临时文件与实测脚本放 `.tmp/p047/`。
- 不打开、读取或解析任何 `DSH_HOME`；实测只用文档化命令与 ACP；Creator skill 只从 npm 包目录读取（与镜像构建相同）。E2–E4 的注册表变量只指向回环桩。
- 只用合成数据；回填演练只作用于自己创建的合成版本。
- 预计下载 > 5 GB、构建日志显示实际下载 > 1 GB、或磁盘余量 < 10 GiB：停止并向用户报告。
- 不改启动器与任何运行路径代码。

## 任务

- [x] T001 获取与量级核对（AC1，REQ-KER-007；验证：记录写入设计"实测"）
  - 只读：`df -h`、`docker system df`、`docker images 'guling-dsh-runtime*'`、`du -sk .data/kernel-check/0.2.2-rc.2/node_modules/.pnpm`、`node .data/kernel-check/0.2.2-rc.2/node_modules/@deepseek-ai/dsh/lib/bin.js --version`、两份锁文件的杂凑比较。
  - 估计：`kernel:check` 复用安装（元数据 < 10 MB）；镜像构建下载 0.2–0.4 GB；新增磁盘 4–6 GB（含 rc.1 `-check` / `-dev` 重建）。> 5 GB 或余量 < 10 GiB 即询问用户。
- [x] T002 实测 E1–E7（rc.2 本地安装，宿主上、无 gVisor；脚本 `.tmp/p047/e*.ts`；REQ-PLG-005、REQ-DP-009、REQ-KER-006；验证：结论表与 E4 差异清单写入设计"实测"）
  - E1 Creator skill 清单与 `<available_skills>`；**功能结论**：`dsh-doc` 的流程在无网络、不依赖停用行时能否完成（决定 2 条件 b）。
  - E2 `plugin_manager` 动作与输入；E3 注册表变量；E4 草稿行归属与创作策略下 rc.1 / rc.2 全部启用行差异的逐项判定清单（rc.2 新包各一条）。E2–E4 注册表指向回环桩，记录域外请求数 0。
  - E5 每种策略的内置工具名；Team 模式的四个任务板工具名——不能经 ACP 开启即走失败分支（不进 `builtinNames`，#24 注记保留，写明原因）。
  - E6 `synth-data`、`dup-mcp-name` 与一个 `streamable-http` 行（9.6a 的 `synth-data-http` 或 `.tmp/p047/` 最小夹具）的 MCP 行形状；rc.2 是否接受裸 `http`；数据行停用与同名会话挂载。
  - E7 PX-E12 启动读取清单（覆盖 `dsh-mcp-manager`、`dsh-terminal-panel`、`dsh-computer-use` / `dsh-cua*`、`dsh-tool-office`）；profile 布局（`profileDir`、只读条目）；`--dump-config` 不求值 `!!js`（或引用入库金丝雀）；`PACK_SHAPE` 与组合包标记键相同；`server/discover` → `initialize` 回退与恢复挂载集合。
  - 结论：创作（支持 / 不支持及原因）、`mcpRows`（形状 / 不支持）、工具名常量、布局与打包形状是否沿用 rc.1。
- [x] T003 验证工具通用化（独立的只含工具的提交，无版本相关内容，先于升级合入，不计入 NFR-UPG-001；设计第 6 节；验证：见下）
  - 先写测试：`runtime-images.test.ts`——有创作段的版本最后的 `personal` ENV 声明 `CREATOR_SKILLS_DIR` / `CREATOR_SKILLS` 且等于方言；无创作段则都不声明（rc.1 先红）。
  - rc.1 Dockerfile 最后的 `personal` ENV 加两项声明；`check.ts`：`--version`、按镜像 `CREATOR_SKILLS` 比较且缺失即失败（去掉回退）、无 `PACK_SHAPE` 时断言 `authoring-pack` → `sandbox-unavailable`、`AUTHORING_ENV` 为空（注册表变量被拒）、不声明 `CREATOR_SKILLS`；可选：内核入口一律取自镜像 `ALLOWED_ENTRIES`（L6）。
  - `tools/kernel-upgrade-check/src/cli.ts` 第 28 行取候选版本自己的 `pnpm-workspace.yaml`；`tools/docs-gate/src/dsh-internals.ts` 的 `DIALECT_ONLY_TERMS` 加 `dsh-doc`。
  - 验证：`pnpm vitest run --project unit packages/kernel-dsh tools/docs-gate`；`grep -nE '0\.2\.2|dsh-doc|agent-experience|cordis-|editing-cordis' apps/runtime-host/image/check.ts` 为空；`pnpm runtime-personal:image:check`（rc.1，42/42）；`pnpm runtime-personal:image:check --version 0.2.2-rc.2` 以**当前** rc.2 Dockerfile（无创作分支）通过；`pnpm docs:check`。
  - 提交说明写明：与 DSH 版本无关，不改运行路径，不计入 NFR-UPG-001 的测量。
- [x] T004 测试先行：按 T002 结论改写方言单测期望（先红；验证：`pnpm vitest run --project unit packages/kernel-dsh` 失败于预期处）
  - `authoring-capability.test.ts`：rc.2 的 `authoringComposition` 与 `authoring` 段按结论（真：段存在、`creatorSkills` 为 `['dsh-doc']`、`parseInstallTarget` 存在；假：保持现状并在测试注释写原因）。
  - `data-rows.test.ts`：`REQ-DP-009 rc.2 在契约测试通过前没有 mcpServersOf（不接受数据入库与挂载）` 按 E6 结论改写（保留 REQ 编号）；新增 `REQ-DP-009 rc.1 与 rc.2 的 mcpRows 相同（除非有实测记录的差异）`。
  - `dialects.test.ts`：新增 `REQ-KER-006 rc.2 的内置工具名为 rc.2 自己实测的常量`（Team 工具名按 E5 分支：在个人策略中出现，或明确不出现）。
  - `runtime-images.test.ts`：rc.2 的 `PACK_SHAPE` / `AUTHORING_ENV` / `CREATOR_SKILLS` / `CREATOR_SKILLS_DIR` 等于方言（创作为真时）。
- [x] T005 方言实现（`packages/kernel-dsh/src/dialects/v0_2_2_rc2.ts`；REQ-PLG-005、REQ-KER-006、REQ-DP-009；验证：T004 的单测转绿）
  - 按设计第 4 节覆盖 `capabilities`、`authoring`、`profilePreparation.mcpRows`、`tools.builtinNames`；注释改写。
  - `pnpm kernel:base-rows 0.2.2-rc.2 --bin .data/kernel-check/0.2.2-rc.2/node_modules/@deepseek-ai/dsh/lib/bin.js` 重新生成 `base-rows-v0_2_2_rc2.ts`（有创作段时多 `authoring` 策略）。
  - `git diff --stat -- packages/core apps` 为空。
- [x] T006 rc.2 运行时目录（`runtime/dsh-0.2.2-rc.2/Dockerfile`；设计第 5 节；REQ-KER-008；验证：`runtime-images.test.ts` 全绿）
  - 创作为真：Creator skill 复制与 `dsh-doc/SKILL.md` 检查、`pack-draft.ts` 与 `archive-build.ts`、最后 `personal` ENV 的 `PACK_SHAPE`、`AUTHORING_ENV`、`CREATOR_SKILLS_DIR`、`CREATOR_SKILLS`；为假：不改。
- [x] T007 `pnpm kernel:check 0.2.2-rc.2`（AC2、AC3、AC4、AC7，REQ-KER-006 / 007；验证：报告契约全部通过、创作行如结论）
  - 失败即拒绝分支：创作用例不过、或 E1 功能结论不成立 → 回退为 `authoringComposition: false`、`authoring: undefined`（T004 期望同步回退），Dockerfile 回退 T006；`mcp-servers` / `data-mounts` 不过 → `mcpRows: undefined`。原因写入"实测"与报告。
  - 更新 `support-matrix.json` 的 `checkedAt`；`pnpm test:contract`（rc.1）通过。
- [x] T008 构建 rc.2 个人镜像并运行镜像检查（AC5，REQ-KER-008；验证：`pnpm runtime-personal:image:check --version 0.2.2-rc.2` 全部通过；记录实际下载量，> 1 GB 即中止询问；之后复核磁盘余量）
  - 个人宿主、入库宿主（扫描 / 漏洞 / 参考 / 读文件沙箱、金丝雀）、批准构建、非生产宿主（创作为真：打包与草稿试用；为假：M1 的三项断言）。
  - 再跑一次 rc.1（`--no-build`）确认 42/42。
  - 若需修 `check.ts`：另起只含工具的提交，不放进本任务的提交。
  - **审查后追加（2026-11-22，内核与安全审查"修后批准"，以下全部满足 T008 才算完成）**：
    - (a) 在 rc.2 个人镜像中以 strace 复测 E7(1) 的启动读取清单，与 PX-E12（`.tmp/px-gates/e12-cwd-reads.txt`）逐项对照；
    - (b) 非生产宿主的创作一节在 runsc（`--network=none`）中证明无出域（E1 的宿主实测只证明注册表变量生效）；
    - (c) rc.1 镜像**全新重建**（不用 `--no-build`；最后的 `personal` ENV 新增两项）后 42/42；
    - (d) 以 `git worktree` 在 `.tmp/` 下检出 40652a7，用其中（无创作内容）的 rc.2 Dockerfile 构建一次，核对 `check.ts` 的无创作分支通过；完成后移除该 worktree。
  - **T008 通过之前不部署任何 rc.2 宿主**（开发栈与生产都只部署 rc.1 宿主）。
- [x] T009 夹具参考行（AC6，REQ-PLG-001；单独提交，除非协调者已把 `manifest.json` 加入 `dsh-upgrade.md` 允许清单；验证：`pnpm plugin-fixtures:build --check`）
  - `PLUGIN_FIXTURES_IMAGE_0_2_2_rc_2=guling-dsh-runtime-personal:0.2.2-rc.2-check pnpm plugin-fixtures:build --write`（含已合入的 `synth-data-http`）；核对 rc.1 行逐字节不变、rc.2 的 `prepareFails` 只在 `engines-mismatch`。
- [x] T010 创作参考行回填演练（AC9，REQ-PLG-005；设计第 8 节；验证：查询前 4 行、处理后租户与平台均 0 行）
  - `pnpm stack:up`；`.tmp/p047/backfill-rehearsal.ts` 按第 1–6 步执行（决定 3：发布新版本后撤回旧的已发布版本）；记录写入"实测"。
  - 若须一次性命令：停止，记入"实施状态"，交协调者按简化流程另行安排。
- [ ] T011 完成的定义（验证：全部命令通过）
  - 开始前复核磁盘余量（AC1）。
  - `pnpm check`；`pnpm test:contract`；`pnpm stack:up && pnpm stack:smoke`（rc.1 镜像含新 ENV，须重建）；`pnpm docs:check`；`plugin-fixtures:build --check`；升级提交的 `git diff --stat -- packages/core apps` 为空。
  - 审查：内核边界审查（方言、两个 Dockerfile、`check.ts`、基础行）；文档一致性审查；**创作为真时安全审查为必须**（E1 功能结论与 E4 差异清单的判定）。
  - 按设计"需要同步的文档"交协调者写入：路线图、进展日志、规格 043 / 044 注记、kernel-surface、dsh-upgrade、plugin-market、R151。

## 实施状态（实施代理维护，中断后从这里接续）

- 2026-11-21 规格起草（draft）；同日按文档审查与内核审查修订后批准（autonomous），尚未开始实施。
- 起草时的只读盘点：rc.2 已安装于 `.data/kernel-check/0.2.2-rc.2/`（锁文件与运行时目录一致，依赖树压缩约 227 MB）；本地无 rc.2 镜像；rc.2 的 agent-preset 只随包 `dsh-doc` 一个 skill；宿主数据卷余量约 26 GiB；`check.ts` 现不含 `0.2.2` 字面量与 skill 名（AC8 的 `grep` 为空）。
- 2026-11-22 实施（实施代理，顺序执行，无辅助代理）：
  - **磁盘**：开始时数据卷余量约 11 GiB（< 协调者门槛 15 GiB）——按简报先做全部非镜像工作，**未构建任何镜像**；T008、T009 与 T011 中依赖新镜像或全新栈的项待用户清理磁盘后执行。
  - T001 完成（设计"实测"）：`.data/kernel-check/0.2.2-rc.2` 的锁文件与运行时锁文件**不再逐字节相同**（只差传递依赖，`@deepseek-ai/*` 版本相同）。
  - 测试卫生（协调者附加）：契约测试的 `$TMPDIR/guling-dsh-*` 改由 `packages/kernel-dsh/test/temp-root.ts` 创建、每个契约文件 `afterAll(removeTempRoots)` 删除；`packages/kernel-contract/src/suite.ts` 的工作区在 `afterAll` 删除。整套 rc.2 契约运行前后计数 1192 → 1192。既有目录未删除（仓库外）。**建议单独提交**（与升级无关）。
  - T003 完成并提交 **40652a7**（只含工具：`check.ts --version`、按镜像 `CREATOR_SKILLS` 比较、无 `PACK_SHAPE` 分支；rc.1 Dockerfile 的两项 ENV；`runtime-images.test.ts`；`kernel-upgrade-check/cli.ts` 候选目录；docs 门禁 `dsh-doc`）。AC8 的 `grep` 为空。**未运行**的验证：`runtime-personal:image:check`（rc.1 42/42、rc.2 无创作分支）——磁盘；若须修 `check.ts` 另起只含工具的提交。
  - T002 完成（设计"实测"表与 E4 清单）：创作 (b) 成立；`mcpRows` 同 rc.1；工具名 rc.2 常量（多 `wait_agent`、少 `interrupt_agent`），Team 工具走失败分支；布局与打包形状沿用。
  - T004 完成：四个单测文件按结论改写，以 HEAD 的 rc.2 方言运行时恰在预期处失败（4 项），换上新方言后转绿（`runtime-images` 的 rc.2 两项待 T006）。
  - T005 完成：`v0_2_2_rc2.ts`（`authoringComposition: true`、`authoring` 段 `creatorSkills = ['dsh-doc']`、`mcpRows` 同 rc.1、`BUILTIN_TOOL_NAMES_V0_2_2_RC2`）；`pnpm kernel:base-rows 0.2.2-rc.2 --bin <绝对路径>` 重新生成（多 `authoring`，其余三策略不变）。另：`packages/kernel-dsh/src/testing.ts` 的 `localCreatorSkillsDir` 改为按 bin 的真实路径解析（候选版本以 pnpm 链接路径给出时找不到 agent-preset；`kernel:base-rows` 与契约测试都用它）——kernel-dsh 内部测试辅助，非 core / apps。
  - T006 完成：rc.2 Dockerfile 复制 `dsh-doc`、`pack-draft.ts` / `archive-build.ts`、最后 `personal` ENV 的 `PACK_SHAPE`、`AUTHORING_ENV`、`CREATOR_SKILLS_DIR`、`CREATOR_SKILLS`；`runtime-images.test.ts` 全绿（镜像未构建）。
  - 文档（已写）：设计"实测"；kernel-surface #15、#17、#19、#23、#24、新包一行、`!!js` 一行、MCP 拼写一行、规格 043 复核项 8 / 9 与结论句、verified-by；规格 043 spec 注记与两处后续标注；规格 044 设计 E1 后续与修订注记；`dsh-upgrade.md`（允许改动清单、镜像检查步骤、演练记录）。
  - T007 完成：`pnpm kernel:check 0.2.2-rc.2` 第一次 67/68（`tool-events` 第一项在高负载下超时，单独重跑 5/5 通过），第二次 **68/68**、创作契约 **9/9**、结论"已在支持范围内"（报告 `docs/07-operations/kernel-check/0.2.2-rc.2.md`，日志 `.tmp/p047/logs/t007-kernel-check*.log`）；`support-matrix.json` 的 rc.2 `checkedAt` 改为报告日期 2026-11-21（报告按 UTC 取日期）。
  - T010 完成（设计"实测" T010）：开发栈演练通过；偏离：修正前状态在批准之前构造（已发布版本在数据库中不可改）；运维文档第 1 步查询改为按内核版本的写法（原写法在开发栈上另列出隔离测试以合成内核版本 `1.0.0` 写入的行）。不需要一次性命令。
  - 路线图 9.5a 改为 doing（指向规格 047），进展日志加开始条目（在协调者的文档合入提交 185249c 之后）。
  - **待执行（磁盘）**：T008（rc.2 个人镜像构建与 `runtime-personal:image:check --version 0.2.2-rc.2`，另 rc.1 `--no-build` 42/42——rc.1 镜像因两项新 ENV 也须重建）、T009（`PLUGIN_FIXTURES_IMAGE_0_2_2_rc_2=guling-dsh-runtime-personal:0.2.2-rc.2-check pnpm plugin-fixtures:build --write` 后 `--check`，单独提交）、T011 中的全新栈项（`stack:reset`、`.tmp/p044/build-images.sh all`、`COMPOSE_PROFILES=isolation pnpm stack:up`、`stack:smoke`、`test:isolation`、`pnpm e2e`）。构建前 `df -h .` 须 ≥ 15 GiB；`TRIVY_DIST_DIR=.tmp/p041/t001/e1/dl`。可选：在 rc.2 镜像中以 strace 复测 E7(1)。

  - 非镜像验证（2026-11-22）：`pnpm check` 通过（单元 + web 2161、docs 门禁、契约生成与 API lint）；`pnpm test:contract`（rc.1）108 通过 / 3 跳过；`kernel:check 0.2.2-rc.2` 68/68；AC8 的 `grep` 为空；`git diff --stat -- packages/core apps` 为空。运行后 `$TMPDIR/guling-dsh-*` 与 `guling-contract-*` 计数不变。
  - **停止点**：做完非镜像工作时数据卷余量降到约 5.3 GiB（本步产生的文件未增长：`.tmp` 2.9 GB、`$TMPDIR` 16 GB 均不变，Docker 用量不变；下降来自宿主上的其他写入），低于 AC1 的 10 GiB——按简报停止，待用户清理后从上面"待执行（磁盘）"一项接续。
- 2026-11-22 审查修订（内核、安全审查均为"修后批准"，协调者决定为最终）：内核 M2——kernel-check 目录改用运行时锁文件（`--frozen-lockfile`），`kernel:check 0.2.2-rc.2` 重新运行仍 68/68、创作 9/9；工具改动另行提交 **7317757**（`tools/kernel-upgrade-check/src/candidate.ts` 与测试）。措辞修正（方言注释、kernel-surface #15 / 新包一行 / verified-by、设计 E1 / E4 / E7、报告运行记录）。安全 M1——R151 改写并写入 arc42 第 11 章；路线图新增 9.5b（协调者提交路线图与进展日志）。T008 追加 (a)–(d)。仓库中另有提交：测试卫生 6e7957c、`testing.ts` b9b6586（协调者）。
- 2026-11-22 全栈验证（验证代理，磁盘约 99 GiB；镜像与检查从 `main` 的干净 worktree `.tmp/verify-p1/wt` 构建与运行，避免并行代理未提交的改动进入镜像；日志 `.tmp/verify-p1/logs/`）：
  - **T008 完成**：`runtime-personal:image:check --version 0.2.2-rc.2`（全新构建）**43/43**（`07-imgcheck-rc2-main.log`）；rc.2 构建实际下载约 0.25 GB（605 个包，进度中列出的大包合计 144 MB，< 1 GB）。第一次运行（`03-imgcheck-rc2.log`）主节一项以 `fetch failed` 失败：旧开发栈仍在运行、Docker 虚拟机过载（宿主启动 > 2 分钟）；停栈后重跑通过，非代码问题。
    - (a) rc.2 镜像上以 runsc strace 复跑 PX-E12（`experiments/px-gates` 的 `e12.ts`，实验镜像改以 `guling-dsh-runtime:0.2.2-rc.2-dev` 为底，Dockerfile 副本 `.tmp/verify-p1/px-rc2/`）：启动读取清单 52 项，与 PX-E12（rc.1，`.tmp/px-gates/e12-cwd-reads.txt`）**逐项相同**（`.tmp/verify-p1/px-e12-diff.txt` 为空）；残留、隔离与重建后的 skill / AGENTS 结果也相同（`.tmp/verify-p1/px-e12-rc2/`）。
    - (b) 创作一节在 runsc 中无出域：`check.ts` 新增检查（只含工具的提交 **837454d**）——外部地址与包源直连不可达、直连包源的 pnpm 失败、替身包源未收到未经中继的请求；rc.1 与 rc.2 均通过。因此镜像检查由 42 项变为 43 项。
    - (c) rc.1 全新构建（含两项新 ENV）**43/43**（42 + (b) 新增 1 项，`08-imgcheck-rc1-main.log`）。
    - (d) 40652a7 的 worktree 中（无创作内容）的 rc.2 Dockerfile 构建，以当前 `check.ts --no-build` 运行：**29/29**，无创作分支三项通过（`06-imgcheck-rc2-noauthoring-40652a7.log`）；worktree 已移除。
  - **T009 完成**：`PLUGIN_FIXTURES_IMAGE_0_2_2_rc_2=guling-dsh-runtime-personal:0.2.2-rc.2-check pnpm plugin-fixtures:build --write` 后 `--check` 通过；rc.1 行与条目逐字节不变，rc.2 的 `prepareFails` 只在 `engines-mismatch`；单独提交 **455a26d**。

