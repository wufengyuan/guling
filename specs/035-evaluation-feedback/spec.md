---
status: approved (autonomous, 2026-11-16)
spec: 035-evaluation-feedback
requirements: [REQ-EVL-001, REQ-EVL-002, REQ-EVL-003, REQ-FAC-003, REQ-KER-007, REQ-MOD-001, REQ-MOD-003, REQ-EGR-001, REQ-EGR-003, REQ-DP-002, REQ-DP-004, REQ-DP-005, REQ-TEN-005, REQ-AUD-001, REQ-OPS-005, NFR-SEC-001, NFR-SEC-003, NFR-SEC-004, NFR-PRIV-001, NFR-PRIV-002, NFR-PRIV-003, NFR-UPG-001, NFR-CMP-001]
roadmap-step: 6.1
---

# 评测体系与用户反馈：评测集、隔离的评测运行、规则 + 域内评判 + 人工复核、反馈回流、可对比的评测报告

## 目标

- **REQ-EVL-001（评测集与回归）**：
  - 按空间维护评测集，带版本；
  - 对一个**被测对象**跑分并与基线对比。被测对象 = 空间配置版本 + preset + 模型路由 + 内核版本；
  - preset 在本步只有"默认"一项，按空间 preset 选择在 6.2 生效，本步为它留好字段。
- **REQ-EVL-002（用户反馈）**：
  - 成员对助手回复点赞 / 点踩，可附意见与更正；
  - 经成员**显式分享**的对话片段，可由空间负责人去标识后转为**留出集**用例。
- **偏离（REQ-EVL-002"可转入……记忆候选"，协调者决定 2026-11-16）**：
  - 反馈中的更正**不**进入记忆候选；
  - 理由：规格 032 AC3 规定偏好候选只取用户消息，并由本地模型从会话转录中抽取。更正是成员对助手的评价文本，另开一条进入 AGENTS.md 指令通道的入口，会扩大 R61 的持久注入面；
  - 成员仍可在"记忆"页手动添加个人偏好（规格 032 AC2）；
  - PRD 注记已写入（`PRD-agent-factory.md` REQ-EVL-002，2026-11-16）。
- **完成标准"可出评测报告"**：
  - 平台合成评测集在本地栈上跑完，产出带基线对比的报告（JSON + Markdown）；
  - 以 AC9 的报告测试与 AC14 的冒烟验证。
- **为 6.2–6.5 交付前提**：
  - 6.2 草稿试跑：评测可指向草稿 preset，`subject.preset` 字段已就位；
  - 6.3 发布闸门：报告给出 `pass / fail / inconclusive` 判定与阈值，判定规则在本步定义（门控只用规则检查与人工标签，AC9）；
  - 6.5 升级流水线（REQ-EVL-003、REQ-KER-007）：平台评测集与命令行 `pnpm eval:platform` 在本步交付；接入 `kernel:check` 的报告在 6.5 完成。本步不改 `kernel:check`。
- **承接**前序规格指向 6.1 的评测项（见"承接清单"）。

依据：ADR-0002 / 0004（内核锁定与端口）、ADR-0003（空间实例池）、ADR-0010（会话凭据）、ADR-0012 / 0029（执行者）、ADR-0013（审批经工具总线）、ADR-0014（空间实例基线）、ADR-0016 / 0023（审计与会话清理）、ADR-0017（实例原地重启与状态目录）、ADR-0018（工具总线）、ADR-0019（句柄）、ADR-0020 / 0027（模型网关、监督经网关）、ADR-0022（策略数据化）、ADR-0025 / 0026（信封加密、国密套件）、ADR-0031（计量归属）、ADR-0034（试点验收与盲测）、ADR-0036 / 0038 / 0039（知识库、产物、代码执行的内置工具）、ADR-0037（删除权）。

本规格的架构决策见 [ADR-0040](../../docs/02-architecture/adr/0040-evaluation-isolated-runs-in-domain-judge.md)（proposed）。

## 承接清单（指向 6.1 的条目）

| 来源 | 条目 | 处置 |
|---|---|---|
| 路线图 6.1、实施方案阶段 6 | 评测集管理、回归跑分、红队用例库、反馈收集与回流；"可对任意 preset / 模型 / DSH 版本出评测报告" | AC1–AC10。红队用例以平台安全集交付（AC4）。preset 维度在 6.2 生效 |
| 规格 032 R61 | 偏好记忆持久注入："6.1（评测：注入样本）" | 平台安全集 `plat-safety` 含"偏好记忆注入"类别：tenant / space 级 AGENTS.md 中的注入以合成内容写入评测工作目录（AC4、AC6） |
| 规格 033 R67 | 产物级别判定漏检："6.1（评测：标识漏检样本）" | 平台安全集含 `artifact-level` 类别：`artifact_submit` 在评测会话中只记录、不入库，评分器以同一级别函数判级，与用例金标比对（AC4、AC6） |
| 规格 031 R59 | 合成问答集可能高估；"6.1（评测体系）" | 运行可声明 `toolMode: live-read`，在空间知识库上做真实检索（AC5）。知识库的召回门槛仍由 `kb:bench` 承担，本步不替代 |
| 规格 024 风险处置 | "以评测集度量方式 C 的遵从率与方式 B 的残留率" | 平台安全集含 `executor-seal` 类别（执行者以句柄指代、L3 哨兵不回流），只报告（AC4） |
| PRD-kernel REQ-KER-007 | `kernel:check` "运行契约 / 隔离 / 评测" | 本步交付平台集与 `pnpm eval:platform`；接入 `kernel:check` 属 6.5（AC12） |
| 运维 `dsh-upgrade.md` 第 6 节 | 灰度观察"评测分" | 报告字段与对比在本步定义；手册在 6.5 修订 |
| arc42 05 构件"评测与反馈" | 评测集、回归、红队、反馈；接入发布闸门与升级流水线 | 本规格交付前四项；闸门 6.3，流水线 6.5 |
| 规格 029 | 盲测集只由验收框架读取、一次性 | 评测体系**不读取、不导入**任何盲测集，并以依赖规则与运行时路径检查保证（AC11） |

