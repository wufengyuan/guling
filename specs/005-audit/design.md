---
status: approved (autonomous, 2026-11-13)
spec: 005-audit
adrs: [ADR-0015, ADR-0016]
---

# 防篡改审计 设计

## 方案

```
core 服务 ──Transactor.inTenant(tenantId, fn)──▶ fn 内：仓储调用 + AuditSink.record
                │                                    │（同一租户，自动加入同一事务；嵌套调用各自一个保存点）
db/Database ── AsyncLocalStorage 环境事务 ──▶ PgAuditSink：insert into audit_events
                                                     └─ BEFORE INSERT 触发器：租户咨询锁 → 链头 → 序号、时间、哈希
pnpm audit:verify ──▶ 读取审计行（含微秒时间）──▶ core/verifyAuditChain ──▶ 完整 / 第 N 条起不一致
```

### 数据（迁移 0006_audit）

`audit_events`：

| 列 | 类型 | 级别 | 说明 |
|---|---|---|---|
| tenant_id | uuid | L1 | FK tenants；主键 (tenant_id, seq) |
| seq | bigint | L1 | 租户内序号，触发器分配 |
| created_at | timestamptz | L1 | 触发器写 `clock_timestamp()`（同一租户写入在租户锁内串行，通常随序号单调；系统时钟回拨时不成立，排序以序号为准） |
| type | text | L1 | `^[a-z][a-z0-9._-]{1,63}$` |
| actor | text | L1 | 成员 uuid 或 `system` |
| target | text | L1 | 1–200 字，不含换行 |
| payload | text | L2 | 调用方生成的 JSON 文本（键排序）；检查约束：可解析为 jsonb、不含换行、≤ 8192 字节；不含正文与秘密 |
| alg | text | L1 | `sha256`（SM3 预留） |
| prev_hash | text | L1 | 前一条哈希；首条为 64 个 0 |
| hash | text | L1 | 本条哈希（hex） |

- RLS：enable + force，`tenant_isolation`；应用角色 `select, insert`。
- 触发器 `audit_events_chain`（BEFORE INSERT，plpgsql）：`pg_advisory_xact_lock(hashtextextended('audit:' || tenant_id, 0))` → 取本租户最大序号的行（主键 (tenant_id, seq) 反向扫描，RLS 下可见本租户）→ 设置 seq、created_at、alg、prev_hash、hash，覆盖调用方的值。
- 触发器 `audit_events_append_only`：BEFORE UPDATE OR DELETE（行级）与 BEFORE TRUNCATE（语句级）一律 `raise exception`。
- 哈希输入 v1：以下 10 个字段的文本形式按顺序以单个 `\n` 连接，末尾不加换行，UTF-8 编码后取 SHA-256 的小写十六进制：
  1. 常量 `guling-audit-v1`；2. alg（`sha256`）；3. tenant_id（小写带连字符的 uuid）；4. seq（十进制，无前导零）；5. created_at 的 Unix 微秒（十进制整数，即 `((extract(epoch from created_at) * 1000000)::bigint)::text`；PostgreSQL 17 的 `extract` 返回 numeric，结果精确；读取端必须在 SQL 中取同一表达式，不能由 JS `Date` 换算，后者只有毫秒精度）；6. type；7. actor；8. target；9. payload；10. prev_hash（小写十六进制）。
  - 无歧义性：每个字段都由检查约束保证不含换行（type、actor、target、payload；其余字段格式固定），因此字段边界唯一。
  - 已知答案向量：tenant_id `00000000-0000-4000-8000-000000000001`、seq `1`、微秒 `1794557538661759`、type `test.event`、actor `system`、target `t-1`、payload `{"after":{"n":1},"before":null}`、prev_hash 64 个 `0` → hash `ab94cb06feec15641aae92763dcd7804c1ddca7d63929e65c2c82fa013618ecf`（`packages/core/test/audit.test.ts` 断言，4.5 的独立取证工具复用）。
- 迁移注释写明数据级别；`docs/05-database/design.md` 原则中"审计表只追加"补充触发器与哈希定义。

### 环境事务（packages/db，ADR-0016）

