---
status: approved (autonomous, 2026-11-15)
spec: 030-doc-parser
---

# 任务

前置与顺序（规格"顺序与前置"）：

- 本规格、设计与 ADR-0035 须先批准；T001 是 T002–T005 的闸门。
- **T001–T005** 不依赖阶段 4 剩余步骤（不碰密钥、数据库、OpenBao 与 compose 主配置），批准后即可开始。
- **T006–T007** 只在 4.3b（规格 020）合入后开始；迁移编号取 0026 之后的下一个空闲编号（预计 `0027`）。
- **T008–T009** 只在 4.12（规格 028）合入后开始；不允许以明文先行接通。T008 中复核接口的调用方扩展在 4.4（规格 022）合入后进行；4.4 未合入时全部文档按 L3 处理（规格 AC10 第 5 项）。
- **T011** 只在 4.6（规格 025）合入后进行；compose 部分不依赖 4.6。
- 4.7（规格 026）已合入则 T010 同时登记遥测；否则由 4.7 合入时补登记。
- 每项任务先写失败的测试，再实现；测试名以需求编号开头（TypeScript 为 `describe` 名，Python 为测试方法文档字符串首行，由 `tests/run.py` 强制；见设计"验收标准 → 测试"）。草稿与实测脚本只放 `.tmp/s030/`；测试数据只用合成数据；任何下载超出设计第 3 节门限即停止并请用户决定。

- [ ] T001 实测（设计第 13 节 E1–E10），结论写回设计"待实测"与第 2、3、5 节的待定值（启动方式、TableFormer 模式、`mem_limit`、超时默认值、不可见文字范围、`RLIMIT_*`、gVisor 识别方式）。
  - 先生成 `requirements.lock` 与 `models.lock.json` 的候选版本（提交级修订、safetensors / ONNX；E9 不满足即停止），构建本机架构的 `fetch` / `runtime` 阶段，记录下载量与镜像体积（E1）；另一架构以 `docker buildx --platform` 只做 `fetch` 阶段的下载量统计。
  - REQ-KB-001、NFR-PRIV-002。验证：实测记录写入进展日志；体积与下载量在门限内（否则停止）。
- [ ] T002 解析器服务与沙箱（先写 `services/doc-parser/tests/` 中失败的测试）。
  - `server.py`（TLS 1.3 客户端证书校验以测试证书在 `.tmp` 中临时生成，不提交）、`job.py`、`zygote.py`（若 T001 选用）、`precheck.py`（本地头与中央目录交叉核对、流式实测解压、解码后匹配、`defusedxml`）、`engine.py`（`trust_remote_code=False`）、`hidden.py`、`raw.py`、`logs.py`、`batch.py`；`deploy/docker/doc-parser.Dockerfile` 四个阶段（`/opt/models` pickle 扫描在 `runtime` 阶段的构建内测试中执行）；`tests/run.py`（命名检查）；`pnpm kb:check`。
  - 测试：`test_formats.py`（AC1）、`test_offline.py`（AC2）、`test_sandbox.py`（资源上限、超时强杀、OOM 子进程、作业前清空与核对 `/work` 与 `/dev/shm`、作业后清场、`noexec`、换新、监听进程与 zygote 不可转储、zygote 登记核对、作业子进程无法连接 zygote（`socketpair` 与 `SO_PEERCRED`），AC5）、`test_precheck.py`（AC6）、`test_tls.py`（AC7 与原语清单）、`test_logs.py`（AC19）。
  - REQ-KB-001、NFR-PRIV-002、NFR-SEC-001、NFR-SEC-003、NFR-CMP-001。验证：`pnpm kb:check`。
- [ ] T003 `packages/core/src/documents/` 纯函数（先写测试）。
  - `raw-schema.ts`（以设计中的 `RawParseResult` 草案为准，含全部枚举；T006 落定 YAML 后改为引用文档 schema）、`canonical.ts`（含标记字符与同形字符中和，与规格 024 的中和函数共用定义）、`chunk.ts`、`levels.ts`（有效级别、空间下限默认值、`chunkLevel`）、`metrics.ts`、`injection.ts`（逐块调用 `inspectText` 只记规则名）。
  - 测试：`packages/core/test/documents/{raw-schema,canonical,chunk,levels,metrics,injection}.test.ts`（含 AC13 的属性测试、确定性与中和测试、AC10 / AC22 的级别测试）。
  - REQ-KB-001、REQ-KB-002、REQ-DP-002、REQ-DP-005。验证：`pnpm test`。
- [ ] T004 基准生成器、攻击集与 `pnpm kb:bench`（`tools/kb-bench`）。
  - `services/doc-parser/benchmark/`：`generate.py`（两档扫描件都含表格）、模板、`attacks/` 与 `expected.json`（规格 AC12 全部样本，含标记字符样本）、`thresholds.json`（200 dpi 扫描表格纳入门槛）；`bench` 镜像阶段；`tools/kb-bench`（生成 → 批处理解析 → TypeScript 打分 → 报告；`--set main | holdout | attacks`、`--corpus` / `--truth`）。
  - `tools/kb-bench/test/locks.test.ts`：锁文件全部带哈希、不含 AGPL 包、模型清单为提交级修订、格式只为 safetensors / ONNX、SHA-256 与许可证字段齐全；`attacks.test.ts`、`report.test.ts`。
  - REQ-KB-001、NFR-CMP-001。验证：`pnpm kb:bench --set attacks` 100% 符合预期；`pnpm test`。
