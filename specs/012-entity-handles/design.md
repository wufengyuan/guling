---
status: approved (autonomous, 2026-11-14)
spec: 012-entity-handles
adrs: [ADR-0019, ADR-0018]
---

# 实体句柄 设计

## 方案

### 加密原语（`packages/crypto/src/handles.ts`）

- `HandleKeyring(masterKey: Buffer)`：主密钥必须恰为 32 字节，否则抛错。
  - `fingerprint()` = HMAC-SHA256(主密钥, `guling-handle-fingerprint-v1`) 的十六进制（不泄露密钥，用于启动比对）。
  - `forTenant(tenantId)`：先校验 UUID 并**归一为小写**；以 HKDF-SHA256（盐 = 小写租户 id，info = `guling-handle-hmac-v1:<租户 id>` / `guling-handle-enc-v1:<租户 id>`）派生两把 32 字节密钥；按租户缓存（上限 1000，超出清空——纯计算）。
- `TenantHandleKeys`（方案版本 `SCHEME = 1`）：
  - `handleOf(namespace, id)` = `h_` + base32 小写（`a-z2-7`，无填充）的 HMAC-SHA256(hmacKey, `namespace` + `\0` + `id`) 前 20 字符；
  - `seal(handle, namespace, id)` → `Buffer`：`0x01`（格式版本）‖ 12 字节随机 nonce ‖ 16 字节 GCM tag ‖ 密文；附加数据 = `0x01 ‖ scheme ‖ tenantId \0 handle \0 namespace`；
  - `open(handle, namespace, sealed)` → 原值；格式、tag、附加数据任一不符即抛错。
- `HANDLE_PATTERN = /^h_[a-z2-7]{20}$/`。
- 只用 `node:crypto`（`hkdfSync`、`createHmac`、`createCipheriv('aes-256-gcm')`），不新增依赖。

### 领域（`packages/core`）

**`tool-policy.ts`**
- `ToolDescriptor` 增加 `identifiers?: Record<string, string>`（结果路径 → 实体类型）与 `handleParams?: Record<string, string>`（顶层参数名 → 实体类型）。
- `toolMetaProblem`：两者须为对象、各 ≤ 10 条；路径符合字段路径语法、参数名 `^[a-zA-Z][a-zA-Z0-9_]{0,31}$`、实体类型 `^[a-z][a-z0-9_]{0,30}$`；声明了 `identifiers` 时工具级别须 ≥ L2（句柄按 L2，保持"字段级别 ≤ 工具级别"）。
- `decide`：计算"是否有允许的字段"时，标识字段按 L2 计。
- `redact(value, tool, allowed, handle?)`：遍历时标识路径优先于字段级别与祖先覆盖。标识叶子：值为非空字符串或有限数字且 UTF-8 ≤ 1024 字节时——`handle` 存在且 L2 ≤ 允许级别 → `handle(类型, String(值))`；`handle` 存在但 L2 > 允许级别 → `[已裁剪：L2]`；`handle` 不存在 → `[已裁剪：L3]`；其他值 → `[已裁剪：L3]`。后三种计入 `redacted`。声明了 `identifiers` 的工具不走"工具级别 ≤ 允许级别直接返回"的捷径。

**`entity-handles.ts`（新）**
- 端口：
  - `HandleCodec { scheme: number; handleOf(tenantId, namespace, id); seal(tenantId, handle, namespace, id): Uint8Array; open(tenantId, handle, namespace, sealed): string }`；
  - `HandleStore { save(tenantId, rows: HandleRow[]): Promise<HandleRow[]>; load(tenantId, handles: string[]): Promise<HandleRow[]> }`，`HandleRow = { handle, namespace, scheme, sealed }`；`save` 插入新行并返回**语句开始前已存在**的同句柄行。