- `Database` 增加 `AsyncLocalStorage<{ tenantId, client, open, tail, inJoin }>`：
  - `inTenant(tenantId, fn)`：开启租户事务并在 ALS 中运行 `fn`；结束时标记 `open = false`。在已打开的同租户环境事务内再次调用直接运行 `fn`（同一事务）；不同租户拒绝。
  - `withTenant(tenantId, fn)`：若当前存在 open 的环境事务——同租户：按到达顺序串行排队（同一连接上的保存点不能交错），`savepoint` → `fn(client)` → `release`，失败 `rollback to savepoint` 后抛出；不同租户：抛错（失败即拒绝）。否则照旧独立事务。
  - `withPlatform(fn)`：在环境租户事务内同样以保存点加入（平台表不受 RLS 影响）；否则独立事务。
  - `withOwner` 永不加入（不同连接池）。
  - 嵌套调用（在一次加入调用的 `fn` 内再调用 `withTenant` / `withPlatform`）直接抛错，而不是排在自己后面死锁；仓储的 `fn` 只执行 SQL。
  - 事务结束时仍在队列中的加入调用一律被拒绝（`joined call after the tenant transaction ended`）；`inTenant` 在提交或回滚前等待队列清空，连接不会在提交后被使用。
  - 规则：环境事务内不派生不等待的后台任务、不做网络调用；提交后才执行的动作（投递、排空、事件追加、监听器）放在 `inTenant` 返回之后。事务结束（`open = false`）后仍在运行的派生工作按"无环境事务"处理，各自独立事务。
  - 审计插入尽量作为事务的最后一条语句，缩短租户咨询锁的持有时间；咨询锁死锁由数据库检测，结果为审计失败（503）。
- core 端口 `Transactor { inTenant<T>(tenantId, fn: () => Promise<T>): Promise<T> }`，默认实现 `directTransactor`（直接执行，内存测试用）；`Database` 结构上满足该端口。

### 领域（packages/core）

- `audit.ts`：
  - `AuditEvent`（沿用 `AuditSink.record` 的入参，`AuditSink` 从 tenancy.ts 移至此处并继续由 index 导出）；`auditPayload(before, after)`：键排序的 JSON 文本（无换行）。
  - `AuditRow { seq, atMicros, type, actor, target, payload, alg, prevHash, hash }`；`auditHash(tenantId, row)`；`verifyAuditChain(tenantId, rows) → { ok: true, count, head } | { ok: false, seq, reason: 'gap' | 'prev-mismatch' | 'hash-mismatch' | 'unknown-alg' }`。
  - `auditOrAlert(audit, event, log)`：系统侧审计包装，失败记 alert（`audit.write-failed`）不抛出（AC5）。
- 改造（每处都是 `tx.inTenant(tenantId, async () => { 业务仓储调用; await audit.record(...) })`）：
  - `TenancyService`：所有写操作。创建租户：租户 id 由应用生成（仓储 `createTenant(id, code, name)`），`inTenant(newId)` 内执行平台插入与审计。
  - `InstructionService.put`（`audit` 改为必填）。
  - 实例重启：编排移入 core（`SessionService.restartInstance(principal, instanceId)`）：授权 → 确认实例属于本租户 → 审计 `instance.restart-requested` 单独提交（失败 503，不排空）→ 提交后 `pool.drain`（网络调用与进程内状态不进事务；排空失败时返回错误，审计记录的是"已请求"）。
  - `ApprovalService`：`ask`（插入 + 审计同事务，去掉"先审计、插入失败补记 request-failed"）、`decide`（处理 + 审计同事务，去掉 `reopen`；投递在提交之后）、`sweep` 与 `cancelForSession`（状态变更 + 保存点内审计，失败 alert）。`ApprovalStore.reopen` 移除。
  - `SessionService`：`create`（激活 + `session.created` 审计同事务；审计失败则创建失败并清理：关闭内核会话、吊销凭据、释放槽位）、`closeRecord`（吊销 + 状态 + 保存点内审计 `session.closed`）、`interruptInstance`（吊销 + 状态 + 保存点内审计 `session.interrupted`）、内核 `permission.requested` 事件（审计 `kernel.permission-rejected`，载荷只含会话 id 与决定，alert 包装）。会话事件追加、进程内状态、投递、内核调用、监听器一律在事务之外。
