---
status: approved (autonomous, 2026-11-15)
spec: 031-knowledge-base
---

# 任务

（2026-11-15 按安全与文档审查修订：T006、T007、T008、T009、T012 增补，见设计修订记录。）

前置与顺序（规格"顺序与前置"）：

- 本规格、设计与 ADR-0036 须先批准；T001 是参数冻结（T002 的默认值）与正式测量（T010）的闸门。
- **T001–T003** 不依赖阶段 4 剩余步骤与 5.1（不碰密钥、数据库、OpenBao 与 compose 主配置），批准后即可开始。
- **T004–T008** 只在 5.1（规格 030）完成后开始；迁移编号取 0027 之后的下一个空闲编号（预计 `0028`）。T006 另以 4.4（规格 022）合入为硬前置。
- **T009** 只在 4.10（规格 024）合入后进行；此前 `kb_search` 只服务根会话，L3 片段一律过滤。
- **T011** 的 chart 部分只在 4.6（规格 025）合入后进行；4.7（规格 026）已合入则 T008 同时登记遥测。
- 每项任务先写失败的测试，再实现；测试名以需求编号开头。草稿与实测脚本只放 `.tmp/s031/`；测试与基准只用合成数据；模型下载合计超过 3 GB 即停止并请用户决定。

- [ ] T001 实测（设计第 11 节 E1–E6）：嵌入模型（`bge-m3` 与对照）、重排后端（llama.cpp `--reranking` 或 TEI）、生成模型的引用稳定性、字二元组与 `Intl.Segmenter`、10k / 50k 片段分片的内存与耗时、compose 到宿主推理服务的连通。结论写回设计第 7、8、11 节的待定值（`KB_EMBEDDER`、`KB_RERANKER`、分词方式、向量内存表示、`KB_INDEX_MAX_BYTES`、`KB_SHARD_MAX_CHUNKS`、data-plane `mem_limit` 增量）。
  - REQ-MOD-004、REQ-KB-003。验证：实测记录写入进展日志；下载量在预算内（否则停止）。
- [ ] T002 `packages/core/src/kb/` 纯函数（先写测试）：`tokenize.ts`、`bm25.ts`、`vectors.ts`、`fusion.ts`、`index-blob.ts`（构建与校验，含标记字符复核）、`shard.ts`（位图过滤、增量增删、内存估算）、`search.ts`（过滤 → 两路 → RRF → 重排 → 截断与降级）、`provenance.ts`、`metrics.ts`。
  - 测试：`packages/core/test/kb/{tokenize,bm25,vectors,fusion,index-blob,shard,search,provenance,metrics}.test.ts`（含出处属性测试、"被过滤片段不影响排序与统计"、级别与 L3 资格过滤）。
  - REQ-KB-002、REQ-KB-003、REQ-DP-002。验证：`pnpm test`。
- [ ] T003 问答基准生成器与打分（`services/doc-parser/benchmark/kb/`、`tools/kb-bench` 的 `--set qa-main | qa-holdout`）：生成器（事实句、干扰文档、多版本、L3 文档）、问答模板、金标定位、`thresholds.json`、报告；直连域内后端前以规格 022 的地址校验函数确认域内。
  - 测试：`tools/kb-bench/test/qa-report.test.ts`、`packages/core/test/kb/metrics.test.ts`。
  - REQ-KB-003。验证：在 `sim` 后端上完整跑通（不判门槛）；`pnpm test`。
- [ ] T004 接口与迁移（5.1 完成后）：`docs/04-api/openapi/internal.yaml`（`Guling-Supersedes`、`includeSuperseded` / `seriesId`、`reindexDocument`、`DocumentFile` 新字段、错误码）、`doc-parser.yaml`（`KbIndex`、`KbChunk`）、`model-gateway.yaml`（`kbEmbed`、`kbRerank`）、`docs/04-api/mcp/guling-tools.md`（`kb_search`）、`docs/04-api/README.md`；`pnpm gen:contracts`（不手改生成目录）。
  - `packages/db/migrations/0028_kb_index.sql`（逐列标注级别与是否加密；`kb_shards` RLS；`guling_dataplane` 列级授权与 `doc_blobs` 限制性策略；`kb_claim_next`）；`pnpm db:docs`；`docs/05-database/design.md`。
  - 先写 `packages/db/test/kb-index.isolation.test.ts`（RLS、授权矩阵、限制性策略、部分唯一索引、约束）；规格 019 授权矩阵与规格 020 加密列清单测试增加对应行。
  - REQ-KB-002、REQ-OPS-004、NFR-SEC-001。验证：`pnpm check`、`pnpm test:isolation`。
- [ ] T005 server 入库（`apps/server/src/kb-worker.ts`、仓储、版本切换、重新索引路由、规格 030 删除与完成事务中注册的 5.2 步骤；依赖规则 `kb-readers`）。
  - 测试：`apps/server/test/kb-worker.test.ts`（索引、版本、模型更换、退避与失败、审计故障注入、标记字符复核）。
  - REQ-KB-002、REQ-AUD-001、NFR-SEC-003。验证：`pnpm test`、`pnpm test:isolation`。