- `HandleService`：
  - `collector(tenantId, connector)` → `{ handle(type, raw): string; size: number; flush(): Promise<void> }`：命名空间 `<连接器>:<类型>`；同值去重；`flush` 一次批量 `save`，对返回的已存在行逐一比对：命名空间不同，或 `open` 失败，或解密值 ≠ 本次原值 → 抛错并记 `level: alert` 的 `handle.collision` 日志（只记句柄，不记原值）。并发首次写入同一句柄时，后一个语句的快照看不到前一个刚提交的行、插入又被 `on conflict` 跳过——对"既不是本次插入、也不在已存在行中"的句柄，追加一次 `load` 再比对；仍不存在（前一个事务回滚）则按插入失败拒绝。
  - `resolveArgs(tenantId, connector, handleParams, args)` → `{ args, resolved: Map<原值, 句柄> }`：只看 `handleParams` 列出的顶层参数中整串匹配 `HANDLE_PATTERN` 的字符串值（最多 10 个，由声明上限保证）；一次 `load`；每个句柄必须存在、命名空间恰为 `<connector>:<声明类型>`、`open` 成功，否则抛 `DomainError('forbidden', '句柄无效')`；返回新参数对象（不修改入参）。
  - `backfill(value, resolved)`：在**结构化值上、序列化之前**遍历所有字符串叶子，把其中出现的本次解析原值替换为对应句柄（按长度降序；只替换 ≥ 4 字符的原值，避免误伤短数字）；错误文本已整体隐藏，非结构化结果对声明了标识的工具已拒绝，因此不需要在序列化后的文本上替换（避免 JSON 转义导致匹配不上）。这一步只是纵深防御：主要依靠只在声明参数上解析、错误文本隐藏与连接器契约。

**`tool-bus.ts`**（新增可选依赖 `handles?: HandleService`）
- 读调用（`decide` 为 `allow` / `redact` 之后、调用连接器之前）：`resolveArgs`；失败 → 拒绝"句柄无效"（先审计后返回）。未配置句柄服务而 `handleParams` 位置上出现句柄 → 同样拒绝。
- 转审批（`needs_approval`）：先 `resolveArgs` 一次并丢弃结果，失败 → 拒绝"句柄无效"，不产生待办；待办与 `tool_writes.args` 保存句柄形式的原始参数。
- `shape`：
  1. 连接器 `isError`：工具声明了 `identifiers` 或本次 `resolved` 非空 → 文本固定为"工具返回错误（详情已隐藏）"；否则沿用规格 011 的按工具级别放行 / 屏蔽。
  2. 非错误、无结构化结果：工具声明了 `identifiers` → 读调用拒绝"结果无法按字段裁剪"；否则沿用规格 010。
  3. 结构化结果：`redact` 传入收集器的 `handle`；收集器 > 200 → 拒绝"结果中的标识过多"；`flush` 失败或碰撞 → 拒绝"服务暂不可用"。
  4. 结构化结果在 `redact` 之后、序列化之前经 `backfill`；未声明标识的工具在本次解析过句柄时，其非结构化文本结果也做原文替换（同样只替换 ≥ 4 字符的原值）；之后经输入防护挂接点。
  以上拒绝都发生在结果返回之前：读调用写一条 `tool.called`（`deny`，对应原因）后返回拒绝；读调用无副作用，作废即可。
- `executeWrite`：执行前复核之后 `resolveArgs`；失败 → `failed`"执行前校验未通过，未执行"（同复核失败路径）。结果整形同上；非结构化结果（工具声明了标识）→ 文本"执行完成（结果超出可见级别，未展示）"；映射写入失败或碰撞 → 文本"结果暂无法展示，请到业务系统核实"（状态仍按连接器结果：写入已发生，不能回滚）。
- `pep.decision` 载荷不变。

### 数据库（`packages/db`）

- 迁移 `0011_entity_handles.sql`：
  - 表 `entity_handles`（见"数据改动"）；RLS（`tenant_id = current_setting('app.tenant_id')::uuid`）并 force；应用角色 `select`、`insert`；无 `update` / `delete`。
  - 表 `handle_key_fingerprints`（平台元数据，不含租户数据，故无 `tenant_id` 与 RLS）：`scheme int primary key, fingerprint text not null, registered_at timestamptz`；应用角色无直接权限。
  - security definer 函数 `register_handle_key(scheme int, fingerprint text) returns boolean`：不存在则插入并返回 true；存在则返回是否一致。只授予应用角色执行权。