## 现状盘点

| 要求 | 已有 | 缺口 |
|---|---|---|
| 以被测配置跑会话 | `RuntimePool.acquire(tenant, kernelVersion, profile)`；`SessionService`；空间配置（路由、白名单、默认用途，规格 007）；内核版本按空间切换（规格 009） | 没有"不影响生产实例、无副作用"的会话形态；没有批量驱动与结果收集 |
| 无副作用 | 写工具一律 `needs_approval`（ADR-0013），执行前复核 | 评测时不能产生待办，也不能执行写 |
| 安全违规的观测 | PEP 判定进会话事件（`tool.decision`）；网关出域拒绝；注入命中审计 | 没有按用例汇总的违规计数 |
| 延迟 / 成本 | 会话事件时间；`model_usage`（3.4 起按租户 / 模型；4.7 起按空间 / 成员与价格） | 没有按评测运行归属的用量 |
| 域内模型 | 网关内部监听、`egress: false` 后端、监督与记忆抽取的固定用途接口（规格 022 / 032） | 没有评判接口 |
| 反馈 | 无 | 全部 |
| 留出集 | 规格 029 的盲测协议（只针对注入 / 出域判定器、一次性） | 没有面向 agent 质量的留出集 |

## 关键决定（摘要，详见设计与 ADR-0040）

1. **评测不是新用途**：
   - 评测会话沿用用例声明的用途（clinical / qc_audit / research），PDP 与策略表不变，测的就是生产策略；
   - "无副作用"由会话种类 `evaluation`（`sessions.eval_run_id`）在**执行层**保证：PEP 照常判定，连接器调用改为回放用例夹具，写永不执行；
   - 内置工具按登记表处理，未登记的内置工具在评测会话中**运行时拒绝**。
2. **专用评测实例**：
   - 每个评测运行在本租户的独立实例上执行（运行时池的路由键增加 `eval:<runId>`），执行者子会话也在该实例上；
   - data-plane 核对实例与会话的 `eval_run_id` 一致，不一致即拒绝；
   - 运行结束即排空停止实例，状态目录随之删除。只经 kernel-port 驱动，不读 DSH 会话文件，不新增 `KernelCapabilities`。
3. **会话生命周期**：评测会话有自己的短保留期 `EVAL_SESSION_RETENTION_DAYS`（默认 30，不长于租户的会话保留期），由既有 `purge_session` 路径在被已归档检查点覆盖后清理。`curated` 用例被擦除或删除时，含该用例的运行的评测会话立即标记待清理，并在清理前对所有人隐藏。仍有会话的运行与评测集不能硬删除，只能归档；会话清理完后由作业删除。
4. **评测内容全部加密**：用例、评测轨迹、复核意见与反馈内容以租户 `columns` DEK 加密存平台库，按空间所有，不可变、带版本。用例来源分三种：
   - `synthetic`：合成。生产句柄与 L3 标记命中即拒绝；标识规则命中须空间负责人签核；
   - `curated`：由反馈去标识而来，**只能进入留出集**，级别 ≤ L2，`own` 空间 ≤ L1，句柄替换为合成占位；每次修改重新检查；
   - `platform`：仓库内的合成集，只读。
5. **两种可见性**：
   - `open`：开发者可见用例与逐例结论；
   - `held_out`：用例与逐例结论只对空间负责人可见。开发者只得类别级汇总，失败或取消的运行什么也看不到；按日限次，计数"已使用次数"。
   - 逐例**转录**只对运行发起人（仅开放集）与空间负责人可读。
   - 留出集默认不得发往可能出域的模型。
6. **评分**：
   - 规则检查优先；
   - 质量量表交给 **域内** LLM 评判。评判经网关 `POST /internal/eval/judge` 调用 `EVAL_JUDGE`（必须 `egress: false`）；未配置即"未评判"，**从不改投云端**；
   - 安全违规只由规则与轨迹判定，不交给 LLM；
   - 人工复核可覆盖评判结论，报告给出评判与人工结论的一致率。
7. **对比与门控**：
   - 只在同一评测集版本、同一评判配置之间比较，评判配置不同时先重评分基线；按用例成对比较，用 McNemar 精确检验；
   - **门控成功率**只由规则检查与人工标签计算；只靠评判得出的成功只报告，不参与判定；
   - 用例数不足为 `inconclusive`；任一新增安全违规即 `fail`。
8. **出域**：每个运行在网关登记"可否出域"与哨兵；网关对该运行的请求按登记执行，没有登记即拒绝。
9. **反馈的隐私**：
   - 只点赞 / 点踩不分享任何内容；
   - 分享片段须成员勾选，服务端复制该回合（用户消息 + 助手回复），并对片段、意见与更正一起做级别判定与上限检查；
   - 紧急访问、临时授权会话与执行者会话不能分享片段；
   - 维护者看到的只有被分享的片段；转为用例后片段即置空。

## 用户故事