- [ ] T005 调参与冻结、留出集、正式测量。
  - 在主集上调参（OCR、表格模式、阈值），提交 `services/doc-parser/config.json`（冻结）；随后由未参与调参的独立代理编写 ≥ 2 个留出集模板（AC15），实现者在测量前不阅读其内容。
  - 正式测量：`pnpm kb:bench --set main`（AC14 全部门槛）、`--set holdout`（容差 2 个百分点）、`--set attacks`；报告（语料清单 SHA-256、镜像摘要、各指标）写入进展日志。不达标时如实记录，不得调参后重测同一留出集。
  - REQ-KB-001。验证：`pnpm kb:bench` 退出码 0。
- [ ] T006 接口 YAML 与迁移（4.3b 合入后）。
  - `docs/04-api/openapi/internal.yaml` 五个操作、`DocumentFile` 等 schema 与 `SpaceConfig.minDocLevel`；新文件 `docs/04-api/openapi/doc-parser.yaml`（`RawParseResult`、`ParsedDocument` 等）；`docs/04-api/README.md`；`pnpm gen:contracts`（不手改生成目录）。
  - `packages/db/migrations/0027_doc_files.sql`（逐列标注级别与是否加密、RLS、`unique (tenant_id, id)`、复合外键、授权（data-plane 无）、`doc_claim_next`）；`pnpm db:docs`；`docs/05-database/design.md`。
  - `packages/db/test/doc-files.isolation.test.ts`（先写：RLS、授权矩阵（含 `guling_dataplane` 无权限）、复合外键、约束、`effective_level >= declared_level`、墓碑约束、领取函数只授予 `guling_app`）；规格 019 授权矩阵测试与规格 020 加密列清单测试增加对应行。
  - REQ-KB-001、REQ-OPS-004、NFR-SEC-001。验证：`pnpm docs:check`；`pnpm test:isolation`。
- [ ] T007 仓储、加密与上传 / 列表 / 删除路由（4.3b 合入后）。
  - `packages/core/src/envelope/columns.ts` 增加两行与行键 `docBlob`；`packages/db/src/documents.ts`（含配额汇总与租户行锁）；`packages/core/src/authz.ts` 四个动作；`apps/server/src/handlers/documents.ts`（在途字节、原始请求体解析器、魔数、配额、限流、排队上限、审计先行、L3 文件名隐藏）；隔离方式的启动检查与上传检查。
  - 测试（先写）：`packages/core/test/authz.test.ts`（权限矩阵）、`apps/server/test/documents.test.ts`（409 / 413 / 415 / 429 / 503 `doc-busy`、审计失败即拒绝、密钥不可用 503 且不写入、删除顺序、过期清理、审计载荷不含文件名与文本）、`apps/server/test/documents.isolation.test.ts`（跨租户 / 跨空间 404、租户管理员不能预览且看不到 L3 文件名）、`apps/server/test/doc-isolation-mode.test.ts`（生产多租户未配置隔离方式拒绝启动、`single-tenant` 拒绝其他租户）、`packages/db/test/doc-files.isolation.test.ts` 增加明文为零扫描、附加数据交换与套件切换、4.3b 擦除夹具增加两张表。
  - REQ-KB-001、REQ-OPS-004、REQ-AUD-001、NFR-SEC-001、NFR-SEC-003、NFR-CMP-001。验证：`pnpm test`；`pnpm test:isolation`。
- [ ] T008 解析器连接、监督复核、作业循环与预览（4.12 合入后；复核调用方扩展在 4.4 合入后）。
  - `pki-internal/` 的 `doc-parser` 角色与渲染；`apps/server/src/doc-worker.ts`、`DocParserClient`（经 `packages/tls`，边读边限 32 MiB、自设截止时间、枚举校验）、`DocReviewClient`（服务令牌 `typ: doc-review`，经 `CryptoSuite`）；server 公钥写入 `platform/model-gateway/peer-public-keys` 的 `serverEd25519` / `serverSm2`（`tools/stack` 引导只写不存在的字段、server 签名密钥轮换的运维命令同步更新；规格 019 的 KV 播种与运维策略增加该写入）、`per-tenant` 路由、预览路由；`apps/model-gateway` 复核接口增加调用方 `server` 与 `{ tenantId, spaceId, purpose: "document", units }` 形态（若已登记在 `model-gateway.yaml` 则先改 YAML 再 `pnpm gen:contracts`）；`documents-readers` 依赖规则（`.dependency-cruiser.cjs`）。
  - 测试（先写）：`apps/server/test/doc-worker.test.ts`（领取与按租户轮转、租约到期、退避、领取次数上限、422 不重试、响应超限中止、截止时间中止、审计失败回滚后重试、删除竞态丢弃结果、输出不合规告警、复核不可用按 L3、每租户池只接收本租户作业、复核令牌随套件签名）、`apps/model-gateway/test/review-doc.test.ts`（server 令牌、`doc-review` 令牌在其他路径被拒、令牌声明的租户与请求体不一致被拒、监督后端不在域内时拒绝、只以 server 公钥验证 `sub: server` 的令牌（数据平面公钥签的 `sub: server` 令牌被拒，反之亦然）、租户与空间核对、拒绝缺字段与他类型令牌）、`apps/server/test/doc-parser-tls.isolation.test.ts`（第 31、32 行无效客户端证书 100% 被拒）、`tools/stack/test/openbao-seed.test.ts`（引导写入 server 公钥两个字段、不覆盖已有字段）、依赖规则违规导入测试。
  - REQ-KB-001、REQ-EGR-003、NFR-SEC-007、REQ-DP-005、NFR-CMP-001。验证：`pnpm test`；`pnpm test:isolation`；`pnpm check`。