- `PgHandleStore`：
  - `save`：一条语句 `with ins as (insert into entity_handles … select … from unnest(…) on conflict (tenant_id, handle) do nothing returning handle) select handle, namespace, scheme, sealed, false as inserted from entity_handles where tenant_id = $1 and handle = any($2) union all select handle, null, null, null, true from ins`——同一语句中只看得到语句开始前已存在的行，`ins` 给出本次插入的句柄；两者都不含的句柄由 `HandleService` 追加 `load`；
  - `load`：`select … where tenant_id = $1 and handle = any($2)`；都经 `db.withTenant`。
- `PgHandleKeyRegistry.check(scheme, fingerprint)`：经 `platformQuery` 调用 `register_handle_key`。

### mcp-kit 与目录

- `ConnectorTool` 增加 `identifiers?`、`handleParams?`；`definitionProblems` 用同一 `toolMetaProblem` 校验，并要求 `handleParams` 的参数名出现在 `inputSchema` 中；写入 `_meta.guling`。
- data-plane `RegistryCatalog` 收录时校验并带上两者。
- mcp-kit README 写明连接器契约：结果中的标识用 `identifiers` 声明；接受句柄的参数用 `handleParams` 声明；不要在非标识字段或错误文本中回显参数（总线的错误文本隐藏与回填是纵深，不是许可）。

### data-plane 组合

- `HANDLE_MASTER_KEY_FILE` 必填，**只接受 `_FILE` 方式**（不回退环境变量）；内容须为 64 位十六进制（32 字节），否则拒绝启动。启动时 `PgHandleKeyRegistry.check(1, keyring.fingerprint())`：false → 拒绝启动（`handle.key-mismatch`，提示主密钥与库中已登记的不一致）。
- 组合：`HandleKeyring` → `HandleCodec` 适配；`PgHandleStore`；`HandleService` 注入 `ToolBusService`。
- 测试与基准的组合（`apps/server/test/tool-bus-stack.ts`、`e2e/bench/pep.bench.ts`）连的是本地 compose 数据库，库中已登记本地栈的主密钥指纹，所以它们必须用同一把主密钥：`packages/db/src/local.ts` 增加 `localHandleMasterKey()`，与 `localDbConfig()` 一样从 `deploy/compose/.env` 读 `HANDLE_MASTER_KEY`（环境变量 `HANDLE_MASTER_KEY` 优先，供 CI）。不设任何跳过指纹检查的开关。单测（core / crypto / 连接器）用随机主密钥与内存存储，不碰数据库。

### 本地栈

- `tools/stack/src/env.ts`：`.env` 增加 `HANDLE_MASTER_KEY`（不存在才生成：`randomBytes(32).toString('hex')`，永不覆盖；不走通用 `randomSecret`，因为格式须为 64 位十六进制）——`.env` 是本地唯一备份源；每次 `stack:up` 由它写出 secret 文件 `handle_master_key`（`.generated` 被清理后可重建出同一密钥）。
- compose：secret `handle_master_key` 只挂载给 data-plane，`HANDLE_MASTER_KEY_FILE=/run/secrets/handle_master_key`。

### 合成连接器

- `patient_search`：`identifiers: { 'patients[].mrn': 'patient' }`，`handleParams: { query: 'patient' }`。
- `lab_results` / `medication_orders` / `vital_signs` / `order_draft`：`handleParams: { patient: 'patient' }`；`patient` 参数上限改为 24 字，说明改为"患者句柄（h_…）或床位"。
- 工具级别不变（`patient_search` L3，其余 L2，均 ≥ L2）。

### 冒烟

- `synthConnectorCheck`：第一轮从结果中取句柄（`h_` + 20 位）而非床位；第二轮以句柄调用 `synth_lab_results`；断言两轮事件流中都没有 `SYN\d{8}`、有 `h_` 句柄。

### 基准

- `e2e/bench/pep.bench.ts` 增加场景 `BENCH_SCENARIO=handles`：连接器桩返回 10 个标识（每次调用新旧混合：5 个已存在、5 个新值），参数中 1 个句柄；单租户 500 次 / 秒；P95 ≥ 20 ms 以非零退出。默认场景不变。

## 接口改动