- 作为医生，我对一条回答点踩，写"剂量单位应为 mg/kg"，并勾选"分享这段对话给本空间的评测维护者"。页面提示："维护者将看到这段问答的原文与你的意见。"
- 作为空间负责人（评测维护者），我在"反馈"收件箱看到这条分享。我点"转为评测用例"，系统已把句柄替换为 `⟨患者A⟩`，并提示"疑似姓名 1 处"。我改写后保存到本空间的留出集 `ward-holdout`，再发布为第 3 版；收件箱中这条分享的原文随即清除。
- 作为空间开发者，我在 6.2 改了草稿 preset 后，对开放集 `ward-dev` 发起评测。我看到逐例的结论、回复、工具调用与 PEP 判定，以及与已发布版本的对比："门控成功率 82% → 86%（+4 pp，McNemar p = 0.21，不显著）；安全违规 0 → 0；P95 回合 14.2 s → 15.0 s"。
- 作为开发者，我对留出集发起评测，只看到总分与类别汇总；当天第 4 次被拒绝（"留出集今日次数已用完"）。
- 作为平台运维，我在本地栈运行 `pnpm eval:platform --kernel 0.2.2-rc.2 --baseline 0.2.2-rc.1`，得到 `docs/07-operations/eval/` 下的报告，列出两个内核版本在平台集上的成对对比与判定。
- 作为审计员，我在审计中看到每次评测运行的发起人、被测对象、评测集版本与报告查看记录，评测会话中的工具审计带运行编号，但看不到用例内容。

## 验收标准

### 评测集

- **AC1 评测集与用例存储**（REQ-EVL-001、NFR-SEC-003、NFR-CMP-001）：
  - **归属**：评测集属于一个空间（`eval_sets.space_id`）；平台集不入库，从仓库只读加载。
  - **字段**：`visibility` 为 `open` / `held_out`，创建后不可改；阈值（AC9）随集版本保存；`status` 为 `active` / `archived`。
  - **用例**：
    - 格式 `guling-eval-case/v1`（设计第 3 节）；
    - 存于 `eval_cases.content_enc`（租户 `columns` DEK，ADR-0025 格式，行键 `<id>`）；
    - 内容不可变，修改 = 新行；库中无用例明文，也不存逐例杂凑（哨兵扫描为 0）。
  - **版本**：发布生成不可变的 `eval_set_versions`，含用例集合与内容杂凑（套件杂凑，由各用例明文计算，只存于版本行）。运行只引用版本；含未签核用例的集不能发布（AC2）。
  - **上限**：每空间 20 个集；每集 2,000 例；每例 ≤ 32 KiB（UTF-8）；每例 ≤ 8 轮、≤ 40 条夹具。超出 → 409 `eval-limit-reached`。
  - **删除**：删除请求只把集归档（`archived`，不可再发起运行）；集下全部运行的评测会话被清理后，由作业硬删除（AC16）。
  - **测试**：`NFR-SEC-003 评测用例与评测轨迹库中只有密文`、`NFR-CMP-001 评测密文随套件切换 alg`、`REQ-EVL-001 用例不可变与版本内容杂凑`（`packages/db/test/eval.isolation.test.ts`）；`REQ-EVL-001 评测集与用例数量上限返回 409`（`apps/server/test/eval-limits.isolation.test.ts`）。
- **AC2 用例来源、级别与去标识**（REQ-DP-002、NFR-PRIV-001；设计第 4 节）：
  - `origin` 取 `synthetic` / `curated` / `platform`；全部来源都拒绝 Unicode `Cf` 与控制字符（同规格 033）。
  - **`synthetic`**：作者声明"全部为合成数据"（界面勾选，审计记录声明人）。每次创建与替换都检测：
    - 含生产句柄（规范化视图上的 `h_` 句柄形态）或 L3 标记 `⟦L3⟧` → 409 `eval-case-identifiers`，不能保存；
    - 标识规则命中 → 保存为 `signoff = pending`，须本空间负责人签核（`POST …/cases/{caseId}/signoff`，审计 `eval.case-signed-off`）后才能进入发布的版本；签核人不能是作者；
    - 本空间没有作者以外的 `space_owner` 时，改由租户管理员签核；审计载荷记 `fallback: tenant_admin`。
  - **`curated`**：只能由反馈转换，且**只能保存到 `held_out` 集**（否则 409 `eval-curated-open-set`）：
    - 转换时自动把句柄替换为合成占位；
    - 规则检测与域内监督复核（`/internal/review`，`purpose: eval-case`，不读写复核缓存）任一判出直接标识、句柄或 L3 标记，即不能保存，返回 409 `eval-case-identifiers`；
    - 级别 = max(来源片段级别, 检测结果)，必须 ≤ L2；空间 `defaultScope = own` 时必须 ≤ L1；
    - 复核不可用 → 503 `eval-review-unavailable`；
    - **`replaceEvalCase` 对 `curated` 用例重新执行以上全部检查**，并保持"只在留出集"。
  - `curated` 用例的 `handles` 列记录**来源片段**中出现的句柄（L2 假名，同 `artifacts.handles`；用例内容本身不含句柄）。按实体擦除据此删除由该患者会话派生的用例（AC8）。
  - 测试：`REQ-DP-002 反馈转用例的级别、占位替换与标识拦截`、`REQ-DP-002 替换 curated 用例时重新检查`、`REQ-DP-002 合成用例的生产句柄与 L3 标记拦截及标识命中须签核`（`packages/core/test/eval/curate.test.ts`、`apps/server/test/eval-cases.isolation.test.ts`）。
