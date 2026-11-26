# 古灵（Guling）

古灵是包在 DeepSeek Harness（DSH）外面的私有化智能体平台，面向医院、企业、政务等数据必须留在本地的租户。
DSH 是第三方运行时内核：原样使用、锁定版本、随官方升级、一行不改。

## 宪章

1. **文档先行**：没有已批准的需求与设计，不写功能代码。
2. **内核隔离**：DSH 只出现在 `packages/kernel-dsh`；业务只认 `kernel-port` 类型与 `KernelCapabilities`。
3. **数据不出域**：发往域外的请求只能经出域网关；真实标识只在域内解析。
4. **拿不准就拒绝**：权限、令牌、出域、审计任一环节不确定时，结果是拒绝。
5. **简单优先**：能用已有组件解决的不新增组件；新增依赖要在设计里写明理由和被否决的更简单方案。
6. **必须验证**：每个改动声明验证方式；契约、权限、出域、审计相关改动必须有自动化测试。

## 当前工作方式：原型期（用户决定 2026-11-23，直到用户宣布进入上线期）

1. 先做用户能看到、能用的功能；安全加固与上线任务（路线图 P2–P7）一律推后，除非不做会造成真实数据泄露。
2. 围绕 2026-11-17 的产品需求（DSH 式工作台：插件侧栏、打开 / 运行插件、对话内自定义插件与市场、数据插件；管理控制台：用户 / 权限 / 数据接入）自主推进，**不做一步通知一步**；到了值得用户看的完整成果时才通知。每次通知包含：简短汇报 + 服务地址 + 演示账号 + 怎么看（不截图）+ 仍未做的事项，按 P0 / P1 / P2 分级。
3. 审查从简：只有改到权限 / 出域 / 密钥时做一次安全审查；内核边界与文档一致性审查在里程碑集中做；低风险问题记待办，不在当步修。
4. 验证从简：每步跑单元测试、冒烟与相关 e2e；完整隔离测试、镜像检查在里程碑做。**栈只在测试服务器上运行**（用户决定 2026-11-26：本机 Docker 太卡）：本机只做开发与单元 / web / 契约测试，不启动本机 Docker；每件事做完后用 `pnpm remote:redeploy` 部署到测试服务器（http://121.41.217.86:18180/），在那里验证。
5. 文档从简：规格一页即可；不改架构不写 ADR；文档同步在里程碑统一做。
6. 产品形态或交互上的选择，先给用户看方案再动手。

下面的硬规则仍然有效（只用合成数据、不提交密钥、DSH 原样不动、出域经网关）。"开始任何任务前"与"完成的定义"中的完整流程与全部检查，在原型期按以上第 3–5 条从简。

## 开始任何任务前

1. 读 [docs/README.md](docs/README.md)，按索引找到相关的 REQ、ADR、DES。
2. 进行中的工作看 [路线图](docs/06-roadmap/roadmap.md) 与 [进展日志](docs/06-roadmap/progress-log.md)。
3. 判断改动类型：
   - 新功能 / 改行为 / 改接口 / 改表 → 完整流程：`/req` →（`/adr`）→ `/spec` → `/tasks` → 测试先行 → 实现
   - 不改接口、表、对外行为的修复或重构 → 简化流程，提交说明写清原因和验证方式
4. 找不到依据的需求不要自行假设：先查文档，仍不确定就记入进展日志并选择最保守的做法。

## 硬规则（违反即不合并）