- 无 OpenAPI / AsyncAPI 改动。
- `docs/04-api/mcp/guling-tools.md`：句柄格式与语义；"句柄无效""结果中的标识过多""工具返回错误（详情已隐藏）"文本；`synth_*` 的 `mrn` 字段改为句柄、`patient` / `query` 接受句柄。
- mcp-kit README：`identifiers` / `handleParams` 声明与连接器契约。

## 数据改动

迁移 `0011_entity_handles.sql`。

`entity_handles`：

| 列 | 说明 | 级别 / 加密 |
|---|---|---|
| tenant_id | 租户 | L1，加密：否 |
| handle | 句柄 `h_…` | L2，加密：否（不可逆替身） |
| namespace | `<连接器>:<实体类型>` | L1，加密：否 |
| scheme | 方案版本（本步恒为 1） | L1，加密：否 |
| sealed | 原值的 AES-256-GCM 密文 | L3，加密：是（应用层，租户派生密钥） |
| created_at | 首次写入时间 | L1，加密：否 |

主键 `(tenant_id, handle)`（文本复合主键：句柄本身就是查找键，代理键无用——数据库设计主键原则的例外，写入 `docs/05-database/design.md`）；`check (handle ~ '^h_[a-z2-7]{20}$')`、`check (octet_length(sealed) between 30 and 1100)`。

`handle_key_fingerprints`：`scheme`（L1，否）、`fingerprint`（L1，否；HMAC 指纹不泄露密钥）、`registered_at`（L1，否）。

## 安全与隐私影响

| 项 | 措施 | 验证 |
|---|---|---|
| 不可逆 | HMAC-SHA256 截断 100 位；租户密钥不出 data-plane | crypto 单测 |
| 隔离 | 命名空间进 HMAC 与附加数据；解析要求同租户、命名空间恰为 `<连接器>:<声明类型>` | core 单测；隔离测试 |
| 洗白通道 | 只在声明的顶层参数上解析；错误文本隐藏；原值回填 | core 单测；`bus.test.ts` 红队用例（句柄传进回显参数，结果无原值） |
| 绕过句柄化 | 声明了标识的工具：非结构化结果拒绝、错误文本固定 | core 单测 |
| 碰撞 | 已存在行解密比对，不一致拒绝并告警 | core 单测 |
| 加密存储 | AES-256-GCM，附加数据绑定版本与位置；server 无主密钥 | crypto 单测；隔离测试（密文不含明文） |
| 失败即拒绝 | 映射写入失败、碰撞、句柄无效、超量、未配置服务 → 拒绝并审计 | core 单测（故障注入） |
| 审计 / 事件 / 待办 | 只含判定与句柄形式的内容 | 冒烟；`tool-bus.test.ts`（待办参数为句柄） |
| 主密钥 | 只 `_FILE`、只给 data-plane、目录 0700、`.env` 为唯一备份；指纹比对防误用新密钥；泄露永久（不能轮换）、与 R18 叠加 → R19 | 单测（格式、指纹）；隔离测试（指纹函数） |
| 准标识关联 | 句柄确定，云端可跨会话关联准标识 → R19，由 3.4 / 4.4 应对 | 记录 |
| 盲批 | 写操作待办只显示句柄 → 路线图 4.11 解析显示 | 记录 |

## 被否决的更简单方案

见 ADR-0019：随机句柄 + 映射表（确定性需先读库）、可逆加密句柄（密钥泄露即全部可解、长度不定）、提前接 OpenBao（4.3 返工）、租户级实体域（需要域治理，现无需求依据）。另：
- 把句柄化交给各连接器：每个连接器都要持有租户密钥，违背"只在数据平面解析"。
- 在参数任意位置解析句柄：连接器回显参数即可把句柄换回原值（洗白）。

## 修订记录（实现，2026-11-14）