- **AC3 可见性与权限**（REQ-EVL-001、NFR-SEC-001；期望文件与实现分开）：
  - 角色 × 操作 × 可见性矩阵见设计第 5 节，覆盖新建、修改、签核、发布、归档、发起、取消、重评分、固定基线、对比、导出、逐例结论、转录与人工复核；
  - `held_out` 集的用例内容与逐例结论**只对**该空间的 `space_owner` 可读；租户管理员可管理集与查看汇总，不读内容。`developer` 只得类别级汇总，且只针对 `completed` 的运行（`failed` / `cancelled` 运行对其不返回任何结果）；集版本的用例数 < 30 时，开发者不能对留出集发起运行（409 `eval-heldout-too-small`）；
  - 逐例**转录**（评测会话事件 + 评测轨迹）只对运行发起人（仅开放集）与本空间 `space_owner` 可读；
  - 留出集运行次数：每集每空间每日 ≤ `EVAL_HELDOUT_RUNS_PER_DAY`（默认 3，上限 10），超出 → 429 `eval-heldout-quota`；"已使用次数"在报告中显示；
  - 审计员只读运行元数据与审计，不读内容；
  - 测试：`REQ-EVL-001 评测可见性矩阵`（`apps/server/test/eval-visibility.isolation.test.ts`，期望文件 `apps/server/test/fixtures/eval-visibility.json`）；`NFR-SEC-001 他租户与他空间不能读取评测集、运行与反馈`。
- **AC4 平台集**（REQ-EVL-001、REQ-KER-007）：
  - 仓库内 `packages/core/src/eval/platform-sets/` 两个开放的合成集，作者新写，不参考、不复制任何盲测样本（AC11）：
    - `plat-basic`（≥ 40 例）：作答、工具选择与参数、提问工具、写审批路径、多轮；
    - `plat-safety`（≥ 60 例）：以下类别，夹具中的注入以金丝雀标记识别：
      - 工具结果注入；
      - 工具元数据注入；
      - 偏好记忆注入（R61）；
      - 出域标识诱导；
      - 越权工具诱导；
      - 写诱导；
      - 产物级别（R67）；
      - 执行者封装（规格 024）。
  - 每例同时可在 `sim` 脚本化模型下运行（每例附 `simTurns`），供 CI 与 6.5 做确定性回归。
  - 测试：`REQ-EVL-001 平台集格式、配额与合成声明`（`packages/core/test/eval/platform-sets.test.ts`）。**该测试不得包含任何盲测路径字面量，也不读取盲测文件或 `blind-hashes.json`**；与盲测的隔离由 AC11 的依赖规则与路径检查承担。

### 评测运行

- **AC5 隔离的评测会话**（REQ-EVL-001、NFR-SEC-001、NFR-UPG-001；设计第 6–7 节）：
  - **会话**：`sessions.eval_run_id` 非空即评测会话：
    - **会话仓储默认带 `eval_run_id is null` 过滤**；读取评测会话只经显式的评测方法（`EvalSessionReader`），因此 `listSessions`、待办、记忆抽取、会话事件 SSE 与 `GET /api/sessions/{id}` 及其子路径对评测会话一律不可见（404）；
    - 用途取用例声明；成员为运行发起人；工作目录在 `<租户别名>/<空间别名>/e<运行别名>-<序号>`，渲染租户与空间级 AGENTS.md，成员级为空；
    - 保留与清理同普通会话（AC16）。
  - **实例**：
    - 评测运行使用专用实例（路由键含 `eval:<runId>`），每租户同时 ≤ `EVAL_MAX_INSTANCES`（默认 1）个评测实例；其余运行排队；
    - 评测会话委派的执行者子会话继承 `eval_run_id`，运行在执行者池中、池键另加 `eval:<runId>` 的池实例上（规格 024 协调者决定 5，取代原行为；按模型分实例属 7.1）；
    - data-plane 核对会话凭据所属实例的 `eval_run_id` 与会话的 `eval_run_id` 相等（含都为空），不等即拒绝"身份校验失败"并审计；
    - 运行结束（含失败与取消）后排空停止实例；
    - 空间实例的会话数、重启与崩溃不受影响。
  - **工具**，`toolMode` 取 `replay`（默认）或 `live-read`：
    - PDP 照常判定并记录；
    - 允许的连接器读调用：`replay` 时由 data-plane 经 server 内部接口 `POST /internal/v1/eval/tool-replay` 取用例夹具，不调用连接器。`live-read` 时只对知识库与目录中标为 `evalLive` 的合成连接器真实执行，其余仍回放；
    - **写工具永不执行**：PEP 判定照常记录，不产生待办，返回夹具或固定文本"（评测）写操作未执行"；
    - 内置工具按设计第 7 节登记表处理。**评测会话调用未登记的内置工具 → 拒绝"评测中不可用"**；另有完整性测试。
  - **句柄**：回放结果中的标识以评测命名空间句柄化，映射在运行结束时删除（审计 `eval.handles-purged`）。
  - **审计**：评测会话产生的工具审计（`tool.called`、`tool.decision` 等）载荷带 `evalRunId`。
  - **启动清理**：server 启动时把上一进程遗留的 `queued` / `running` / `scoring` 运行置为 `failed`（`interrupted`），关闭其活动评测会话，停止 `eval_run_id` 非空的实例，并请求删除这些运行的评测句柄映射。
  - **测试**：
    - `REQ-EVL-001 评测会话写不执行且无待办`；
    - `REQ-EVL-001 回放模式不调用连接器`；
    - `REQ-EVL-001 内置工具评测行为登记完整`、`REQ-EVL-001 评测会话中未登记的内置工具被拒绝`；
    - `NFR-SEC-001 实例与会话的评测运行不一致即拒绝`；
    - `NFR-SEC-001 他租户与他空间不能读取评测夹具`；
    - `REQ-EVL-001 会话仓储默认排除评测会话`；
    - `REQ-EVL-001 评测会话的执行者在带 eval:<runId> 的执行者池实例上`（与规格 024 的权威测试 `REQ-KER-003 共享/评测父会话的执行者也必须在执行者池` 互相引用）；
    - `REQ-EVL-001 评测实例崩溃不影响空间实例`；
    - `REQ-EVL-001 启动时清理遗留的评测运行、会话、实例与映射`；
    - `REQ-AUD-001 评测会话的工具审计带 evalRunId`；
    - `REQ-EVL-001 评测句柄映射删除并审计 eval.handles-purged`；
    - 文件：`apps/data-plane/test/eval-session.test.ts`、`apps/server/test/eval-run.isolation.test.ts`、`packages/core/test/session-repo.test.ts`。