- **接口**：先改 `docs/04-api` 下的 YAML，再运行 `pnpm gen:contracts`；不得手改 `packages/contracts/src/generated`。
- **表结构**：先写 `packages/db/migrations` 下的 SQL 迁移，再运行 `pnpm db:docs`；每个新字段在迁移注释里标注数据级别（L0–L3）与是否加密。
- **多租户**：所有业务表带 `tenant_id` 并启用 RLS；查询只经仓储层，不得绕过。
- **内核**：只有 `packages/kernel-dsh` 可以引用 `@deepseek-ai/*`。其他代码按 `KernelCapabilities` 分支，不按 DSH 版本号分支；版本差异只写在 `packages/kernel-dsh/src/dialects/`。
- **不碰 DSH 内部**：古灵代码不打开、读取、写入或解析 `DSH_HOME` 下的任何文件（包括会话文件、profile 的 `package.json`、`cordis.patch.yml`、锁文件、`.credentials.yaml`），不使用 DSH 自带 Web 界面与实例 token，不修改 DSH 源码。**例外（ADR-0045）**：对一个只属于单个个人实例或创作实例、由古灵创建的 profile 目录或 `DSH_HOME`，运行时宿主可以在准备沙箱中调用 DSH 文档化的命令行 `dsh plugin --profile acp add|remove <来源>`（来源只能是内部包源中按完整性值固定的包）与 `dsh --dump-config`，由 DSH 自己写入；删除整个目录（重建、实例销毁、保留期清理、擦除、每次启动前重建 `profiles/acp`）不算读写其内容。另外（ADR-0045 2026-11-18 修订，规格 040）：启动器可以为 ADR-0045 列出的只读挂载条目创建空的挂载点占位（空文件或空目录）并以 `lstat` 核对类型，从不打开或读取其内容；工作区沙箱可以只读挂载启动器所有的 `DSH_HOME` 与 `DSH_AGENTS_HOME` 根目录，其中的古灵脚本只读取 `skills/*/SKILL.md` 的前言（名称与描述；以 `lstat` 进入、不跟随链接，只经 stdout 交出 JSON），不读其他任何文件；宿主侧从不读取。另外（ADR-0045 / ADR-0047 2026-11-18 注记，规格 041，用户决定）：（1）入库宿主可以在无任何网络的一次性入库沙箱中，对**该次入库任务新建、只在该任务的入库沙箱中挂载**的 `DSH_HOME` 与 profile，调用 `dsh plugin --profile acp add <根包>@<版本> --registry=<沙箱内回环视图> --ignore-scripts`（来源只是该候选归档中的包）与 `dsh --dump-config`；启动器对 DSH 在该任务中写出的 profile 条目只做 `lstat`（类型核对，不读内容）以便逐项只读挂载给核对沙箱；任务目录在任务结束后整体删除。（2）对个人实例某一代的准备 profile，运行时宿主可以在**没有任何网络与上游套接字、不注入任何凭据、只挂载该代准备目录**的新沙箱中，以方言给出的固定参数形状执行依赖构建命令，条件是：所列的包只能是该次准备取得、经平台管理员按（名、版本、完整性值）逐包批准的包；取得的包中有安装脚本的 ⊆ 已批准集合；**该代取得的每个包**都在公共注册表记录中且完整性值一致。命令为 pnpm 12.11.2 的按包构建许可 `pnpm rebuild <逐个列出的包名> --config.allowBuilds=<按 名@版本 列出的 JSON>`（规格 041 T001 E2 实测：只构建所列的 名@版本，未许可的有脚本包使命令失败），并以镜像检查"rebuild 只触及所列的包"锁定；不使用 `--config.dangerously-allow-all-builds`。古灵代码仍不读取构建结果，构建后由启动器以常量重写它自己拥有的文件。
- **实例安全**：**共享实例**（执行者池、评测、试跑池）不得开启本地 bash / 文件 / run_code 工具、进程内子 agent、跨会话引用、DSH 内置定时任务，也不得加载第三方插件。**个人实例与创作实例**按 ADR-0045 的能力集开启本地执行与文件工具、进程内子 agent（含 `agent-team` 行）与工作流，只在 ADR-0044 的沙箱与网络边界内运行。
- **出域**：发往域外模型的请求必须经过 `apps/model-gateway` 的 EgressGuard。
- **敏感数据**：真实患者 / 客户信息不得出现在代码、日志、测试数据、快照、AGENTS.md、提交信息中；只用合成数据。
- **失败即拒绝**：PEP、令牌、出域、审计相关逻辑不确定时返回拒绝；审计写入失败则拒绝该次操作。
- **密钥**：不提交任何密钥；本地密钥放 `deploy/compose/.env`（已忽略）或 OpenBao。

## 完成的定义

- `pnpm check` 通过（lint、依赖边界、类型检查、单元测试、文档门禁）
- 改了内核适配层：`pnpm test:contract` 通过
- 改了权限 / 出域 / 隔离相关代码：`pnpm test:isolation` 通过
- 改了用户可见流程或部署：`pnpm stack:up && pnpm stack:smoke` 通过
- 相关文档已更新；路线图步骤状态与进展日志已更新
- 跳过的检查必须在提交说明中写明原因与风险

## 文档位置