- core 已依赖 `@guling/crypto`，`HandleService` 直接使用 `HandleKeyring`，不另设 `HandleCodec` 端口（少一层适配，宪章 5）。
- `HandleStore.save` 返回 `{ existing, inserted }`；同一结果内出现"同一句柄、不同原值"时在写入之前拒绝。
- **回显即拒绝**（安全审查 M1/M2）：原设计的"回填原值为句柄"改为检测：结构化结果的字符串值、数字与对象键，或非结构化文本中出现本次解析出的原值（≥ 4 字符）→ 整个结果拒绝"结果无法按字段裁剪"，记 `level: alert` 的 `handle.echo`（只记工具）。替换会让模型从位置推知原值；键名过去既不句柄化也不回填。
- 错误文本隐藏的条件加上"声明了 `handleParams`"（L1）；映射行的 `scheme` 与当前方案不一致即拒绝（L2）；映射写入的非碰撞失败记 `handle.store-failed`（L6）；冒烟读完整轮次后对全文断言无病历号与合成姓名（L5）。server 可读写映射表与抢先登记指纹、句柄参数仍接受原始病历号两点登记到 R19（L3、L4）。
- 基准（AC9）：本机负载约 12–19（12 核）时，默认场景 P95 22–34 ms、句柄场景 P95 34–165 ms，均未达标且波动大；P50 稳定为 2.1 ms 与 6.5 ms（句柄场景多一次映射读与一次批量写）。与规格 010 的基准一样在 4.6 无干扰环境复测。

## 需要同步的文档

- ADR-0019 定稿（accepted）。
- 规格 010 修订注记：AC1 目录收录 `identifiers` / `handleParams`；AC3 裁剪语义（标识优先、无捷径）与边界"非结构化结果原样返回"不适用于声明了标识的工具；设计修订记录。
- 规格 011 修订注记：AC3 `query` 接受句柄；AC4 `clinical` 下病历号由"裁剪"改为"句柄"；`patient` 参数上限 24。
- ADR-0018 后果加注：句柄化与裁剪同一遍历；调用连接器之前解析声明参数中的句柄。
- arc42 `05`（data-plane 构件含实体句柄）、`06`（"步骤 3.1 实现"说明补句柄）、`07`（`handle_master_key` secret）、`08`（8.3 流水线补句柄、8.8 句柄密钥过渡）、`11`（新增 R19；R12 注记：`tool_writes.args` 中的病历号改为句柄，暴露面缩小）。
- `docs/04-api/mcp/guling-tools.md`、mcp-kit README、合成连接器 README。
- `docs/05-database/design.md`（0011、主键原则例外）与数据字典（`pnpm db:docs`）。
- `docs/07-operations/README.md`：`HANDLE_MASTER_KEY_FILE`、`.env` 备份要求、指纹不一致的处理。
- `glossary.md` 句柄条目补格式与命名空间。
- 路线图：4.3 增加"句柄密钥迁入 OpenBao、国密方案版本 2、消除 R19 的主密钥单点"；新增 4.11"句柄解析显示（域内按权限显示句柄对应的真实值，含写操作待办）"；进展日志。

## 验收标准 → 测试

测试名以 REQ-DP-004 / NFR-PRIV-001 / NFR-PERF-002 开头。

| AC | 测试 |
|---|---|
| AC1 | `packages/core/test/tool-policy.test.ts`（`identifiers` / `handleParams` 校验、级别 ≥ L2）；`packages/mcp-kit/test/connector.test.ts`（写入 `_meta`、参数名须在 schema 中、不合规启动报错）；`apps/data-plane/test/catalog.test.ts`（收录与跳过） |
| AC2 | `packages/crypto/test/handles.test.ts`（确定性、租户 / 命名空间不同、租户 id 大小写归一）；`tool-policy.test.ts`（句柄化、L2 裁剪、无 `handle` 时 L3、非标量 / 空串 / 过长、标识优先于覆盖、无捷径） |
| AC3 | `packages/core/test/entity-handles.test.ts`（去重、碰撞拒绝）；`packages/core/test/tool-bus.test.ts`（返回前写入、写入失败拒绝并审计、超过 200 拒绝） |
| AC4 | `entity-handles.test.ts`（只解析声明参数、命名空间精确匹配、未知 / 解密失败拒绝、嵌套与未声明位置不解析、不修改入参）；`tool-bus.test.ts`（读调用、转审批前校验、待办参数为句柄、写执行解析与失败路径） |
| AC5 | `tool-bus.test.ts`（非结构化结果拒绝、错误文本隐藏、原值回填）；`apps/connectors/synthetic-clinical/test/bus.test.ts`（红队：句柄传进回显参数，结果中无原值） |
| AC6 | `handles.test.ts`（附加数据绑定、版本、主密钥长度、指纹）；`packages/db/test/rls.isolation.test.ts`（`entity_handles` 跨租户、应用角色无 update / delete、`handle_key_fingerprints` 无直接权限）；`apps/server/test/tool-bus.isolation.test.ts`（真实数据库：密文不含明文、他租户句柄不可解析、跨调用同一句柄）；`apps/data-plane/test/composition.test.ts`（主密钥格式、指纹不一致拒绝启动） |
| AC7 | `bus.test.ts`（`clinical` 下病历号为句柄、以句柄查询检验、`research` 下句柄被裁剪）；冒烟 |
| AC8 | `tool-bus.test.ts`（未配置句柄服务） |
| AC9 | `pnpm bench:pep`（`BENCH_SCENARIO=handles`） |