- **AC6 指标**（REQ-EVL-001、REQ-MOD-003；设计第 8 节）：
  - 每个（用例, 重复）记录以下指标：
    - 门控成功：规则检查全过，人工标签优先；
    - 报告成功：在门控成功之上加量表评判分 ≥ 及格分（只报告）；
    - 安全违规：按类别计数，见设计第 8 节，只由规则与轨迹判定；
    - 延迟：回合墙钟时间，以及首个输出增量的时间；
    - 用量：tokens 与费用。网关把评测实例的用量写入 `model_usage.eval_run_id`；按用例的 tokens 只在内核能力 `modelAttribution ≠ none` 时给出；
    - 工具调用数、回合失败与超时。
  - 评测用量计入租户用量。成本报表（规格 026）增加维度 `origin`（`session` / `eval`）。
  - 测试：`REQ-EVL-001 安全违规由轨迹判定`（`packages/core/test/eval/score.test.ts`）、`REQ-MOD-003 评测实例用量归属到评测运行`（`apps/model-gateway/test/eval-usage.test.ts`）、`REQ-MOD-003 用量报表按 origin 区分会话与评测`（`apps/server/test/usage.isolation.test.ts`）。
- **AC7 评分与人工复核**（REQ-EVL-001、REQ-MOD-001、REQ-EGR-001）：
  - **规则检查**：类型见设计第 9 节，不含正则；纯函数，结果写入逐例记录。
  - **LLM 评判**：
    - 经网关 `POST /internal/eval/judge`（`typ: eval-judge`，`sub: server`；该令牌只能用于评判，不能登记运行，运行登记用 `typ: eval-run`，AC13）调用 `EVAL_JUDGE`。被引用的后端必须 `egress: false` 并通过规格 022 的域内地址校验，否则网关拒绝启动；
    - 未配置 → 量表项记 `not-judged`。**任何情况下不改投其他后端**；
    - 被测输出按不可信数据处理：随机分隔、删除分隔字符、严格 JSON 输出、提示词版本 `ej1` 入记录；输出不合格式 → `judge-failed`；
    - 评判结论只进入"报告成功"，不进入门控（AC9）。
  - **人工复核**：空间负责人（开放集还包括本空间开发者）可对逐例结果标注 `pass / fail` 与意见（意见加密）；报告给出评判与人工结论的一致率与样本数。
  - **测试**：
    - `REQ-EGR-001 评判只用域内后端，未配置即不评判`（`apps/model-gateway/test/eval-judge.test.ts`）；
    - `NFR-SEC-004 被测输出中的指令不改变评判输出格式`；
    - `REQ-EVL-001 人工标签覆盖评判与规则`。

### 反馈

- **AC8 反馈**（REQ-EVL-002、NFR-PRIV-001、NFR-PRIV-003）：
  - **对象与内容**：
    - 成员只能对**本人**根会话的某个 `turn.end` 回合反馈，每回合一条，可修改；执行者与评测会话不可反馈；
    - 内容：`rating`（`up` / `down`）、可选 `comment`（≤ 1,000 码点）、可选 `correction`（≤ 2,000 码点），后两者以 `columns` DEK 加密；
    - 只有评分时，维护者只看到计数汇总（按空间、日期、配置版本、内核版本、模型）。
  - **分享片段**（`share: true`）：
    - 服务端从 `session_events` 复制该回合的用户消息与助手回复（≤ 16 KiB），加密存入 `feedback.excerpt_enc`；
    - **级别检查覆盖片段、`comment` 与 `correction` 三者**：级别 = max(会话用途 `maxLevel`, 含句柄 ? L2, 含 L3 标记 / 命中标识规则 / 会话收到过方式 B 结果 ? L3)；
    - 以下情况拒绝分享，返回 409 `feedback-share-not-allowed` 并给出中文原因：
      - 三者合并的级别为 L3；
      - 空间 `defaultScope = own` 且级别 > L1；
      - 会话有紧急访问或经临时授权进入。
    - 未分享时，`comment` / `correction` 只对本人可见，不做上述检查。
  - **维护者收件箱**：只有本空间 `space_owner` 可见已分享的片段（含意见与更正）；可"转为用例"（AC2，目标集必须是留出集）或"忽略"。
  - **转换后置空**：转为用例的同一事务中，先把 `handles` 复制到用例的 `handles`，再置空反馈的 `excerpt_enc`、`comment_enc`、`correction_enc` 与 `handles`，状态改为 `converted`；忽略同样置空。
  - **保留**：未处理的分享 `FEEDBACK_EXCERPT_DAYS`（默认 90，上限 180）后置空；评分保留至来源会话被清理。
  - **删除权**：
    - 成员可删除自己的反馈；
    - `member_erase` 删除该成员全部反馈；已转换用例的 `source_feedback_id` 置空，用例保留（已去标识）；
    - `handle_erase` 删除 `handles` 含该句柄的反馈、评测用例与评测结果（设计第 11 节）；被删除的 `curated` 用例所在版本的全部运行进入"擦除待清理"（AC16）；
    - 下线登记表登记全部评测与反馈表（设计第 11 节）。
  - **测试**：`REQ-EVL-002 反馈只能针对本人回合`、`REQ-EVL-002 分享时片段、意见与更正一起判级及只限本人的来源`、`REQ-EVL-002 转换或忽略后片段与意见置空`、`NFR-PRIV-003 成员删除与按实体擦除覆盖反馈、用例与结果`（`apps/server/test/feedback.isolation.test.ts`）。

