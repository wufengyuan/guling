---
status: approved (autonomous, 2026-11-13)
related: [ADR-0002, ADR-0004, ADR-0014, REQ-KER-006, REQ-KER-007, REQ-KER-008, NFR-UPG-001, NFR-UPG-002, NFR-UPG-003]
---

# DSH 升级手册

古灵把 DSH 当作锁定版本的外部内核（ADR-0002）。升级只允许改动：`packages/kernel-dsh/src/dialects/`、`packages/kernel-dsh/support-matrix.json`、`packages/kernel-dsh/test/`（方言单测的期望；规格 047）、`runtime/dsh-<版本>/`、`docs/`；夹具参考行 `e2e/fixtures/dsh-plugins/manifest.json` 与验证工具的通用化各自单独提交（规格 047 L2、内核审查 M2）。`packages/core` 与 `apps/*` 必须零改动（NFR-UPG-001）。

## 1 发现新版本

- CI 工作流 `kernel-watch` 每天运行 `pnpm kernel:watch`，对比 npm 的 `latest` / `next` 与支持矩阵；有新版本即对其运行 `pnpm kernel:check` 并上传报告。
- 本地手动：`pnpm kernel:watch`。

## 2 运行升级检查

```bash
pnpm kernel:check <版本>
```

它会：在 `.data/kernel-check/<版本>` 安装候选版本（遵守供应链策略）→ 核对 `dsh --version` → 用同一套 patch 比较生产版本与候选版本的组合差异 → 在候选版本上运行契约与安全基线用例 → 写出 `docs/07-operations/kernel-check/<版本>.md`。

## 3 按结论处理

| 报告结论 | 级别 | 处理 |
|---|---|---|
| 可直接升级 | L0 | 在对应方言的 `versionRange` 加入新版本；复制 `runtime/dsh-<旧版本>` 为 `runtime/dsh-<新版本>` 并替换版本号、重新生成锁文件；支持矩阵登记；重新运行 kernel:check 确认"已在支持范围内" |
| 需补差异：新增插件行 | L1 | 读新插件的包文档判断是否引入模型可见能力。需要关闭：派生新方言，在安全层追加禁用（示例：`dialects/v0_2_2_rc2.ts`）；确认无害并有意保留：列入方言的 `reviewedRows` 并在提交说明写明理由 |
| 需补差异：禁用行在候选版本中消失 | L1 安全缺口 | 行可能改名：在候选版本组合结果中找到替代行，在新方言中禁用；**未处理前不得升级** |
| 需补差异：契约用例失败 | L1 / L2 | 按失败用例定位方言字段（方法名 → `driver`，事件 → `normalizeEvent`，patch 行 → `providerLayer` / `securityLayer`，启动参数 → `launch`）；复制方言只改差异 |
| 新能力可用（如原生按会话请求头的新形态） | L2 | 新方言声明能力；上层按 `KernelCapabilities` 选择使用 |
| 概念级变化 | L3 | 只改 kernel-dsh；如需扩展 kernel-port，先写 ADR，只增加可选能力 |

每次升级都要更新 [DSH 接触面清单](../02-architecture/kernel-surface.md)。

规格 050（插件行可加载的内核包）：每次升级另按接触面清单的「规格 050 的升级复核」一节逐项核对——以 `pnpm kernel:base-rows <版本> [--bin <dsh>]` 重新生成基础行的包、形状、行级键与安装树包名，核对允许清单与新随带的包（缺省受限，开放须改方言并经安全审查），并在候选版本上复跑 `plugin-row-packages` 与 `agent-preset-row` 契约（E1–E6）。

## 4 证明零改动

```bash
git diff --stat <升级前提交> HEAD -- packages/core apps
```

输出必须为空，并写进提交说明。

## 4.1 隔离与红队（NFR-SEC-001）

```bash
pnpm test:contract && pnpm test:isolation
pnpm stack:up && pnpm stack:smoke
```

全部通过才能进入灰度；冒烟中外网探测若为"跳过"，须在有外网的环境补跑一次。

## 5 构建运行时镜像

```bash
docker build -f runtime/dsh-<版本>/Dockerfile -t guling-dsh-runtime:<版本>-<古灵版本> .
```

镜像构建会再次核对 `dsh --version`；非 root、只读根文件系统运行。

个人 / 入库 / 非生产宿主镜像（规格 039–043；规格 047 起任一支持版本）：

```bash
pnpm runtime-personal:image:check --version <版本>   # 构建 runtime/dsh-<版本> 的 redteam 目标并在真实 runsc 上检查
PLUGIN_FIXTURES_IMAGE_<版本，. 与 - 换成 _>=guling-dsh-runtime-personal:<版本>-check pnpm plugin-fixtures:build --write
```

镜像以最后的 `personal` ENV 声明本版本的 Creator 随包 skill（`CREATOR_SKILLS_DIR`、`CREATOR_SKILLS`，等于方言 `authoring` 段，`runtime-images.test.ts` 锁定）；没有创作段的版本不声明、也没有 `PACK_SHAPE`，镜像检查改为断言启动器的实际行为（`authoring-pack` 为 `sandbox-unavailable`、注册表变量被拒）。

## 6 灰度与回滚（运行时池，步骤 2.4 起可用）

1. 支持矩阵中把新版本加入，生产版本不变；
2. 在管理控制台选择一个空间切换内核版本：新会话进入新版本实例，旧实例只服务存量会话直至排空；
3. 观察会话失败率、工具错误率、出域拦截率、评测分、P95 延迟；
4. 达标后按租户推广，并把支持矩阵的 `production` 改为新版本（compose 的 `DSH_VERSION` 随之变化）；
5. 回滚：把该空间切回旧版本，新会话立即使用旧镜像（NFR-UPG-003：≤ 5 分钟）。

## 7 已完成的演练

| 日期 | 版本 | 级别 | 结果 |
|---|---|---|---|
| 2026-11-13 | 0.2.2-rc.1 → 0.2.2-rc.2 | L1（新增 `agent-team`、`tool-agent-team` 两行） | 新增 16 行派生方言 + 运行时目录；契约 12/12；core / apps 零改动（[报告](kernel-check/0.2.2-rc.2.md)） |
| 2026-11-22 | 0.2.2-rc.2 对齐 rc.1 的能力面（规格 047，步骤 9.5a） | L1（方言 + 运行时目录 + 先行的只含工具的提交） | 先行提交 40652a7（`runtime-personal:image:check --version`、镜像声明 Creator skill、docs 门禁 `dsh-doc`）；rc.2 方言实测得到创作（Creator skill `dsh-doc`）、`mcpRows`（同 rc.1）、rc.2 自己的内置工具名（`wait_agent`，无 `interrupt_agent`；Team 工具不能经 ACP 开启）；`kernel:check 0.2.2-rc.2` 见报告；core / apps 零改动 |
