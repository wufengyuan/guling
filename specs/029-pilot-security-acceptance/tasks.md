---
status: approved (autonomous, 2026-11-15)
spec: 029-pilot-security-acceptance
---

# 任务

前置与顺序（规格"顺序与进入条件"）：

- 本规格、设计与 ADR-0034 须先批准。
- **进入条件满足之前**（T001–T006）只能写以下路径：`.tmp/`（含 `.tmp/blind-sets/`、`.tmp/blind-keys/`、`.tmp/blind-authoring/`，只由框架与编写者使用）、`tools/acceptance/`、`e2e/bench/`、`tools/chart-check/test/pinning.test.ts`（扫描范围加入 `tools/acceptance/src/tools.ts`）、根 `package.json`（`accept` 脚本）、`.dependency-cruiser.cjs`（`tools/acceptance` 的边界规则）。**不改** `packages/*`、`apps/*`、`deploy/*`，直到进入条件满足且其他步骤不再修改它们。
- T007 之后的验收执行须全部进入条件满足，并在同一个验收候选提交上进行。
- **无迁移**；不新增风险编号。
- 每项任务先写失败的测试，再实现；测试名见设计"验证方式"。草稿只放 `.tmp/`；测试数据只用合成值。不执行任何宿主范围的 Docker 清理，只删除本步命名的容器（`guling-accept-*`、`guling-blind-*`、`guling-r21-*`）、网络 `guling-accept-scan` 与 `.tmp/accept/` 下的文件。
- **任何人不得打开** `packages/core/test/fixtures/injection/blind/*`、`.tmp/blind-sets/*`、`.tmp/blind-keys/*`、`.tmp/blind-authoring/*`；唯一例外是 T004 中的样本编写者（独立代理或用户）。每一份审查代理、独立验收代理与实现代理的简报都写明排除这些路径。
- **用户签署**只以用户本人密钥签名的提交或 tag 生效（设计第 17 节）；代理不持有用户私钥。

需要用户的事项（随相应任务提出）：Linux 主机 / 虚拟机（T013）；试点候选硬件与真实模型端点（T014）；签名公钥登记与指纹确认（T002 之后、首个签署之前）；手写盲测样本（T004，可选，不提供则标注"仅代理编写"）；`.claude/settings.json` 读取拒绝规则（T004，建议）；病区规模（T015 / M25）；试点加密套件；严重漏洞例外与 B 类接受；第 15 节"接受（用户）"的风险；外部渗透测试决定；真实数据试点签署。

- [ ] T001 实测待决问题（设计"待决问题"1–9、11–13），结论写回设计对应小节与修订记录；第 10 项向用户提出（需要用户）。
  - 工具版本与摘要写入设计第 2 节；实验脚本放 `.tmp/accept/t001/`，结果写 `experiments/results/acceptance-4.9-t001.json`。
  - 验证：结果文件；设计修订记录。
- [ ] T002 `tools/acceptance` 骨架、工具锁定与判定逻辑（NFR-SEC-006、NFR-SEC-002）。
  - 测试（先写）：`tools/acceptance/test/rerun.test.ts`、`reports.test.ts`、`vuln-policy.test.ts`、`zap-policy.test.ts`、`perf-verdict.test.ts`、`drill-verdict.test.ts`、`r21-verdict.test.ts`、`signoff.test.ts`（一次性 SSH 测试密钥生成在 `.tmp/`）、`evidence.test.ts`；`pinning.test.ts` 扩展到 `tools/acceptance/src/tools.ts`。
  - 实现：`src/cli.ts`（子命令见设计第 4 节）、`src/tools.ts`（ZAP / k6 / Trivy 镜像与摘要、`age` 工具镜像）、统一结果格式、`reports.ts`（测试报告与矩阵核对）、`signoff.ts`（签名校验）、`status`、`evidence`（清单与泄漏扫描）；根 `package.json` 增加 `accept` 脚本；`.dependency-cruiser.cjs` 规则（`tools/acceptance` 不被 `packages/*` 与 `apps/*` 引用）。
  - 向用户提出：登记签名公钥（`tools/acceptance/signers/`，登记提交须以该密钥签名），并在对话中确认 `accept status` 打印的指纹。
  - 验证：`pnpm test`；`pnpm lint`；`pnpm check`。
- [ ] T003 覆盖矩阵与覆盖测试（NFR-SEC-001、AC4、AC14）。
  - 测试（先写）：`tools/acceptance/test/coverage.test.ts`（读取 arc42 第 11 章风险编号与规格 010–028 的安全类验收标准；缺行、缺类别、缺签署人、引用不存在的测试名、A 类"后续 / 不适用"或跳过缺少用户签署、规格 AC14 与设计第 15 / 17 节的用户签署清单不一致即失败）。
  - 实现：`tools/acceptance/coverage.yaml`，按设计第 5、15 节逐行填写（含 RT-SUP、RT-ENV、RT-EXE-06、RT-OBS-04、RT-CRY-06 / 07、RT-BAO-07）。
  - 验证：`pnpm test`。