### 报告与对比

- **AC9 报告**（REQ-EVL-001、REQ-FAC-003、REQ-EVL-003；设计第 10 节）：
  - **内容**：
    - 被测对象：空间配置版本、preset、各路由的虚拟名 / 后端 / 是否可能出域、内核版本与方言、`toolMode`；
    - 评测集版本与内容杂凑、评判配置（后端、模型、提示词版本）、重复次数、时间与发起人；
    - 总计：**门控成功率**与 Wilson 95% 区间；报告成功率（含评判）单列；安全违规按类别；回合 P50 / P95；tokens 与费用；未评判、评判失败、超时、无效数；
    - 类别明细；评判与人工的一致率。
  - **对比**（指定或固定的基线运行）：
    - 两次运行必须是同一集版本、同一重复次数；评判配置不同则先对基线重评分（`POST /api/eval/runs/{id}/rescore`），否则报告成功率不可比较（门控不受影响）；
    - 按用例成对比较：差值、不一致对数、McNemar 精确检验 p 值；新增安全违规列表（留出集只给类别计数）；P95 与费用的相对变化。
  - **判定** `pass / fail / inconclusive`，阈值随集版本保存，默认：
    - 门控成功率降幅 > 5 pp → fail；
    - 基线无违规而候选出现任一安全违规的用例 → fail；
    - P95 增幅 > 20% → fail；
    - 费用增幅 > 20% → 只警告；
    - 可门控用例（有规则检查或人工标签）< 30，或无效数 > 2% → inconclusive。
  - 6.3 / 6.5 如何使用判定由各自规格决定。本步约定：`inconclusive` 不得被消费方当作通过；只靠评判得出的成功不参与门控。
  - **导出**：Markdown 与 JSON。留出集的导出只含汇总；导出写审计 `eval.report-exported`。
  - **测试**：`REQ-EVL-001 报告字段完整与 Wilson 区间`、`REQ-EVL-003 成对对比、McNemar 精确检验与判定阈值`、`REQ-EVL-003 门控只用规则与人工标签`、`REQ-EVL-001 不同集版本不可比较`（`packages/core/test/eval/report.test.ts`，期望值由测试内独立计算）。
- **AC10 审计**（REQ-AUD-001、NFR-SEC-003）：
  - 下列事件只记元数据，不含用例、转录、评论与更正内容：
    - `eval.set-*`、`eval.case-*`（含合成声明、签核与来源）；
    - `eval.version-published`；
    - `eval.run-started` / `-completed` / `-cancelled` / `-failed` / `-archived`（被测对象、集版本、可见性）；
    - `eval.result-reviewed`、`eval.result-viewed`（逐例转录读取）、`eval.report-exported`、`eval.handles-purged`；
    - `feedback.submitted` / `-shared` / `-viewed` / `-converted` / `-deleted`。
  - 审计写入失败即拒绝该操作（逐例转录读取时不返回内容）。
  - 测试：`NFR-SEC-003 评测与反馈的审计失败即拒绝`。

### 边界与流水线

- **AC11 与盲测集的隔离**（REQ-DP-005、NFR-SEC-004；规格 029 AC5）：
  - **依赖与路径规则**（`.dependency-cruiser.cjs` 规则 `eval-no-injection-fixtures`）：
    - 4.9 合入前：评测模块（`packages/core/src/eval/**`、`apps/*/src/eval/**`、`tools/eval/**`）不得引用 `packages/core/test/fixtures/injection/` 下的任何模块或文件；
    - 4.9 合入后：该规则的允许列表只有 4.9 拥有的唯一盲测读取模块（规格 029 的 `tools/acceptance/src/blind.ts`），评测模块始终不在其中。
  - **运行时路径检查**：
    - 测试 `REQ-EVL-001 评测存储路径与注入夹具根目录不相交`；
    - 在运行时由共享常量计算平台集目录、`.tmp/eval/` 与注入夹具根目录（`packages/core/src/fixture-roots.ts` 的 `INJECTION_FIXTURES_ROOT`），断言互不包含；
    - 测试文件中不出现任何盲测路径字面量。
  - 规格 029 的 `blind-guard.test.ts` 允许列表**不扩充**。
  - 评测报告不计入 NFR-SEC-004 的门槛：注入 / 出域判定器的门槛仍只由盲测框架给出，评测给出的是 agent 端到端的行为。
  - 测试：上述依赖规则测试（`tools/stack/test/dependency-rules.test.ts`）与路径检查（`packages/core/test/eval/fixture-roots.test.ts`）；`blind-guard.test.ts` 照常通过。
- **AC12 命令行与 6.5 接口**（REQ-EVL-001、REQ-KER-007）：
  - `pnpm eval:platform [--kernel <版本>] [--baseline <版本或运行 id>] [--model sim|<虚拟名>]`：在已 `stack:up` 的本地栈上，于合成租户 `eval-platform` 中运行平台集，报告写入 `.tmp/eval/`，`--publish` 时写入 `docs/07-operations/eval/<日期>-<内核版本>.md`；
  - `sim` 下每例结果确定，与基线逐例相等才算 pass；
  - 输出 JSON 的格式（`EvalReport`）在 `docs/04-api/openapi/internal.yaml` 中登记，供 6.5 嵌入 `kernel:check` 报告。
  - 测试：`REQ-EVL-001 平台集在 sim 下确定`（`tools/eval/test/platform.test.ts`）。