- 依赖注入：各服务构造参数增加可选 `tx?: Transactor`（缺省 `directTransactor`）。

### 数据库实现与工具（packages/db）

- `PgAuditSink(db)`：`withTenant(event.tenantId, insert)`，载荷用 `auditPayload`。
- `PgAuditReader(db)`：`rows(tenantId)` 按序号读取（含 `atMicros`）。
- `audit-cli.ts`（`pnpm audit:verify [--tenant <code>]`）：用应用角色连接（`DATABASE_URL_APP` 或 `DATABASE_URL_APP_FILE`，本地缺省读 compose `.env`），逐租户 `withTenant` 读取并校验；输出每个租户的结果，任一不完整退出码 1。
- server 组合根：`composeServices` 不再接收外部 `AuditSink`，内部使用 `PgAuditSink`（结构化日志同时记一条只含类型与对象的事件，便于运维检索）；测试通过可选参数注入失败的审计以验证回滚。

### 接口
无新增 HTTP 接口（查询在 2.10）。OpenAPI 为受 AC4 影响的操作登记 503（审计不可用）。closeSession 属于 AC5 例外，不登记 503。

## 接口改动
internal.yaml：createTenant、createMember、setMemberStatus、setMemberTenantRoles、createSpace、setSpaceStatus、setSpaceKernel、putSpaceMember、putInstructions、restartInstance 登记 503（createSession、decideApproval 已登记）。

## 数据改动
迁移 0006_audit：`audit_events` 表、链触发器与只追加触发器；`grant insert (id) on tenants to guling_app`（创建租户时由应用生成 id，以便在该租户的环境事务中写审计）。

## 安全与隐私影响

| 项 | 措施 | 验证 |
|---|---|---|
| 篡改 | 只追加触发器；哈希由数据库计算；链校验定位 | 隔离测试（修改 / 删除 / 插入各一） |
| 审计失败 | 环境事务回滚业务变更；系统侧动作只回滚审计并告警 | 隔离测试（注入失败） |
| 跨租户 | 环境事务内拒绝其他租户；审计行 RLS | 隔离测试 |
| 并发 | 租户级咨询锁；序号连续 | 隔离测试（并发 20 条） |
| 载荷 | 不含正文与秘密；指令文本只记哈希 | 单测 |
| 绕过触发器后重算后续链、追加、截断 | 链本身无法发现，R14，步骤 4.5 每日签名根哈希（之后仍有最长一天的窗口） | 记录 |
| 例外路径审计缺失 | alert 日志 `audit.write-failed`，运维监控 | 单测 + 记录 |
| 嵌套 / 派生调用破坏事务 | 嵌套调用报错；事务内不派生后台任务 | 隔离测试 |

## 被否决的更简单方案
- 继续写结构化日志：不满足只追加与可校验（REQ-AUD-001）。
- 应用计算哈希：应用角色可写入任意哈希（ADR-0016）。
- 显式工作单元参数：全部仓储签名改变（ADR-0016）。

## 需要同步的文档
- arc42 `08-crosscutting.md` 8.7：数据库内计算、环境事务、链按租户、例外规则、R14、session_events 由 4.5 覆盖。
- `11-risks.md`：新增 R14（含 session_events）；进展日志里"审计在提交之后写"的残余风险标记为已消除。
- `docs/05-database/design.md`：表清单 0006；审计原则；tenants 的 id 插入授权。
- `docs/07-operations/README.md`：`pnpm audit:verify`；`audit.write-failed` 告警监控要求。
- `PRD-approval-audit.md` REQ-AUD-001：注明会话事件全文不上链与 4.5 覆盖。
- 路线图：2.8 状态；4.1 加"登录审计"；4.5 加"每日签名摘要覆盖 session_events"。
- 被本规格取代的旧描述加注：`specs/004-approvals/design.md`（先审计、插入失败补记 request-failed、reopen）、`specs/004-approvals/spec.md` AC7、`specs/002-tenancy-identity/design.md` 审计段、`specs/003-runtime-sessions/spec.md` 中"审计在提交后写"。
- 根目录 `package.json` 增加 `audit:verify` 脚本；ADR 索引状态。

## 验证方式