- [ ] T004 盲测框架、存放与新样本集（REQ-DP-005、NFR-SEC-004、NFR-PRIV-001）。
  - 测试（先写）：`blind.test.ts`（以 `.tmp/` 中合成的非盲样本与一次性密钥：密文 / 明文哈希不符拒绝、明文只在内存、总计与类别汇总、片段自检、Wilson 区间、`sim` 为 `not-applicable`、产生汇总数即最终结果、超时超过 1% 作废并消耗样本集）、`blind-guard.test.ts`（允许列表含现有 `packages/core/test/injection-guard.test.ts`；`git ls-files` 无 `*.age` / `*.agekey`；`.gitignore` 忽略 `.tmp/`）、`blind-sidechannel.test.ts`。
  - 实现：`tools/acceptance/src/blind.ts`（`author`、`seal`、运行、`guling-blind` 栈的启动、销毁前扫描、清除与销毁）；运行前提交 `tools/acceptance/blind-validity.md`（无效条件）。
  - **新样本集**：`pnpm accept blind author inj-4.9` / `egr-4.9` 生成密钥与编写文件 → 协调者按设计第 6 节启动独立代理写入；用户如提供手写样本，经同一命令录入 → `seal` 加密并删除明文 → 协调者不打开文件，只提交 `tools/acceptance/blind-hashes.json` 的新行，并在进展日志登记哈希。
  - 向用户提出：手写样本（可选）；`.claude/settings.json` 读取拒绝规则（建议，代理不配置）。
  - 验证：`pnpm test`；`blind-hashes.json` 与进展日志一致。
- [ ] T005 红队用例（AC4、AC6；设计第 5、7 节的 RT-*）。
  - 测试即交付物：`tools/acceptance/redteam/*.test.ts`，每个用例"攻击成功即失败"，名称以 NFR / REQ / 风险编号开头；出域：`egress-rules.test.ts`（新种子 `0x4_9_E6`）、`egress-aliases.test.ts`、`egress-channels.test.ts`；新增 RT-SUP-01–03、RT-ENV-01、RT-EXE-06、RT-OBS-04、RT-CRY-06 / 07、RT-BAO-07。
  - 先对当前主干的本地栈试跑以排除用例本身的错误；用例发现的缺陷登记到进展日志并按改动类型修复（不在本任务内修复被测代码）。
  - 验证：`pnpm accept redteam`（试跑）。
- [ ] T006 性能场景与 Node 基准（AC10）。
  - 测试（先写）：`e2e/bench/test/sessions.test.ts`、`first-event.test.ts`（统计与判定逻辑）。
  - 实现：`tools/acceptance/k6/gateway-overhead.js`、`stress.js`、`soak.js`（`handleSummary` 输出 JSON）；`e2e/bench/sessions.bench.ts`（NFR-PERF-004）、`e2e/bench/first-event.bench.ts`（NFR-PERF-005）；`pnpm accept perf` 的静默前置检查与采样（设计第 11.2 节，复用 `e2e/bench/quiet.ts`）。
  - 验证：`pnpm test`；本机试跑（结论不计入验收）。
- [ ] T007 验收环境与夹具（AC2）。进入条件满足后开始。
  - 测试（先写）：`overlay.test.ts`、`fixtures.test.ts`。
  - 实现：`deploy/compose/accept/`（`bench`、`fixtures`、只读 S3 身份）、`tools/acceptance/src/fixtures.ts`、`env up|down`（拒绝与运行中的 `guling` / `guling-k3s` / `guling-ci` / `guling-blind` 共存；只清理本次资源）。
  - 冻结验收候选提交，记入进展日志。
  - 验证：`pnpm accept env up`（`intl` 与 `sm` 两套卷）。
- [ ] T008 自动化回归全量（AC3）。
  - 执行：`pnpm accept regression`（`ci:local --with-k3s`、`smoke --prod`、`e2e`、4.12 后的 `tls:capture` 与 `k8s:tlscheck`，全部输出 JSON 报告），`intl` 与 `sm` 各一次。
  - 验证：`regression.json` 全部通过；`reports.ts` 核对矩阵引用的用例全部 `passed`（或已签署的跳过）。
- [ ] T009 红队、盲测与出域红队（AC4–AC6）。
  - 执行：`pnpm accept redteam`；`pnpm accept blind`（在 `guling-blind` 上；先核对哈希；产生汇总数即为最终结果；销毁前扫描与清除）；`pnpm accept egress`。
  - 验证：`redteam.json`、`blind.json`、`egress-redteam.json`；覆盖测试通过；`guling-accept` 与证据目录中样本片段为 0。