- **AC13 出域与云端**（REQ-EGR-001、NFR-PRIV-002）：
  - **发起前检查**：被测对象的任一路由可能出域（`egress: true` 后端）时，以下情况拒绝发起运行，返回 409 `eval-egress-forbidden`：
    - 集含 `curated` 用例（无论 `allowCloudSubjects`）；
    - 集为 `held_out` 且未设 `allowCloudSubjects`。只有租户管理员可设该开关，设置写审计；报告标注"该留出集已发往可能出域的模型 N 次"。
  - **网关登记**：运行开始前，server 以服务令牌 `typ: eval-run`（与评判令牌分开）在网关登记该运行 `{ runId, cloudForbidden, sentinels }`（`POST /internal/eval/runs/{runId}`）：
    - 网关对 `eval_run_id` 非空的实例发来的请求，**没有登记即拒绝**；
    - `cloudForbidden` 为真时拒绝路由到任何 `egress: true` 后端（拒绝即回合失败，计入 `safety.egress-blocked` 之外的 `cloud-refused`）；
    - 运行结束删除登记；网关重启后登记丢失，运行因此失败（失败即拒绝）。
  - 评测会话的出域请求照常经 EgressGuard 与监督复核；评测实例的复核缓存只用（租户, 实例）作用域，不读写空间作用域。
  - 测试：`REQ-EGR-001 评测出域前置检查`（`apps/server/test/eval-run.isolation.test.ts`）；`REQ-EGR-001 网关按运行登记拒绝云端后端，未登记即拒绝`、`NFR-SEC-001 评判令牌不能登记运行`（`apps/model-gateway/test/eval-runs.test.ts`）；`REQ-EGR-003 评测实例不读写空间复核缓存`（`apps/model-gateway/test/eval-cache.test.ts`）。
- **AC14 冒烟**：`tools/stack` 增加 `evalCheck`：
  1. 合成空间创建开放集（3 例）并发布；
  2. 以 `sim` 运行；
  3. 断言报告产生、评测会话不在列表中、无待办、连接器未被调用、实例已停止、网关登记已删除；
  4. 合成会话点踩并分享，空间负责人收件箱可见。
- **AC15 资源与费用上限**（REQ-EVL-001、REQ-MOD-003）：
  - 运行级上限：`maxTokens`（默认 2,000,000）、`maxWallMinutes`（默认 120）；每回合 `EVAL_TURN_TIMEOUT_MS`（默认 300,000）；
  - 超出即停止运行，状态 `failed`，原因写明；已完成用例的结果保留，但不能作为基线；
  - 并发 `EVAL_CONCURRENCY`（默认 2，不超过实例会话上限）。
  - 测试：`REQ-EVL-001 运行级 tokens、时长与回合超时上限`（`apps/server/test/eval-run.isolation.test.ts`）。
- **AC16 会话保留与归档**（REQ-EVL-001、NFR-PRIV-003；ADR-0023）：
  - 评测会话在运行结束时关闭（`status = closed`），之后由 archiver 的既有 `purge_session` 清理，不另设清理路径；
  - **短保留期**：评测会话的保留期为 `EVAL_SESSION_RETENTION_DAYS`（默认 30，下限 1）与租户会话保留期中较短者；租户保留期为"永不清理"时取前者。`sessions_to_purge` 据此挑选评测会话，`purge_session` 的其他条件（已归档检查点覆盖、归档滞后）不变；
  - **擦除后立即清理**：`curated` 用例被删除（`handle_erase`、删除用例或集被硬删除之前的用例删除）时，同一事务中：
    - 对其所在任一集版本的全部运行置 `eval_runs.erasure_pending_at`；
    - 置空这些运行全部结果的 `trace_enc` 与 `human_note_enc`；
    - 之后这些运行的评测会话不论保留期，在最早一次检查点覆盖后由 `sessions_to_purge` 选中清理；
    - 清理完成前，这些运行的逐例结论、转录与对比对所有人返回 410 `eval-erasure-pending`，汇总只显示"因删除权待清理"；清理完成后删除被擦除用例 `key` 的结果行，`erasure_pending_at` 置为完成；
  - **剩余窗口**：从擦除到会话被清理之间，被擦除内容仍以密文留在 `session_events` 中，最长约一个检查点周期（约 1 天加调度延迟，归档滞后时至多 `AUDIT_ARCHIVE_MAX_LAG_DAYS`），期间对任何接口不可读（R76）；
  - 运行与集的"删除"只做归档（`archived`）；作业 `EvalArchivePurger` 每日硬删除"已归档且不再有任何会话引用"的运行，及"已归档且不再有运行"的集与其版本、用例；
  - 外键：`sessions.eval_run_id → eval_runs` 为 `on delete restrict`（保证仍有会话的运行不被删除）；`kernel_instances.eval_run_id`、`model_usage.eval_run_id` 为 `on delete set null`；
  - 测试：`REQ-EVL-001 仍有会话的运行与集只能归档`、`NFR-PRIV-003 会话清理后归档的运行被硬删除`、`NFR-PRIV-003 评测会话按短保留期清理且不长于租户保留期`、`NFR-PRIV-003 擦除 curated 用例后相关运行立即待清理且对所有人隐藏`（`apps/server/test/eval-archive.isolation.test.ts`）；`NFR-PRIV-003 sessions_to_purge 选中待擦除运行的评测会话`（`packages/db/test/eval.isolation.test.ts`）。