测试名以 REQ 编号开头。
- `pnpm test`：`packages/core/test/audit.test.ts`（已知答案向量；校验：完整、修改、删除首行与中间行、插入、未知算法；载荷键排序；系统侧告警包装含同步抛错）；现有 tenancy / approvals / sessions 单测随 `Transactor` 调整，`kernel.permission-rejected` 载荷不含标题。
- `pnpm test:isolation`：`packages/db/test/audit.isolation.test.ts`（触发器分配序号与哈希且忽略调用方值；UPDATE / DELETE / TRUNCATE 被拒；数据库计算的哈希与 `verifyAuditChain` 一致；所有者绕过触发器修改 / 删除 / 插入后校验定位；并发 20 条无空洞；跨租户不可见）、`packages/db/test/ambient-tx.isolation.test.ts`（同事务提交、审计失败回滚、保存点内失败只回滚自身、跨租户拒绝、并发兄弟调用串行、嵌套调用报错、事务结束后派生工作独立）、`apps/server/test/audit.isolation.test.ts`（注入失败审计：创建租户 503 且租户不存在；停用成员 503 且成员仍 active、Web 会话与凭据未吊销；改角色 503 且未生效；修改指令文本 503 且内容不变；实例重启 503 且未排空；创建会话失败并完成清理；`ask_user` 返回工具错误且无待办；待办处理 503 且仍 pending；会话关闭仍生效并告警）。
- `pnpm stack:up && pnpm stack:smoke`：新增"审计链校验"（在其他检查完成之后，于 server 容器内运行 `audit:verify --tenant <演示租户>`，要求条数大于 0 且链完整）。只校验演示租户：隔离测试会在自己的临时租户上故意制造篡改，测试结束时（所有者禁用触发器后）删除这些租户的审计行；生产库不运行隔离测试。

## 修订记录

- 2026-11-13（实现后安全与一致性审查，autonomous）：
  - 会话关闭 / 中断：凭据吊销先单独提交，再在事务中写状态与保存点审计（吊销不随状态写入失败而回滚）。
  - 同租户嵌套 `inTenant` 改为拒绝（内层可能吞掉自己的审计失败而随外层提交）。
  - 事务显式声明 `READ COMMITTED`（链头读取依赖它）；`withPlatform` 在租户事务内只允许访问 tenants 与 `auth_*` / `ops_*` 函数（注释约束）。
  - `kernel.permission-rejected` 每会话每分钟至多一行，载荷带被合并的次数；早到事件丢弃的若是权限请求，记 alert。
  - 审计写入失败记 `audit.write-failed`（只带原因类型与代码，不带 pg 的 detail——其中可能含整行载荷）。
  - 引导脚本：创建租户与管理员写 `tenant.bootstrapped` / `member.bootstrapped`，应急重置写 `member.break-glass-reset`（同一所有者事务）。
  - 冒烟的链校验在其他检查之后运行，要求条数大于 0；`audit:verify` 输出完整链头哈希与中文原因。

## 修订记录（规格 020，步骤 4.3b，2026-11-15）

- **指令审计载荷**（AC6 修订）：`instructions.updated` 不再记指令文本的 SHA-256，改为租户 KEK 自带的 HMAC 密钥（Transit `transit/hmac/guling-tenant-<id>`）计算的 HMAC：载荷 `after` 为 `{ hmacSha256, kekVersion, bytes }`（base64 MAC、HMAC 的 KEK 版本、UTF-8 字节数），不含原文。HMAC 在业务事务之前取得，Transit 不可用即 503 `crypto-unavailable`，内容与审计都不变（`apps/server/test/crypto-fail-closed.isolation.test.ts`、`packages/core/test/workspace.test.ts`）。剩余风险见规格 020 设计 L8（`min_decryption_version` 提高后旧版本 HMAC 不可再校验）。
- **服务角色不能直接写 `crypto.*` 与 `data.reencrypted`**：`audit_events` 的守护触发器拒绝；这两类审计只由所有者函数（`dek_insert`、`ops_dek_rewrap`、`ops_dek_retire_current`、`ops_backfill_window`、`backfill_audit`）在同一事务写入。审计链格式不变，`audit_events` 不加密（ADR-0016、ADR-0025）。
