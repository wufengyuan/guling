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

- [ ] T001 获取与量级核对（AC1，REQ-KER-007；验证：记录写入设计"实测"）
  - 只读：`df -h`、`docker system df`、`docker images 'guling-dsh-runtime*'`、`du -sk .data/kernel-check/0.2.2-rc.2/node_modules/.pnpm`、`node .data/kernel-check/0.2.2-rc.2/node_modules/@deepseek-ai/dsh/lib/bin.js --version`、两份锁文件的杂凑比较。
  - 估计：`kernel:check` 复用安装（元数据 < 10 MB）；镜像构建下载 0.2–0.4 GB；新增磁盘 4–6 GB（含 rc.1 `-check` / `-dev` 重建）。> 5 GB 或余量 < 10 GiB 即询问用户。
- [ ] T002 实测 E1–E7（rc.2 本地安装，宿主上、无 gVisor；脚本 `.tmp/p047/e*.ts`；REQ-PLG-005、REQ-DP-009、REQ-KER-006；验证：结论表与 E4 差异清单写入设计"实测"）
  - E1 Creator skill 清单与 `<available_skills>`；**功能结论**：`dsh-doc` 的流程在无网络、不依赖停用行时能否完成（决定 2 条件 b）。
  - E2 `plugin_manager` 动作与输入；E3 注册表变量；E4 草稿行归属与创作策略下 rc.1 / rc.2 全部启用行差异的逐项判定清单（rc.2 新包各一条）。E2–E4 注册表指向回环桩，记录域外请求数 0。
  - E5 每种策略的内置工具名；Team 模式的四个任务板工具名——不能经 ACP 开启即走失败分支（不进 `builtinNames`，#24 注记保留，写明原因）。
  - E6 `synth-data`、`dup-mcp-name` 与一个 `streamable-http` 行（9.6a 的 `synth-data-http` 或 `.tmp/p047/` 最小夹具）的 MCP 行形状；rc.2 是否接受裸 `http`；数据行停用与同名会话挂载。
  - E7 PX-E12 启动读取清单（覆盖 `dsh-mcp-manager`、`dsh-terminal-panel`、`dsh-computer-use` / `dsh-cua*`、`dsh-tool-office`）；profile 布局（`profileDir`、只读条目）；`--dump-config` 不求值 `!!js`（或引用入库金丝雀）；`PACK_SHAPE` 与组合包标记键相同；`server/discover` → `initialize` 回退与恢复挂载集合。
  - 结论：创作（支持 / 不支持及原因）、`mcpRows`（形状 / 不支持）、工具名常量、布局与打包形状是否沿用 rc.1。
- [ ] T003 验证工具通用化（独立的只含工具的提交，无版本相关内容，先于升级合入，不计入 NFR-UPG-001；设计第 6 节；验证：见下）
  - 先写测试：`runtime-images.test.ts`——有创作段的版本最后的 `personal` ENV 声明 `CREATOR_SKILLS_DIR` / `CREATOR_SKILLS` 且等于方言；无创作段则都不声明（rc.1 先红）。
  - rc.1 Dockerfile 最后的 `personal` ENV 加两项声明；`check.ts`：`--version`、按镜像 `CREATOR_SKILLS` 比较且缺失即失败（去掉回退）、无 `PACK_SHAPE` 时断言 `authoring-pack` → `sandbox-unavailable`、`AUTHORING_ENV` 为空（注册表变量被拒）、不声明 `CREATOR_SKILLS`；可选：内核入口一律取自镜像 `ALLOWED_ENTRIES`（L6）。
  - `tools/kernel-upgrade-check/src/cli.ts` 第 28 行取候选版本自己的 `pnpm-workspace.yaml`；`tools/docs-gate/src/dsh-internals.ts` 的 `DIALECT_ONLY_TERMS` 加 `dsh-doc`。
  - 验证：`pnpm vitest run --project unit packages/kernel-dsh tools/docs-gate`；`grep -nE '0\.2\.2|dsh-doc|agent-experience|cordis-|editing-cordis' apps/runtime-host/image/check.ts` 为空；`pnpm runtime-personal:image:check`（rc.1，42/42）；`pnpm runtime-personal:image:check --version 0.2.2-rc.2` 以**当前** rc.2 Dockerfile（无创作分支）通过；`pnpm docs:check`。
  - 提交说明写明：与 DSH 版本无关，不改运行路径，不计入 NFR-UPG-001 的测量。