- [ ] T009 compose 接线与冒烟（4.12 合入后）。
  - `deploy/compose/docker-compose.yml`：网络 `docparse`、`doc-parser` 服务（profile `kb`；tmpfs `/work` 与 `/dev/shm` 为 `noexec,nosuid,nodev`）、server 的网络、`extra_hosts` 与环境；edge 只对上传路由放宽请求体上限；`tools/stack`：`COMPOSE_PROFILES=kb` 时构建解析器镜像与渲染证书。
  - 冒烟：`docParseCheck`（上传带哨兵的合成 PDF → 已解析 → 预览 → 删除；库中无明文）、`docParserNetworkCheck`（从解析器容器探测全部目标失败）、`containerNetworksCheck` 更新、容器配置检查（用户、只读、能力、挂载与挂载选项）；哨兵检查扩展到文档流程；`pnpm tls:capture` 覆盖第 31、32 行。
  - REQ-OPS-002、NFR-PRIV-002、NFR-SEC-007。验证：`COMPOSE_PROFILES=kb pnpm stack:up && pnpm stack:smoke`；`pnpm tls:capture`。
- [ ] T010 遥测与界面。
  - server 指标与日志字段（规格 026 白名单登记）、告警事件、规格 026"可交付、偏离"表追加解析器不导出遥测一行；管理控制台"知识文档"页、空间配置"文档级别下限"与文案。
  - 测试：`packages/telemetry` 字段白名单测试；`apps/workbench/test/console/documents.test.tsx`；`e2e/console-documents.spec.ts`（上传 → 已解析 → 预览 → 删除；失败样本的中文原因）。
  - REQ-OPS-005、REQ-KB-001。验证：`pnpm check`；`pnpm e2e`（需 `COMPOSE_PROFILES=kb pnpm stack:up`）。
- [ ] T011 chart（4.6 合入后）。
  - `deploy/helm/guling`：`kb.enabled`、Deployment（`per-tenant` 时每池一个）、固定 ClusterIP、NetworkPolicy（入站只 server、出站全拒）、`restricted`、`emptyDir` 内存卷（`noexec` 实测）、`kb.parser.isolation` 与 `runtimeClassName`；server 出站规则；schema（`profile: production` 时镜像带摘要、隔离方式必填）；Secret 例外清单增加 `guling-doc-parser-tls`。
  - REQ-OPS-002。验证：chart schema 测试；`pnpm k8s:netcheck`（解析器出站全部失败）。
- [ ] T012 运行完成的定义中的全部检查，同步"需要同步的文档"所列文档（arc42 05 / 06 / 07 / 08 / 11 / 12、ADR-0006 / 0007 / 0025 / 0027 补充与 ADR-0035 状态、ADR-0024 注记、规格 019 / 020 / 022 / 024 / 025 / 026 / 028 的修订记录、运维文档、PRD 注记），更新路线图 5.1 状态与进展日志。
  - 验证：`pnpm check`、`pnpm kb:check`、`pnpm kb:bench`、`pnpm test:isolation`、`COMPOSE_PROFILES=kb pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`、`pnpm tls:capture`（第 31、32 行）、`pnpm docs:check`；跳过的检查在提交说明中写明原因与风险。

## 修订记录

- 2026-11-15 初稿（draft）。
- 2026-11-15 按安全与文档审查修订：T002 增加作业前清空、`noexec`、zygote、`defusedxml` 与命名检查；T003 增加标记中和与级别；T004 增加模型格式与修订的锁测试、200 dpi 扫描表格门槛；T006 复合外键与 data-plane 无授权；T007 配额、在途字节、L3 文件名隐藏、隔离方式；T008 监督复核调用方扩展、边读边限与截止时间；连接清单行号改为 31 / 32。
- 2026-11-15 按安全复审（N1、N2）：T002 增加 zygote `socketpair` 与"作业子进程无法连接 zygote"测试；T008 增加 `doc-review` 令牌的路径、租户声明与域内后端测试。
- 2026-11-15 按文档复审：T008 增加 server 公钥写入 `peer-public-keys`、播种与运维策略、按 `sub` 选择公钥的测试；T012 同步 ADR-0027 补充、ADR-0024 注记与规格 019。