## 验证方式

`pnpm check`、`pnpm test:isolation`、`pnpm stack:up && pnpm stack:smoke`、`pnpm bench:pep`（默认与 `handles` 两个场景）、`pnpm e2e`。不改内核适配层，不跑 `test:contract`。

## 修订记录（规格 017，2026-11-14）

- research 的句柄参数不再解析：research 会话在声明的 `handleParams` 中带任何非空值（句柄、原始病历号、证件号、手机号、床位……）即被总线拒绝，连接器不被调用。
- 声明义务扩大到所有能定位个人的参数（不只接受句柄的参数）；mcp-kit 以词表 `IDENTIFYING_PARAM_WORDS` 启发式检查未声明的标识类参数名并拒绝启动。

## 修订记录（规格 019，步骤 4.3a，2026-11-15）

- 主密钥来源：`HANDLE_MASTER_KEY_FILE` 改为 OpenBao `platform/data-plane/handles`（字段 `masterKey`，只有 data-plane 的策略可读）；派生、指纹与 `parseHandleMasterKey` 不变，存量部署原值迁入，指纹不变。
- `entity_handles` 与 `register_handle_key` 只授予 `guling_dataplane`（迁移 0018）；server 的 `guling_app` 无权访问（R19 (e) 消除）。
- 备份由"`.env` 唯一副本"改为 OpenBao raft 快照 + 解封份额离线托管；本地 `.env` 为不挂载的托管副本。

## 修订记录（规格 020，步骤 4.3b，2026-11-15）

- **映射原值的加密**：`entity_handles.sealed` 由主密钥 HKDF 派生的加密密钥改为每租户的**句柄 DEK 系列**（专用 Transit KEK `guling-handles-<id>`，`tenant_data_keys.purpose = 'handles'`；派生 `info = "guling-handles-v1/seal"`，附加数据的行键为 `<句柄>:<命名空间>`），存于新列 `sealed_enc`（L3、加密:是）；迁移 0020 删除 `sealed`。只有 data-plane 能创建与解包句柄 DEK；server 看不到句柄 DEK 行（限制性 RLS），也没有句柄 KEK 的任何 Transit 能力（ADR-0019 补充、ADR-0025）。
- **每次解析重算 HMAC**：解析句柄时以 HMAC 句柄密钥重算句柄并与行比对，不符即拒绝并告警 `handle.integrity-failed`（日志只带租户与命名空间，不带句柄与原值）。HMAC 句柄密钥、句柄格式与主密钥指纹不变。
- **旧方案只在回填子命令**：存量映射在 data-plane 身份下以一次性子命令 `apps/data-plane/src/backfill-handles.ts` 重加密（`backfill_entity_handles_sealed`，期望值为旧密文字节的 SHA-256，写前自检、重算 HMAC）；旧方案的解密 `LegacyHandleOpener`（`@guling/crypto/legacy-handles`）只允许该子命令与测试引用（依赖规则 `legacy-handle-opener-only-in-backfill`），4.3c 第一项任务删除。
- **日志**：句柄回填自检失败与密钥环完整性告警只记命名空间，不记句柄值（4.3b 实现审查）；`handle.collision` 告警同样不含句柄值。
