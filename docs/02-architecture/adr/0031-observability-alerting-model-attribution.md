---
status: accepted
date: 2026-11-15
related: [REQ-OPS-005, REQ-SES-005, ADR-0014, REQ-MOD-003, NFR-PRIV-001, NFR-PRIV-002, NFR-SEC-001, NFR-SEC-002, NFR-CMP-001, NFR-CMP-002, REQ-KER-001, REQ-OPS-004, ADR-0003, ADR-0004, ADR-0010, ADR-0011, ADR-0016, ADR-0018, ADR-0020, ADR-0024, ADR-0026, ADR-0030]
amends: [ADR-0014, ADR-0020, ADR-0024, ADR-0030]
---

# ADR-0031 可观测与计量：每服务认证的单一 Collector 只在 app 网络接收，写入域内的 VictoriaMetrics / VictoriaLogs / Jaeger；告警经 Alertmanager 只外发到登记的域内接收方；模型请求按内核声明的载体归属，工作目录改用别名

## 背景

路线图 4.7（规格 026）要交付三件事：

1. **REQ-OPS-005**：OpenTelemetry 的指标、日志与链路；从审计到链路；按空间、用户、模型的用量与费用；五类告警，每条有阈值与测试。
2. **按空间 / 成员计量（REQ-MOD-003）**：实例按 `(租户, 内核版本, profile)` 共享，profile 相同的空间共用实例（ADR-0003）；网关只认实例凭据（ADR-0020）。
3. **告警外发**：规格 025 要求宿主级告警送到宿主之外。

约束：

- 数据不出域：不使用云端遥测。
- 不改 DSH、不读 DSH_HOME、不使用插件 API（宪章 2、ADR-0010）。
- 网关不得引用 kernel-dsh。
- 每个监听只绑定一个网络（ADR-0018）。
- 只有模型网关能访问外网（NFR-PRIV-002）。
- 审计链与取证格式不应为遥测而改变（ADR-0016、NFR-SEC-005）。
- 简单优先（宪章 5）。

## 决策驱动因素

- 遥测后端的写接口与查询接口在同一端口，且不鉴权。
- 被攻破的服务不能伪造他人名下、会影响告警的数据（安全审查 H1）。
- 遥测默认最小化：未登记字段不导出，错误原文与客户端 IP 不记录（H2）。
- kernel、connectors 网络不增加攻击面（M1）。
- 告警规则要能单元测试；告警链路自身失效与静默要能从外部发现。
- 误归属（把费用记到别人名下）比"未归属"更糟；归属不能影响请求。

## 考虑过的方案

### 遥测

1. **只有结构化日志加日志库**：无链路，比例类阈值不可测试。
2. **Prometheus 拉取**：后端要进入各网络，没有链路。
3. **一个 Collector，在 kernel、connectors、app 网络上各一个接收端，按发送方声明的服务名过滤**（初稿方案）：服务名可冒充，并且在 kernel / connectors 网络上增加了攻击面。被否决。
4. **一个 Collector，只在 app 网络上，每服务一个令牌认证的接收端；由接收端覆盖身份；指标名白名单；规则只认可信来源（选定）**：
   - runtime-host 的指标由 server 经已鉴权的接口拉取后代发；
   - 连接器的处理耗时经 `Server-Timing` 由 data-plane 代生成 span；
   - 两者的日志不收集（偏离，后续 4.12）。

### 告警外发

1. **只写宿主文件或 syslog，由客户转发**：无法验收。
2. **外部拉取**：需要新的入站暴露。
3. **Alertmanager 经受限出站推送到登记的域内 SMTP / HTTPS 接收方（选定）**：
   - 证书必须校验；排除部署自身网段；
   - 只有 vmalert 能到达 Alertmanager；
   - Watchdog 心跳带活动静默数。

### 从审计到链路

1. **审计表增加 `trace_id` 列**（初稿方案）：触及审计表、ADR-0016 与 NFR-SEC-005。被否决。
2. **反向关联（选定）**：写审计的 span 与日志携带审计序号（L1）。审计表、哈希、检查点、归档与取证都不变。

### 模型请求归属

1. **时间窗关联**：误归属。
2. **每会话一个模型名或实例**：违背 ADR-0003。
3. **DSH 插件**：违背 ADR-0010。
4. **把实例当作空间**：profile 相同的空间共用实例，会误归属。
5. **按内核声明的载体归属（选定，取决于实验 V7）**：kernel-port 能力 `modelAttribution`。
   - `request-field`：DSH 在请求中写入会话 id，按会话归属。
   - `working-directory`：按古灵定义的工作目录路径归属。伪造只会导致未归属，不能转嫁他人。
   - `none`：只在实例上全部活动会话属于同一个空间时归属到空间；成员级不交付，作为偏离登记（后续 7.1）。

### 工作目录中的内部 UUID（R48）

1. **只在出域请求中改写**：前缀不一致会破坏规格 022 的锚点与缓存。
2. **从源头改为别名路径（选定，V7 证实时实施）**：每段用 `CryptoSuite.hmac`（部署密钥）的别名，保留三级嵌套。

## 决策

- 遥测方案 4、告警方案 3、审计关联方案 2、归属方案 5、工作目录方案 2。细节见[规格 026 设计](../../../specs/026-observability-metering/design.md)。
- **遥测内容**：
  - 字段、属性、标签全部白名单；
  - 错误只记录类型与错误码；
  - 不记录 span 事件与状态消息；
  - 进程内与 Collector 两道清洗。清洗覆盖全部古灵凭据前缀（含国密前缀）与两种句柄方案；
  - 标准输出与导出同一规则；
  - DSH 自身遥测保持关闭。