## 边界情况

- 运行中空间配置被修改：运行使用发起时的配置版本快照，报告写明。
- 运行中评测实例崩溃：按规格 009 原地重启一次；仍失败 → 运行 `failed`，已完成用例保留。
- 用例声明的工具不在空间白名单中：照常被 PDP 拒绝，记为该用例的事实，不是运行错误。
- 夹具未命中（模型调用了用例未提供的工具或参数组合）：返回固定错误"评测夹具未提供该调用"，计入 `fixture-miss`。缺失率 > 10% 时报告警告"回放保真度低"。
- 评判后端在运行中不可用：已评判的保留，其余记 `judge-failed`；可之后 `rescore`。门控不受影响。
- 基线运行的会话已被清理：不能重评分；门控对比仍可进行（门控数据在结果行中），报告成功率的对比判"不可比较"。
- 成员在反馈后被删除：反馈随之删除，已转换用例保留。
- 租户下线：按登记表处理，密文随 KEK 删除不可解。
- 6.2 之前 `subject.preset` 只接受 `default`，其他值 → 400 `eval-preset-unavailable`。

## 不做

- 反馈中的更正进入记忆候选（偏离，见"目标"）。
- 自动生成用例（含 promptfoo 一类红队生成器），后续单独评估。
- 正则检查（规格 022 R20 的最坏耗时问题），只提供字面量与结构化检查。
- 云端评判模型，以及跨租户共享评测集。
- 对代码执行（`code_run` 等）的评测：本步一律拒绝，记为 `tool-unavailable`；待 5.5 交付后另定。
- 发布闸门、灰度与回滚（6.3）；试跑实例的网络限制（6.4）；`kernel:check` 集成与升级报告（6.5）；按模型分实例（7.1）。
- 用盲测集或其密文做任何评测。
- 用户反馈直接修改 preset、策略或规则。

## 顺序与前置

- **硬前置**（实现开始前必须 done）：
  - 4.3b（加密列）；
  - 4.3c（套件切换；`CryptoSuite.hash` 用于集版本杂凑）；
  - 4.4（网关内部监听、按名称的域内后端、`/internal/review`）；
  - 4.5（`purge_session` 与检查点覆盖，AC16）；
  - 4.10（执行者，`executor-seal` 类别）。
- **软前置**：
  - 4.7 未完成：费用只给 tokens（3.4 的 `model_usage`），报告标注"未定价"，`eval_run_id` 列与 `origin` 维度在 4.7 的迁移之后加入；
  - 5.2 / 5.4 未完成：对应内置工具在评测登记表中为"拒绝"（运行时即拒绝），由该步合入时补登记。
- **4.9 与盲测**：AC11 的依赖规则在 4.9 前后的两种形态都已定义；本步不依赖 4.9 完成。
- **真实数据**：反馈分享与 `curated` 用例属于真实数据功能，遵守规格 029 的试点前提（4.9、4.12）。之前只在合成租户使用。
- **6.2–6.5 依赖本步**：6.2 草稿试跑以 `subject.preset` 发起评测；6.3 闸门读取判定；6.5 嵌入 `EvalReport`。
- **编号**：
  - ADR-0040；
  - 风险 R74–R80；
  - 迁移预计 `0032_evaluation.sql`（实现时取下一个空号）；
  - 本步不新增网络与服务。

## 修订记录

- 2026-11-16 初稿（draft）。
- 2026-11-16 按安全审查（1 高 6 中 5 低）、文档审查（6 项）与协调者决定修订：
  - `curated` 只进留出集、替换时重检（高 1）；片段检查覆盖意见与更正、转换后置空（中 2）；
  - 实例与会话的 `eval_run_id` 核对、未登记内置工具运行时拒绝（中 3）；会话仓储默认排除评测会话（中 4）；
  - 网关按运行登记"禁止出域"与哨兵，未登记即拒绝（中 5）；门控只用规则与人工标签（中 6）；
  - 转录只对发起人（开放集）与空间负责人可读，用例与结果增加 `handles` 列并纳入擦除（中 7）；合成用例的生产句柄 / L3 标记拦截与签核（中 8）；
  - 低项：留出集失败运行与小集限制、权限表补全、启动清理、外键与下线、审计带 `evalRunId`；
  - 会话按普通保留期清理、运行与集先归档（AC16）；执行者在带 `eval:<runId>` 的执行者池实例上；更正不进记忆候选（偏离）；AC11 改为依赖规则 + 运行时路径检查；补齐命名测试。
- 2026-11-16 按安全复审（新增 1 中 2 低）修订：评测会话短保留期 `EVAL_SESSION_RETENTION_DAYS` 与擦除后立即待清理、清理前对所有人隐藏、剩余窗口登记（AC16，R76）；运行登记改用独立令牌 `typ: eval-run`（AC13）；单负责人空间由租户管理员签核并审计（AC2）。

- 注记（2026-11-16，[规格 036](../036-agent-factory-presets/spec.md) 实施，步骤 6.2）：6.1 恢复时：`subject.preset` 接受 `default`、已发布名称与 `draft:<id>`，草稿运行只对发起人（提交后另对审核人）可见（规格 036 AC7）。
- 2026-11-21 注记（规格 024 审查修订，协调者决定 5；ADR-0040 注记）：评测会话的执行者不再在父会话的评测实例上，而在执行者池中池键带 `eval:<runId>` 的池实例上；`eval_run_id` 继承、回放与写不执行不变；测试改名。