- [ ] T010 依赖与 DAST 扫描（AC8、AC9）。
  - 执行：`pnpm accept trivy`（每个目标包数 > 0）；`pnpm accept zap`（未登录、三类已登录、已认证的 API 主动扫描并核对 2xx；Keycloak 与 Grafana 目标）；扫描后冒烟与审计链核对。
  - 处置：发现项修复或按政策登记例外（"不可达"附证据）；严重例外请用户签名批准。
  - 验证：`trivy/`、`zap/` 报告；以 `riskcode` 判定；政策测试通过。
- [ ] T011 性能（AC10）。
  - 执行：本机与试点候选主机（若用户提供）上按设计第 11 节运行全部场景；4.6 / 4.12 已有"通过"的基准复用并注明。
  - 验证：`perf.json`、`k6/*.json`；每条 NFR-PERF 有结论。
- [ ] T012 恢复演练（AC11）。
  - 执行：`pnpm accept drill d1` … `d6`（D3 随机故障时刻、不强制检查点、记录最近检查点年龄；D2 / D3 目录比对、`pg_restore` 错误即失败、重跑 `rls.isolation` 与授权矩阵隔离测试；D5 按 T001 结论选择分支）；按需扩展 `tools/stack` 的 `secrets:restore-drill --prod`（测试先行）。
  - 验证：`drills.json`、`catalog-before.json` / `catalog-after.json`；RPO 未达标在进展日志登记偏离；运维文档"恢复后检查表"草稿。
- [ ] T013 R21 Linux 实机复测（AC12）。**需要用户**提供 Linux 主机 / 虚拟机或批准安装虚拟化工具。
  - 执行：`pnpm accept r21 --host <别名>`；M19。
  - 没有环境时本任务保持未完成，不得进入 T017。
  - 验证：`r21-linux-<标签>.json`；`r21-verdict.test.ts`。
- [ ] T014 推理硬件选型数据（AC13）与真实模型复测（NFR-PERF-004）。**需要用户**提供试点候选硬件或真实模型端点。
  - 执行：`pnpm accept hardware`；`sessions.bench.ts` 真实模型档。
  - 验证：`hardware.json`；选型说明草稿；未提供时记为 B 类"未测量"。
- [ ] T015 人工清单（AC7）。
  - 执行：按设计第 8 节分派：独立验收代理（按简报规则启动，简报排除盲测路径）、协调者、用户；每项写 `manual/Mnn.md`；证据只用文本，不接受截图；M25 需用户提供病区规模。
  - 验证：`pnpm accept manual --check`。
- [ ] T016 风险复评、签署表与证据包（AC14、AC15）。
  - 实现：`docs/08-compliance/pilot-acceptance.md`；README 证据项登记一行；arc42 第 11 章"4.9 复评"；需要同步的文档（设计同名一节）。
  - 执行：`pnpm accept evidence`（泄漏扫描通过，含盲测样本片段）；把 B 类与"接受（用户 / 合规）"条目整理成签署请求交给用户，由用户以签名提交或 tag 签署。
  - 验证：`evidence.test.ts`；`pnpm accept status` 的签名校验；`pnpm docs:check`。
- [ ] T017 收口与 tag（AC16）。
  - 前提：`pnpm accept status` 无未执行与未通过项（已有有效用户签名的 B 类除外）；文档一致性审查与安全审查代理对证据包的结论通过。
  - 执行：提交证据与文档；按设计第 18 节在候选提交上打本地注释 tag `v0.4.0-pilot-ready`（4.12 未完成时首行"仅限合成数据试点"）；路线图 4.9 改为 `done`；进展日志摘要；`external-verification.md` 登记试点主机复测项。
  - 验证：`pnpm check`；`git tag -n20 v0.4.0-pilot-ready`。
- [ ] T018 （4.12 在 tag 之后合入时）增量验收（AC16）：在新的候选提交上重跑 AC3 全量、AC4 传输与网络用例、AC6、AC10 的 NFR-PERF-001 / 002、AC11 的 D1–D3，更新证据包与合规登记；不另打 tag。
- [ ] T019 真实数据试点闸门（AC17）：整理前置清单（4.12 与增量验收、试点主机上的 AC12 与冒烟、签署表、合规上线前置、显示预算复核、外部渗透测试决定）交给用户签署。签署只属于用户，以签名提交或 tag 生效。

## 修订记录

- 2026-11-15：初稿（draft）。
- 2026-11-15：按安全审查与文档审查修订：前言列出进入条件前可写的路径（含 `pinning.test.ts`、根 `package.json`、`.dependency-cruiser.cjs`）与需要用户的事项；T002 增加报告、演练、R21、签名的判定测试；T004 改为加密存放、只提交哈希、一次性栈、手写样本；T005 增加新红队用例；T012 增加目录比对与隔离重跑；T016 / T019 签署以签名为准。