- **杂凑与 MAC** 经 `CryptoSuite`，登记到规格 021 的原语清单（ADR-0026）。
- **能力值**只写在 kernel-dsh 方言中，由契约测试锁定，记入实例记录；网关只按记录分支。
- **生产形态必须启用 `obs`。**
- **全部第三方版本在首次使用前锁定**，由锁定测试把关。

## 对既有 ADR 的修订（本 ADR accepted 时写入被修订的 ADR）

- **ADR-0014（补充，只在 V7 证实工作目录进入模型请求时生效）**：
  > 步骤 4.7（规格 026，ADR-0031）起，工作目录树改为 `/data/ws/<租户别名>/<空间别名>/<成员别名>`。别名 = base32(`CryptoSuite.hmac`(部署密钥 `platform/server/workspace-alias`, `<段类型>:<UUID>`)) 的前 26 个字符。
  > 层级、租户目录的 `.guling-root` 标记、三级 AGENTS.md 与运行时只读挂载不变。
  > 理由：DSH 把工作目录告诉模型，原始 UUID 会随出域请求离开（R48）。同一成员的别名保持稳定，因此会话之间的可关联性仍在。
- **ADR-0020（补充）**：
  > 步骤 4.7（规格 026，ADR-0031）起：计量维度增加空间、成员与时区（`day_zone`）。网关经三个只读的安全定义函数，按实例记录的能力 `modelAttribution` 归属请求；归属在出域判定之后、别名改写之前进行，只读请求体，从不影响请求。网关不向模型后端转发任何遥测头。
- **ADR-0024（补充）**：
  > 步骤 4.7（规格 026，ADR-0031）起，新增 KV 条目与策略：
  > - `platform/<服务>/otlp-token`：server、data-plane、model-gateway、archiver、`openbao-login-check` 各一，落在各服务已有的 `platform/<服务>/*` 策略内；
  > - `platform/server/workspace-alias`：工作目录别名密钥，落在 server 的已有策略内；
  > - `platform/obs/watchdog-token`；
  > - 渲染策略 `guling-render-collector`（只读五个 OTLP 令牌）与 `guling-render-alertmanager`（只读 Watchdog 令牌），带规格 019 服务策略的全部显式拒绝。
  >
  > 策略隔离测试同步。Grafana 不使用 OpenBao：每位运维一个本地账户。
- **ADR-0030（补充）**：
  > 步骤 4.7（规格 026，ADR-0031）起：
  > - `egress-lock.sh` 增加 `gl-alert` 网桥的规则：只允许登记的接收方 IP 与端口，拒绝其他目标与宿主本机；检查定时器覆盖这些规则，缺失时停止 Alertmanager。
  > - chart 增加 `obs`，生产 values 必须启用；NetworkPolicy：Alertmanager 只出站到登记的接收方、入站只来自 vmalert；Collector 只接受四个服务与 `openbao-login-check` 的入站。
  > - 宿主告警统一写 `/var/log/guling/alerts/`。
  > - 锁定测试扫描 obs 的引用。

ADR-0016、ADR-0018 不修订：审计表不变；Collector 的接收端只绑定 app 网络地址。

## 后果

- 正面：
  - 遥测与告警全部在域内；
  - 应用服务不能伪造他人名下的告警数据；
  - 遥测默认最小化；
  - 审计不变；
  - 云端模型看不到内部 UUID（V7 证实时）；
  - DSH 升级时载体的变化由契约测试发现。
- 负面 / 代价：
  - 七个组件与一个新包。
  - runtime-host 与连接器只有部分遥测（偏离，后续 4.12）。
  - 错误原文不再出现在日志中，排查依赖错误类型与复现。
  - Alertmanager 成为第二个有出站的容器（R47）。
  - 一个被攻破的应用服务仍能在自己名下伪造指标（R46）。
  - V7 为 `none` 时，成员级计量不交付。
  - 工作目录布局变化（V7 证实时）。

## 实验结论

（T001 完成后填写：V7 各问题的结果、各方言的 `modelAttribution` 取值、R48 的结论、版本锁定记录。）

## 验证方式

- 契约测试"模型请求按声明携带会话归属"。
- 伪造测试：伪造的指标被丢弃或改记，任何规则不受影响。
- 告警目录静态测试与 `vmalert-tool unittest`（含不可信来源用例）。
- 哨兵扫描：日志、链路、指标标签、标准输出中出现 0 次。
- 出域请求中的 UUID 出现 0 次。
- 审计表不变的隔离测试。
- OpenBao 策略隔离测试。
- 锁定测试；冒烟中的网络探测与告警送达（含静默）。
- 依赖规则：`@opentelemetry/*` 只在 `packages/telemetry`。

## 修订记录

- 2026-11-15 初稿。
- 2026-11-15 按安全审查与文档审查修订：
  - 只在 app 网络、按服务认证接收；
  - 审计反向关联；
  - `none` 时的空间级归属；
  - 工作目录别名；
  - 对 ADR-0020 / 0024 / 0030 的修订文本。
- 2026-11-15 按复审修订：增加对 ADR-0014 的修订（工作目录别名）。

## 注记（2026-11-22，步骤 4.8，规格 027）

- 连接器不导出遥测：数据湖指标 `guling_lake_*` 与事件 `lake.*`、`pep.aggregate-violation` 由 data-plane 依据错误码与调用上下文代生成（`apps/data-plane/src/lake-telemetry.ts`）；4.7 之前只在进程内，导出、`Server-Timing` 时长与告警规则（`lake-narrow-burst`、`lake-source-disabled`、`pep-aggregate-violation`、OpenBao 专用监听上未认证端点的调用）随 4.7。