- [ ] T006 网关嵌入与重排接口（4.4 合入后）：`KB_EMBEDDER` / `KB_RERANKER` 启动校验（含生产 `https` + `caFile`）、失败不改投、`/internal/embed`、`/internal/rerank`、`typ: kb` 令牌与按 `sub` 的路径限制、`sim` 实现、并发与优先级。
  - 测试：`apps/model-gateway/test/kb-gateway.test.ts`（出域后端拒绝启动、生产缺 `https` / `caFile` 拒绝启动、连接时地址校验、不改投其他后端、输出校验、`typ: kb` 只在两个路径、`sub: server` 不能重排、租户不符 403、review / doc-review 令牌被拒、不记录输入）；`NFR-CMP-001 知识库网关令牌随套件签名`。
  - REQ-MOD-004、NFR-SEC-002、NFR-CMP-001。验证：`pnpm test`、`pnpm test:isolation`。
- [ ] T007 data-plane 检索（`apps/data-plane/src/kb/`：分片管理——解密前核对片段合计、全局冷加载信号量、worker 线程解析与打分、峰值内存与每租户预算份额、索引块与元数据行交叉核对；清扫器——代次不同即清除、读库失败清除全部；密钥状态不可用清除该租户分片；网关客户端；`kb_search` 内置工具与处理顺序（中和 → 复核 → L3 包裹 / 台账 / 上限 → 审计）；PDP 例外与期望表；PEP 的 L3 资格校验；`for share` 审计时复核；限流；启动自检 AC21）。
  - 测试：`apps/data-plane/test/{kb-search,kb-shards,startup}.test.ts`（含限流第 31 次、清除三种情形、加载约束、交叉核对）；`packages/core/test/tool-policy.test.ts`（`kb_search` 期望表，修改须经安全审查）；`apps/server/test/kb.isolation.test.ts`（AC8 负例 (a)、(b)，删除与并发、跨租户 / 跨空间、明文为零、第二道防线）。
  - REQ-KB-003、REQ-DP-002、REQ-DP-005、NFR-PRIV-001、NFR-PRIV-003。验证：`pnpm check`、`pnpm test:isolation`。
- [ ] T008 界面、遥测与冒烟：控制台"知识文档"页的版本与索引状态、上传新版本、重新索引；工作台引用卡片与 `[ref]` 链接；指标、告警与哨兵；`kbSearchCheck`；compose（profile `kb` 下 data-plane 内存上限与 `memswap_limit`、入口 `ulimit -c 0`、网关 `KB_EMBEDDER` / `KB_RERANKER`）。
  - 测试：`apps/workbench/test/kb-citations.test.tsx`、`apps/workbench/test/console/documents.test.tsx`、`e2e/kb-citations.spec.ts`、遥测白名单测试。
  - REQ-KB-002、REQ-KB-003、REQ-OPS-005。验证：`COMPOSE_PROFILES=kb pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`。
- [ ] T009 执行者部分（4.10 合入后）：L3 片段标记、台账、48 KiB 上限与 `markServed` 同事务；台账 `kbL3` 标志与封装只允许方式 C、知识库 L3 叶子不进入可交回值（`apps/data-plane/test/executor-seal.test.ts`）；`REQ-DP-002 交给内核的知识库 L3 片段仍带 ⟦L3⟧ 标记`；AC8 负例 (c) 与正例 (d)；期望表执行者行。
  - REQ-DP-002、REQ-KER-003。验证：`pnpm test:isolation`。
- [ ] T010 调参与冻结、留出集、正式测量：在主集上调参后提交 `services/doc-parser/benchmark/kb/config.json`（冻结）；由未参与调参的独立代理编写留出集（≥ 2 个模板、≥ 60 题），实现者测量前不阅读；正式测量 `pnpm kb:bench --set qa-main`、`--set qa-holdout`，报告写入进展日志；不达标如实记录，不得调参后重测同一留出集。
  - REQ-KB-003。验证：`pnpm kb:bench --set qa-main` 退出码 0。
- [ ] T011 chart（4.6 合入后）：data-plane 在 `kb.enabled` 时的内存上限、网关的嵌入 / 重排配置与 schema 校验；规格 029 设计追加试点前置注记（T012 一并）。
  - REQ-OPS-002。验证：chart schema 测试。
- [ ] T012 运行完成的定义中的全部检查（`pnpm check`、`pnpm test:isolation`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`、`pnpm kb:bench`）；同步设计"需要同步的文档"所列文档（arc42 05 约第 106 / 136 行与其他章节、`docs/05-database/design.md` 约第 9 行、ADR 补充段、规格 028 连接清单第 9 / 32 / 33 行与规格 020 / 021 / 022 / 024 / 026 / 029 / 030 的注记写入正文、运维、PRD 注记）；更新路线图 5.2 状态与进展日志。