- [ ] T004 测试先行：按 T002 结论改写方言单测期望（先红；验证：`pnpm vitest run --project unit packages/kernel-dsh` 失败于预期处）
  - `authoring-capability.test.ts`：rc.2 的 `authoringComposition` 与 `authoring` 段按结论（真：段存在、`creatorSkills` 为 `['dsh-doc']`、`parseInstallTarget` 存在；假：保持现状并在测试注释写原因）。
  - `data-rows.test.ts`：`REQ-DP-009 rc.2 在契约测试通过前没有 mcpServersOf（不接受数据入库与挂载）` 按 E6 结论改写（保留 REQ 编号）；新增 `REQ-DP-009 rc.1 与 rc.2 的 mcpRows 相同（除非有实测记录的差异）`。
  - `dialects.test.ts`：新增 `REQ-KER-006 rc.2 的内置工具名为 rc.2 自己实测的常量`（Team 工具名按 E5 分支：在个人策略中出现，或明确不出现）。
  - `runtime-images.test.ts`：rc.2 的 `PACK_SHAPE` / `AUTHORING_ENV` / `CREATOR_SKILLS` / `CREATOR_SKILLS_DIR` 等于方言（创作为真时）。
- [ ] T005 方言实现（`packages/kernel-dsh/src/dialects/v0_2_2_rc2.ts`；REQ-PLG-005、REQ-KER-006、REQ-DP-009；验证：T004 的单测转绿）
  - 按设计第 4 节覆盖 `capabilities`、`authoring`、`profilePreparation.mcpRows`、`tools.builtinNames`；注释改写。
  - `pnpm kernel:base-rows 0.2.2-rc.2 --bin .data/kernel-check/0.2.2-rc.2/node_modules/@deepseek-ai/dsh/lib/bin.js` 重新生成 `base-rows-v0_2_2_rc2.ts`（有创作段时多 `authoring` 策略）。
  - `git diff --stat -- packages/core apps` 为空。
- [ ] T006 rc.2 运行时目录（`runtime/dsh-0.2.2-rc.2/Dockerfile`；设计第 5 节；REQ-KER-008；验证：`runtime-images.test.ts` 全绿）
  - 创作为真：Creator skill 复制与 `dsh-doc/SKILL.md` 检查、`pack-draft.ts` 与 `archive-build.ts`、最后 `personal` ENV 的 `PACK_SHAPE`、`AUTHORING_ENV`、`CREATOR_SKILLS_DIR`、`CREATOR_SKILLS`；为假：不改。
- [ ] T007 `pnpm kernel:check 0.2.2-rc.2`（AC2、AC3、AC4、AC7，REQ-KER-006 / 007；验证：报告契约全部通过、创作行如结论）
  - 失败即拒绝分支：创作用例不过、或 E1 功能结论不成立 → 回退为 `authoringComposition: false`、`authoring: undefined`（T004 期望同步回退），Dockerfile 回退 T006；`mcp-servers` / `data-mounts` 不过 → `mcpRows: undefined`。原因写入"实测"与报告。
  - 更新 `support-matrix.json` 的 `checkedAt`；`pnpm test:contract`（rc.1）通过。
- [ ] T008 构建 rc.2 个人镜像并运行镜像检查（AC5，REQ-KER-008；验证：`pnpm runtime-personal:image:check --version 0.2.2-rc.2` 全部通过；记录实际下载量，> 1 GB 即中止询问；之后复核磁盘余量）
  - 个人宿主、入库宿主（扫描 / 漏洞 / 参考 / 读文件沙箱、金丝雀）、批准构建、非生产宿主（创作为真：打包与草稿试用；为假：M1 的三项断言）。
  - 再跑一次 rc.1（`--no-build`）确认 42/42。
  - 若需修 `check.ts`：另起只含工具的提交，不放进本任务的提交。
- [ ] T009 夹具参考行（AC6，REQ-PLG-001；单独提交，除非协调者已把 `manifest.json` 加入 `dsh-upgrade.md` 允许清单；验证：`pnpm plugin-fixtures:build --check`）
  - `PLUGIN_FIXTURES_IMAGE_0_2_2_rc_2=guling-dsh-runtime-personal:0.2.2-rc.2-check pnpm plugin-fixtures:build --write`（含已合入的 `synth-data-http`）；核对 rc.1 行逐字节不变、rc.2 的 `prepareFails` 只在 `engines-mismatch`。
- [ ] T010 创作参考行回填演练（AC9，REQ-PLG-005；设计第 8 节；验证：查询前 4 行、处理后租户与平台均 0 行）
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