| 类型 | 位置 |
|---|---|
| 需求 | `docs/01-requirements/` |
| 架构（含 ADR、DSH 接触面清单） | `docs/02-architecture/` |
| 设计 | `docs/03-design/`、`specs/` |
| 接口 | `docs/04-api/` |
| 数据库 | `packages/db/migrations/` + `docs/05-database/` |
| 路线图与进展 | `docs/06-roadmap/` |
| 运维 / 合规 | `docs/07-operations/`、`docs/08-compliance/` |
| 模板 | `docs/templates/` |

## 常用命令

```
pnpm check            # 提交前必跑
pnpm test             # 单元测试
pnpm test:contract    # 内核契约（假内核 + 真实 DSH）
pnpm test:isolation   # 隔离与红队
pnpm docs:check       # 文档门禁
pnpm stack:up         # docker compose 启动全部服务（deploy/compose）
pnpm stack:smoke      # 冒烟验收
pnpm e2e:install      # 首次：把 Chromium 装到仓库内 .tools/ms-playwright
pnpm e2e              # 浏览器端到端（需已 stack:up）
pnpm bench:pep        # PEP 性能基准（NFR-PERF-002，需本地数据库）
BENCH_SCENARIO=data pnpm bench:pep   # 数据网关自身开销基准（规格 044 E8，需本地数据库）
pnpm bench:supervisor      # 本地监督模型的注入 / 出域标识检出与误报（规格 022 AC7）
pnpm bench:egress [--listener personal|production]   # NFR-PERF-003 出域复核并发基准（规格 022 AC11）
pnpm secrets:peer-keys model-gateway   # 写入网关对端公钥（规格 022）
pnpm secrets:data-source put <租户代码> <引用>   # 从标准输入把数据源凭据写入 OpenBao（不回显；规格 044）
pnpm secrets:data-source list <租户代码>         # 只列出该租户的数据源凭据引用（从不显示值）
pnpm secrets:lake-source put|show-version <数据源>   # 数据湖连接器各分级角色口令写入 OpenBao（标准输入，不回显；规格 027）
pnpm stack:reset      # 清空数据卷
pnpm kernel:check <版本>   # DSH 升级检查
pnpm kernel:base-rows <版本> [--bin <dsh>] [--out <文件>]   # 重新生成方言的基础行清单（规格 040）
pnpm plugin:new <名称>     # 从模板新建连接器插件（plugins/<名称>，已忽略）
pnpm plugin:try <目录> <工具> <JSON 参数>   # 本机按总线规则试调用插件工具
pnpm plugin:pack <目录>    # 检查、运行插件测试并写出 .gplugin.json 源码包
pnpm plugin-archive:pack <名@版本> --registry <地址>   # 域外：按注册表打包 DSH 插件归档并写出公共注册表记录（规格 041）
pnpm market:import <归档> --expect-sha <杂凑> --entry <JSON> --reviewer <成员 id> --server <地址> --token-file <路径>   # 平台导入（另有 registry-import）
pnpm market:vulndb import <tar> --dest <目录>   # 离线导入 Trivy 漏洞库（只接受 trivy.db 与 metadata.json）
pnpm plugin-runner:image:check   # 构建插件运行器镜像，以真实 runsc 运行镜像测试
pnpm stack:fault           # 故障注入（插件与试跑故障不影响空间实例；约 15 分钟）
pnpm runtime-personal:image:check   # 构建个人宿主镜像，以真实 runsc 运行镜像测试（规格 039）
pnpm plugin-fixtures:build --check   # 核对 DSH 插件夹具产物（--write 重新生成，含参考准备；规格 040，开发阶段）
pnpm bench:personal        # 个人实例冷启动与常驻内存基准（NFR-PERF-006，需已 stack:up；规格 039）
```

## 代码约定

- TypeScript 严格模式，Node 24 直接运行 `.ts`（只用可擦除语法：不用 enum、namespace、参数属性）；相对导入写 `.ts` 后缀。
- 领域逻辑放 `packages/core`，不依赖 Web 框架；`apps/*` 只做装配与传输；适配器只在组合根（`src/main.ts` / `src/composition.ts`）注册。
- 标识符与代码注释用英文；文档、界面文案、对用户的错误提示用中文。
- 错误使用带错误码的类型化错误；对外错误码在 OpenAPI 中登记。
- 新增依赖锁定精确版本；供应链规则见 `pnpm-workspace.yaml`。
