---
status: approved (autonomous, 2026-11-15)
spec: 027-data-lake-views
adrs: [ADR-0032, ADR-0018, ADR-0019, ADR-0022, ADR-0024, ADR-0028, ADR-0029, ADR-0030, ADR-0031]
---

# 数据湖连接器 设计

## 方案

### 总览

```
内核 ──MCP──▶ data-plane（PEP：PDP → 每日上限 → 连接器 → 聚合复核 → 裁剪 / 句柄化 → 输入防护 → 审计；代生成 lake 指标与事件）
                 │ 连接器令牌（+ level）
                 ▼
             connector-lake（单副本：目录自检、参数校验、模板编译、按 level 选角色、统计披露控制、小时预算）
                 │ PostgreSQL 协议；每次 begin read only + SET LOCAL 并核对；每个数据集自己的 L1 / L2 / L3 角色
                 ▼
             数据湖：ods → std → svc_<数据集>（服务视图，列级授权）
```

- 古灵侧不改访问策略。PDP 照旧按"用途 × 工具级别 × 读写 + 个体标识参数 + 范围"判定（规格 017）。
- 数据湖侧的规则集中在连接器：一份声明式目录同时生成 `_meta.guling`、参数校验、SQL、格表取值域与授权期望。
- 总线的通用增强：令牌 `level`；`CONNECTORS.statistical`；`_meta.guling.aggregate`（含 `grid`）复核；`_meta.guling.revision`；连接器错误码与 `sourceRole`；统计型连接器的每日上限（迁移 0026）；由 data-plane 代生成的指标与事件。

### 数据湖替身（`deploy/compose/lake/`，profile `dev`）

- **服务 `lake-synthetic`**：镜像与平台 `postgres` 相同（`pgvector/pgvector:0.8.1-pg17`），只读根文件系统 + 数据卷、最小能力（同平台数据库）、`mem_limit: 256m`。
  - 只接内部网络 `lake`（`172.30.70.0/24`，`ip_range` `.128/25`）：`lake-synthetic` `.10`、`connector-lake` `.20`、`dev-ports` `.80`（只转发 5432 到宿主回环地址的固定端口，供隔离测试；仅本地）。
  - `pg_hba`：每个分级角色只能从 `172.30.70.20/32` 连接其数据集所在库；所有者只从容器内套接字与 dev-ports 地址连接；SCRAM。
  - `/run/secrets` 中的所有者口令与六个角色口令为 `tools/stack/test/compose-secrets.test.ts` 登记的例外（只在 profile `dev`、只含合成数据的数据库）。
- **初始化脚本**（只在空数据卷时执行）：
  - `00-zones.sql`：schema `ods`、`std`、`ref`；`std.patient`、`std.encounter`、`std.discharge_note`、`ref.icd`，带 `dataset` 列。`REVOKE ALL ON SCHEMA public, ods, std, ref FROM PUBLIC`；`REVOKE TEMP, CREATE ON DATABASE … FROM PUBLIC`。
  - `10-seed.sql`：`demo1`、`demo2` 各以固定种子（`setseed`）与 `generate_series` 生成约 2000 名患者、5000 次就诊（2026-01 至 2026-06）、每次出院一份小结：
    - 姓名 = `测试` + 天干 + 两位序号；病历号 `SYN` + 8 位数字（已登记的出域格式 `synth-mrn`）；就诊号 `SYE` + 8 位数字；
    - 病区 `C3` / `R2` / `E5`；诊断组 6 个（固定词表）；年龄段 `18-39` / `40-59` / `60-79` / `80+`；特殊病种以 `special_flag` 模拟；
    - 小结由固定句式拼接，含合成姓名与诊断，无证件号、手机号、住址；
    - 诊疗组 `care_team` = 序号 mod 3；
    - **假名 `pid`**：种子化的随机排列中的序号（不用杂凑；规格 021：合成生成器内的非密码用途）。
  - `20-views.sql`：`svc_demo1`、`svc_demo2` 中四个服务视图（见"合成目录"），按 `dataset` 过滤；`svc_fault.slow`（`select pg_sleep(10)`），只授予 `lake_demo1_r1`，供超时测试。
  - `30-roles.sh`：从 `/run/secrets` 读口令，建 `lake_demo1_r{1,2,3}`、`lake_demo2_r{1,2,3}`（`LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`，不授予任何角色成员关系），按"期望授权"逐列 `GRANT SELECT (列…)`；只对本数据集 schema 授予 `USAGE`。不安装 `dblink` / `postgres_fdw` / `file_fdw`。
- `pnpm stack:reset` 后按种子重建，内容相同。

### 生产连接

- **数据源** `LAKE_SOURCES`（环境变量 / ConfigMap，JSON，不含口令）：

  ```ts
  interface LakeSource {
    name: string;                 // ^[a-z][a-z0-9-]{1,30}$
    synthetic: boolean;           // only with LAKE_ALLOW_SYNTHETIC=1
    host: string; port: number; database: string;
    schema: string;               // ^svc_[a-z0-9_]{1,40}$ — one dataset per source
    tls: null | { caFile: string; servername: string };   // non-null when !synthetic; TLS 1.3
    roles: { L1: string; L2: string; L3?: string };       // this dataset's own login roles
  }
  ```

- **租户绑定** `LAKE_TENANTS`：`[{ tenant: '<uuid>' | '*', source, rowScope: 'none' | 'space-only' | 'synthetic-team' }]`。启动校验：
  - `*` 至多一条且只指向合成数据源；非合成数据源至多一个租户；
  - `space-only`、`synthetic-team` 只用于合成数据源；
  - 未设置 `LAKE_ALLOW_SYNTHETIC=1` 时出现任何合成数据源或 `*` → 拒绝启动；
  - 本地栈：两个合成数据源 `synthetic-demo1`、`synthetic-demo2`，绑定 `[{ tenant: '*', source: 'synthetic-demo1', rowScope: 'synthetic-team' }]`。
- **口令**：OpenBao KV `platform/data/connector-lake/sources/<name>`（字段 `L1`、`L2`、`L3?`），经 `packages/secrets` 读取（只信任 OpenBao CA、TLS 1.3），进程内缓存；读取失败即该数据源停用。
- **OpenBao 专用监听**（修订 ADR-0024 / 0030，规格 019 / 025 设计已追加修订记录）：
  - compose：OpenBao 增加 `listener "tcp"`，`address = "172.30.71.73:8200"`、`tls_min_version = "tls13"`，证书 SAN 为 IP `172.30.71.73`（PKI 角色 `openbao-server` 的允许 SAN 加上该地址）；该地址在新内部网络 `connsecrets`（`172.30.71.0/24`），成员只有 `openbao` `.73` 与 `connector-lake` `.20`；
  - AppRole `connector-lake`：`token_bound_cidrs` 与 `secret_id_bound_cidrs` 为 `172.30.71.20/32`，`token_no_default_policy`；
  - 策略 `connector-lake`：`platform/data/connector-lake/sources/*` 只读，并继承四个服务公共片段中对 `platform/metadata/*`、`delete`、`destroy` 的显式拒绝；
  - Helm：OpenBao Pod 的专用端口 `8203`（TLS，SAN 为 OpenBao 的固定 ClusterIP）；NetworkPolicy 只允许 `connector-lake` 的 Pod 访问 `openbao:8203`，不允许访问 `8200`；Kubernetes 认证角色 `connector-lake` 绑定其服务账号。
- **连接池**：每个（数据源 × 角色）一个 `pg.Pool`：`max: 2`、`connectionTimeoutMillis: 2000`、`idleTimeoutMillis: 30000`、`application_name: guling-lake`；非合成数据源 `ssl: { ca, servername, rejectUnauthorized: true, minVersion: 'TLSv1.3' }`。
- **执行**（安全审查 M6）：

  ```sql
  begin read only;
  set local statement_timeout = '5s';
  set local idle_in_transaction_session_timeout = '10s';
  set local transaction_read_only = on;
  set local search_path = pg_catalog;
  select current_setting('statement_timeout'), current_setting('transaction_read_only'),
         current_setting('search_path'), current_setting('idle_in_transaction_session_timeout');
  -- must read back '5s', 'on', 'pg_catalog', '10s'; otherwise rollback and refuse
  <template query>;
  commit;
  ```

  - 读回不符 → `rollback`、销毁连接、`ToolFailure('数据湖暂不可用', 'lake-unavailable')`，标准输出 `lake.session-settings`。
  - 任何错误 `rollback`，超时与连接错误以 `release(true)` 销毁连接；总时限 8 秒。数据库错误文本不回显。

### 视图目录（`apps/connectors/data-lake/src/catalog.ts`）

```ts
type Level = 'L0' | 'L1' | 'L2' | 'L3';
type Category = 'reference' | 'organisation' | 'demographic' | 'encounter' | 'diagnosis' | 'lab' | 'medication'
  | 'identity' | 'special' | 'free_text' | 'pseudonym';
interface Column { level: Level; category: Category; identifier?: string; quasi?: boolean; values?: string[] /* dimension domain */ }
interface View { subject: 'reference' | 'deidentified' | 'person'; columns: Record<string, Column>; unit?: string; scopeColumn?: string }
type Param =
  | { kind: 'enum'; values: string[]; required: boolean }
  | { kind: 'month'; required: boolean }
  | { kind: 'codePrefix'; required: boolean }
  | { kind: 'handle'; entity: string; required: boolean };
interface Filter { param: string; column: string; op: 'eq' | 'gte' | 'lte' | 'prefix' }
interface RowsTemplate {
  mode: 'rows'; view: string; title: string; description: string;
  params: Record<string, Param>; filters: Filter[];
  output: Record<string, { column: string; maxChars?: number }>;
  orderBy: string[]; maxRows: number;
}
type Dim = { key: string; column: string } | { key: string; column: string; months: [string, string] };
interface AggregateTemplate {
  mode: 'aggregate'; view: string; title: string; description: string;
  params: Record<string, Param>; filters: Filter[];
  dims: Dim[];
  metrics: Record<string, { fn: 'avg'; column: string; topCode: number }>;
  minCell: number; base: number; maxCells: number;
}
interface Catalog { revision: string; views: Record<string, View>; templates: Record<string, RowsTemplate | AggregateTemplate> }
```

- `checkCatalog(raw)` 只接受上述结构（多余键即拒绝），通过后深冻结；不合法即抛错，连接器拒绝启动。检查项：
  - 名称与标识符正则；视图与列存在；类别下限；视图规则（规格 AC4）；
  - 参数：名称满足 mcp-kit 规则，非句柄参数不触发标识参数词表；`enum` 取值 1–64 个、每个 ≤ 32 字符；
  - **过滤与排序列**（M3）：级别 ≤ 服务级别（聚合 L1；`reference` 行级为工具级别；`person` 行级 L2）；不为 `special` / `free_text`；`identity` 列只允许标识列，且只能经 `handle` 参数过滤或作排序；
  - 月份参数只用于 `gte` / `lte` 成对构成区间（运行时检查 ≤ 12 个月）；`prefix` 只用于 `codePrefix`；
  - 行级：`person` 视图输出列一律 ≥ L2，准标识列 ≤ 4，`maxRows` ≤ 8；`reference` ≤ 20；`maxChars` ≤ 300；不输出 `scopeColumn`、`pseudonym` 列；
  - 聚合：视图为 `deidentified`；维度 1–2 个，每个维度为带 `values` 的列，或为月份列且 `months` 引用一对月份参数；维度与过滤器涉及的准标识列（去重）≤ 3；不用 `special`；度量为数值列且必须有 `topCode`（正整数）；`minCell` ≥ 10、`base` ≥ 5、**`minCell % base === 0`**；最大格表（取值域乘积 × 12）≤ `maxCells` ≤ 60；不得有 `handle` 参数；
  - 工具名 `lake_<模板>` 满足总线规则且不在平台禁止清单。
- **派生 `_meta.guling`**（`toolMeta`）：
  - 行级：`kind: 'read'`；`level` = 输出列最高级别；`fieldLevels` = `rows[].<键>` → 列级别，另加 `truncated`（`person` L2、`reference` L0）；`identifiers`；`handleParams`；`revision`。
  - 聚合：`kind: 'read'`；`level: 'L1'`；`aggregate: { cells: 'cells', count: 'n', grid, metrics, totals: ['total'], minCell, base }`，`grid` 由维度生成：枚举维度为 `{ key, values, collapsedBy? }`（若存在对同一列的 `eq` 过滤，则 `collapsedBy` 为该参数），月份维度为 `{ key, months: [起参数, 止参数] }`；`revision`。
- **期望授权**（`expectedGrants`）：每列，`Ln` 角色应可读当且仅当 `列级别 ≤ Ln`，或（`n ≥ 2` 且为标识列）。
- **授权自检**（`grants.ts`）：以每个角色的连接执行只读的目录查询，`problem` 固定码：
  - `superuser`：`rolsuper` 或 `rolbypassrls`；
  - `membership`：`pg_auth_members` 中 `member = current_user` 有任何行；
  - `database`：`has_database_privilege(current_database(), 'CREATE')` 或 `'TEMP'`；
  - `write`：任一目录视图有 `INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER`，或其 schema 有 `CREATE`；
  - `schema-usage`：除本数据源 schema、`pg_catalog`、`information_schema` 外任一 schema 有 `USAGE`；
  - `extension`：`pg_extension` 含 `dblink`、`postgres_fdw`、`file_fdw`；
  - `column-over` / `column-under` / `missing-column`：`has_column_privilege` 与期望不等，或列不存在；
  - `connect` / `session-settings`：无法登录或 M6 的读回不符。
  - 数据源初始为停用；首次全部通过后启用；之后任一失败即停用、一致后恢复。停用时调用返回 `ToolFailure('数据湖数据源已停用', 'lake-source-disabled')`。

### 合成目录（`apps/connectors/data-lake/catalog/synthetic.json`，`revision: syn-1`）

| 视图 | 主体 | 列（级别 · 类别 · 标记） |
|---|---|---|
| `icd_dictionary` | reference | `code`、`title`、`chapter`：L0 · reference |
| `deid_encounters` | deidentified（`unit: pid`） | `pid` L1 · pseudonym；`ward` L1 · organisation · 准 · 值域 `C3,R2,E5`；`adm_month` L1 · encounter · 准；`age_band` L1 · demographic · 准 · 值域 4 段；`sex` L1 · demographic · 准 · 值域 `男,女`；`dx_group` L1 · diagnosis · 值域 6 组；`los_days` L1 · encounter |
| `encounters` | person（`scopeColumn: care_team`） | `patient_key` L3 · identity · 标识 `patient`；`encounter_key` L3 · identity · 标识 `encounter`；`name` L3 · identity；`sex`、`age_band`、`ward`、`admitted_on` L2 · 准；`los_days`、`dx_code`、`dx_group` L2；`special_flag` L3 · special；`care_team` L2 · organisation |
| `discharge_notes` | person（`scopeColumn: care_team`） | `patient_key`、`encounter_key` 标识；`discharged_on` L2 · encounter；`note` L3 · free_text；`care_team` L2 |

| 模板（工具） | 模式 · 视图 | 参数与过滤 | 输出 | `_meta.guling` |
|---|---|---|---|---|
| `icd_lookup` | rows · `icd_dictionary` | `prefix`（codePrefix，必填）；排序 `code` | `rows[]: { code, title }`、`truncated`；≤ 20 行 | L0 |
| `admission_stats` | aggregate · `deid_encounters` | `from`、`to`（必填）、`ward`（可选，`eq ward`）、`dx_group`（可选） | 维度 `ward` × `adm_month`：`cells[]: { ward, month, n }`、`total` | L1；grid `[{ ward, values: [C3,R2,E5], collapsedBy: 'ward' }, { month, months: ['from','to'] }]`；10 / 5；≤ 36 格 |
| `los_stats` | aggregate · `deid_encounters` | `from`、`to`（必填）、`sex`（可选） | 维度 `dx_group` × `age_band`：`cells[]: { dxGroup, ageBand, n, avgLos }`、`total`；`avgLos` 对 `least(los_days, 30)` 计算 | L1；grid 6 × 4 = 24；metrics `avgLos`；10 / 5 |
| `encounter_list` | rows · `encounters` | `ward`（必填）、`from`、`to`（必填）、`dx_group`（可选）；排序 `admitted_on, encounter_key` | `rows[]: { patient, encounter, name, sex, ageBand, ward, admittedOn, losDays, dxCode }`、`truncated`；≤ 8 行 | L3；`name` L3，其余 L2，`truncated` L2；`identifiers` `rows[].patient → patient`、`rows[].encounter → encounter` |
| `discharge_notes` | rows · `discharge_notes` | `patient`（handle，必填）；排序 `discharged_on desc` | `rows[]: { encounter, dischargedOn, note }`（`note` ≤ 300 字）、`truncated`；≤ 3 行 | L3；`note` L3、`dischargedOn` L2；`identifiers` `rows[].encounter → encounter`；`handleParams` `patient → patient` |

- 过滤与排序列核对（M3）：`admission_stats`、`los_stats` 的列均为 L1；`encounter_list` 过滤 `ward`、`admitted_on`、`dx_group`（L2），排序含标识列 `encounter_key`（允许）；`discharge_notes` 经句柄参数过滤 `patient_key`、排序 `discharged_on`（L2）。
- 准标识：`encounter_list` 输出 4 个；`admission_stats` 2 个；`los_stats` 3 个（`age_band`、`sex`、`adm_month`）。
- 结果长度（最大数据量、L3 标记计入）：`encounter_list` 约 1450 字；`admission_stats` 36 格约 1400 字；`los_stats` 24 格约 1250 字；`discharge_notes` 约 1050 字。测试逐个断言 ≤ 2000。

### 模板编译（`compile.ts`，纯函数）

- 输出 `{ sql, values }`；标识符 `"…"` 引号并经正则复核；值一律 `$n`。`eq` → `=`；`gte` / `lte` → `>=` / `<=`（月份转为当月首日 / 末日）；`prefix` → `like $n || '%'`（值已限定为编码字符集）。
- **投影**：行级模板中，级别 > 可见级别的非标识列、（可见级别 < L2 时的）标识列，编译为 `null::text as "<键>"`。
- **范围**：`synthetic-team` 且 `own` → `"care_team" = $n`，值 = `sha256(tenantId + ':' + memberId)` 首字节 mod 3（同规格 011；只用于合成数据源，规格 021 登记为非密码用途例外）。`space-only` 的 `own`、`none` 的任何范围在编译前拒绝（`lake-scope`）。
- **行级**：`select <投影> from "<schema>"."<view>" where <过滤> order by <固定列> limit <maxRows + 1>`。
- **聚合**：同一只读事务中三条语句：
  - 格：`select <维度>, count(distinct "<unit>") as n, avg(least("<col>", $top)) … where <过滤> group by <维度>`；
  - 查询集：`select count(distinct "<unit>") from … where <过滤>`；
  - 全集：`select count(distinct "<unit>") from "<schema>"."<view>"`（按数据源缓存 10 分钟）。
- 句柄参数：总线已把 `lake:patient` 句柄解析为病历号；范围外与不存在统一 `ToolFailure('未找到患者', 'lake-not-found')`。
- 快照测试锁定每个模板在各可见级别下的 SQL。

### 统计披露控制（`sdc.ts`，纯函数）

```ts
function disclose(q: { rows: Row[]; population: number; universe: number }, t: AggregateTemplate, args: Args): Result | Refusal {
  const grid = expandGrid(t, args);                       // every combination of dimension values (eq-filtered dims collapsed, months in range)
  if (grid.length > t.maxCells) return refuse('lake-too-large');
  const complement = q.universe - q.population;
  if (q.population < t.minCell || (complement > 0 && complement < t.minCell)) return refuse('lake-narrow');
  const byKey = indexRows(q.rows);                         // rows whose dimension values are outside the domain are dropped (counted for the log)
  let suppressed = 0;
  const cells = grid.map((g) => {
    const r = byKey.get(key(g));
    const n = r?.n ?? 0;                                   // missing combination = 0 people
    if (n < t.minCell) { suppressed++; return { ...g, n: null, ...nullMetrics(t) }; }  // 0 and 1–9 look the same
    return { ...g, n: roundTo(n, t.base), ...round1(r!.metrics) };
  });
  return { cells, total: suppressed > 0 ? null : roundTo(q.population, t.base), suppressed };
}
const roundTo = (n: number, base: number) => Math.floor(n / base + 0.5) * base;
// minCell % base === 0 and n ≥ minCell  ⇒  roundTo(n) ≥ minCell (e.g. minCell 10, base 5: 10→10, 12→10, 13→15).
// A counter-example without the rule: minCell 12, base 5, n 12 → 10 < 12 — hence the check in checkCatalog and toolMetaProblem.
```

- 拒绝文本：`lake-narrow` "查询范围过窄，结果不予返回"；`lake-too-large` "结果过大，请缩小时间范围"。

### 小时预算（`budget.ts`，连接器内存，单副本）

- 60 分钟滑动窗口：`(tenantId, sessionId)` ≤ 100 次；`(tenantId, memberId)` ≤ 300 次；`(tenantId, memberId)` 过窄 ≥ 5 次 → 该成员聚合模板暂停 60 分钟（`lake-paused`）。键数 ≤ 10000（LRU）。重启清零（每日上限在数据库中，见下）。
- 在参数校验之后、查询之前计数；被拒的调用也计数。

### 连接器结构（`apps/connectors/data-lake`，`@guling/connector-data-lake`）

```
src/catalog.ts  src/compile.ts  src/sdc.ts  src/budget.ts  src/bindings.ts
src/driver.ts   src/grants.ts   src/tools.ts  src/main.ts
catalog/synthetic.json
```

- 依赖：`@guling/mcp-kit`、`@guling/secrets`、`zod`、`pg`（工作区已锁定 8.16.3）。不新增第三方包。`connectors-boundaries` 只对该包另允许 `pg` 与 `@guling/secrets`。
- `LakeDriver` 端口：`query(source, role, statements, signal)`、`checkGrants(source, role, expected)`；单测以假驱动注入。
- **处理顺序**：令牌上下文（含 `level`）→ 租户绑定 → 数据源启用 → 小时预算 → 范围模式 → 编译 → 选角色 → 查询（M6）→ 截断标记 / 统计披露控制 → 返回结构化结果与 `_meta.guling.sourceRole`。失败抛带码 `ToolFailure`。
- **错误码**：`lake-unbound`、`lake-source-disabled`、`lake-unavailable`、`lake-scope`、`lake-narrow`、`lake-too-large`、`lake-budget`、`lake-paused`、`lake-not-found`、`lake-invalid`（月份区间不合法、未声明的参数；2026-11-22 实施增加）；参数类型校验失败由 mcp-kit 返回（`invalid`）。
- 加固：只读根文件系统、非 root、`cap_drop: [ALL]`、`no-new-privileges`、`mem_limit: 256m`、`pids_limit: 128`、副本 1。

### 总线改动（`packages/core`、`packages/mcp-kit`、`apps/data-plane`）

- **令牌 `level`**：`ConnectorClaims.level = d.allowedLevel`（读与写执行）；mcp-kit `CallerContext.level` 必需，缺失或非法 401。
- **`CONNECTORS.statistical` 与 `l0Tools`**：`validateRegistrations` 接受可选布尔 `statistical` 与工具名数组 `l0Tools`（只允许与 `statistical` 同用，每项满足工具名正则）；`CatalogEntry.statistical`。收录时：统计型连接器的 `level === 'L1'` 工具未声明 `aggregate` → 不收录（`problem: statistical-without-aggregate`）；`level === 'L0'` 且不在 `l0Tools` 中 → 不收录（`problem: statistical-l0-not-allowed`）。`lake` 为 `l0Tools: ['icd_lookup']`。compose 与 chart 为 `lake` 写死 `statistical: true` 与 `l0Tools`（chart 模板按连接器名强制，values 不能关闭或扩充 `l0Tools`；扩充须改模板并经安全审查）。
- **`aggregate` 收录校验**（`toolMetaProblem`）：`cells`、`totals[]` 为字段路径；`count`、`metrics[]`、`grid[].key` 为键名且互不重复；`grid` 1–3 项，`values` 1–64 个字符串，`collapsedBy` / `months` 引用的参数在输入结构中存在；读工具；与 `identifiers` / `handleParams` 互斥；`minCell` 10–1000、`base` 5–100、`minCell % base === 0`；`metrics` ≤ 8、`totals` ≤ 4。
- **`checkAggregate(structured, decl, args)`**（`shape` 中，规格 024 的中和之后、裁剪之前）：
  - 期望格数 = Π（`collapsedBy` 参数非空 ? 1 : `values.length`；月份维度 = 起止参数之间的月数，参数不是 `YYYY-MM` 或超过 12 个月即违规）；≤ 500；
  - `cells` 为数组且长度等于期望；每个元素为对象，键集合恰为 `grid[].key ∪ {count} ∪ metrics`（缺键或多键均违规）；维度值在取值域内（收拢维度等于参数值，月份在区间内），组合不重复；
  - `count` 为 `null` 或安全整数、≥ `minCell`、`% base === 0`；`count === null` 时度量全为 `null`；度量为有限数或 `null`；
  - `totals` 处为 `null` 或满足计数条件；
  - 违规 → 判定 deny（`REASON.aggregate = '聚合结果未满足最小格要求'`），结果作废，`tool.called` 记 `aggregate: { violation: true }`，事件 `pep.aggregate-violation`（alert）。
- **`sourceRole` 核对**：统计型连接器的结果必须带 `_meta.guling.sourceRole ∈ {L1, L2, L3}` 且 ≤ `max(L1, level)`；缺失或越级 → deny（"服务暂不可用"）与 `pep.pdp-invalid` 同级告警（`lake.source-role-invalid`）。
- **每日上限**（`packages/core/src/statistical-budget.ts`，新；data-plane 组合根装配；迁移 0026）：
  - PDP 判定为 allow / redact 之后、调用统计型连接器之前，执行一条语句：

    ```sql
    insert into connector_usage (tenant_id, connector, day, subject, calls)
    values ($1, $2, (now() at time zone 'UTC')::date, 'tenant', 1),
           ($1, $2, (now() at time zone 'UTC')::date, 'member:' || $3, 1)
    on conflict (tenant_id, connector, day, subject) do update set calls = connector_usage.calls + 1
    returning subject, calls, narrow;
    ```

  - 成员 `calls > 300`、租户 `calls > 5000` → deny（"今日数据湖查询已达上限"）；成员 `narrow ≥ 10` 且工具声明了 `aggregate` → deny（"今日过窄查询次数过多，统计查询已暂停"）。
  - 连接器返回 `<连接器>-narrow` 错误码后，`update … set narrow = narrow + 1` 成员行。
  - 语句失败 → deny（"服务暂不可用"）。每天首次计数时删除 31 天前的行（同一租户）。
- **`revision`、错误码、审计字段**：`CatalogEntry.revision`；`HttpConnectorInvoker` 读取并按正则校验 `_meta.guling.errorCode`、`sourceRole`；`tool.called` 增加 `revision`、`connectorError`、`level`、`sourceRole`、`aggregate`。
- 不改：`decide()`、`ACCESS_POLICY`、`auth_tool_context`、句柄与披露路径。

### "判定正确"的期望表（`apps/connectors/data-lake/test/decision-matrix.test.ts`）

- **装配**：真实 `ToolBusService`（`rulePdp`、真实 `redact`、句柄服务与每日上限存储的内存替身）+ 真实目录收录（`RegistryCatalog`，`lake` 登记为统计型）+ 真实 `lake` 连接器（假 `LakeDriver`：按投影返回固定行，记录角色与 SQL）。
- **期望表**写在 `decision-matrix.expected.ts`，与实现分开；修改须经安全审查。根会话部分（策略 v1 / v2 / v3 相同）：

  | 模板 | clinical / qc_audit（L2） | research（L1） |
  |---|---|---|
  | `lake_icd_lookup`（L0） | allow · `level` L2 · `sourceRole` L1 · 全部可见 | allow · `level` L1 · `sourceRole` L1 |
  | `lake_admission_stats`（L1，聚合） | allow · L1 · 完整格表经复核 | allow · L1 |
  | `lake_los_stats`（L1，聚合） | allow · L1 | allow · L1 |
  | `lake_encounter_list`（L3） | redact · `sourceRole` L2 · `name` 投影为 `null` 并裁剪为 `[已裁剪：L3]` · `patient` / `encounter` 为 `lake:` 句柄 | deny · R-LEVEL · 不在 `tools/list` · 连接器未被调用 |
  | `lake_discharge_notes`（L3，句柄参数） | redact · L2 · `note` 裁剪 · `encounter` 句柄 · 输入句柄被解析为病历号 | 带 `patient`：deny ·"该用途不能按个体标识查询"（规格 017 AC4 第 6 条）；不带：deny · R-LEVEL |

  - 范围列（`lake_encounter_list`，`synthetic-team`）：`own` → SQL 含 `care_team` 条件；`space` → 无条件；clinical 正式成员紧急访问中 → 令牌 `scope: space`；授权成员紧急访问不提升。
  - `rowScope` 列：`space-only` 下 `own` → `lake-scope`（错误文本被屏蔽为固定文本，审计 `connectorError: lake-scope`）；`none` 下任何范围同上。
- **执行者部分**（4.10 合入后，T012）：

  | 执行者 | `encounter_list` / `discharge_notes` | L0 / L1 模板 |
  |---|---|---|
  | clinical · 域内 · 正式成员 | allow · `level` L3 · `sourceRole` L3 · `name` / `note` 带 `⟦L3⟧` 并入台账 · 标识仍为句柄 | allow · L1 |
  | clinical · 域内 · 授权成员 | redact · L2 | allow |
  | clinical · 可能出域 | redact · L2 | allow |
  | qc_audit · 域内 | redact · L2 | allow |
  | research · 任意 | 同根会话 | 同根会话 |
  | 任意 · L3 角色未配置 | 按 L2 投影，`sourceRole` L2 | — |

- **披露部分**（4.11 合入后，T011）：`encounter_list` 根会话 → 每个新生成的 `lake:patient` / `lake:encounter` 句柄各一条披露；`discharge_notes`、聚合、字典 → 无；执行者 → 登记在子会话名下。
- **统计披露控制表**（`sdc.test.ts`）：全集 2000、过滤后 9 → `lake-narrow`；过滤后 1995（互补 5）→ `lake-narrow`；过滤后 = 全集 → 不因互补拒绝；查询无行的组合 → 出现在格表中且为 `null`；格人数 0 / 4 / 9 → `null`（三者结果逐字相同）；10 / 12 → 10；13 → 15；有一格被抑制 → `total: null`；全部抑制 → 全 `null`、非错误；住院日 90 的离群值截顶为 30 后求平均；等值过滤的维度收为一个值。
- **聚合复核表**（`packages/core/test/tool-bus.test.ts`）：`n: 9`、`n: 11`、`n: '10'`、缺 `n`、`n: null` 而 `avgLos: 3.2`、`total: 7`、格数少一个 / 多一个、维度组合重复、维度值不在取值域、月份越界、多余键（如 `pid`、`note`）、`cells` 不是数组、`from` 不是月份 → deny；合规 → 原判定不变。另：统计型连接器的 L1 工具无 `aggregate` → 不收录；统计型连接器的 L0 工具不在 `l0Tools` 中 → 不收录（`l0Tools` 中的 `icd_lookup` 照常收录）；`minCell` 12 / `base` 5 → 收录拒绝。

### 遥测（data-plane 代生成；规格 026 设计已追加修订记录）

连接器不发送遥测。data-plane 依据调用上下文（工具、成员、租户）、`connectorError` 与 4.7 的 `Server-Timing`（`guling;dur=<毫秒>;desc=<结果码>`）生成：

| 指标 / 事件 | 标签 / 字段（L0 / L1） | 来源 |
|---|---|---|
| `guling_lake_queries_total` | `tool`、`outcome`（`ok` 或错误码去掉 `lake-` 前缀；`budget-daily`、`paused-daily`、`aggregate-violation`） | 每次 `lake_*` 调用 |
| `guling_lake_query_duration_seconds`（直方图） | `tool` | `Server-Timing` 的 `dur` |
| `guling_lake_cells_suppressed_total` | `tool` | 聚合复核得到的 `null` 格数 |
| `guling_lake_narrow_bursts_total` | — | data-plane 内存：同一成员 10 分钟内 `narrow` ≥ 5 时加一（每成员每 10 分钟至多一次） |
| `guling_pep_aggregate_violations_total` | `connector` | 聚合复核违规 |
| 事件 `lake.narrow-burst`（日志，不进告警目录） | `tenantId`、`memberId`、`count` | 同上；告警由下面的指标规则产生 |
| 事件 `lake.source-disabled`（告警目录 C） | `tenantId`、`tool` | 首次收到 `lake-source-disabled`（每租户每 10 分钟一次） |
| 事件 `pep.aggregate-violation`（告警目录 C） | `connector`、`tool` | 聚合复核违规 |
| 事件 `lake.source-role-invalid`（告警目录 C） | `connector`、`tool` | `sourceRole` 核对失败 |

- 告警：每个告警只有一条规则。`lake.source-disabled`、`pep.aggregate-violation`、`lake.source-role-invalid` 登记在规格 026 告警目录（级别 C），由目录生成规则，不另写；`lake-narrow-burst` 是唯一手写的 vmalert 指标规则（级别 W）：`increase(guling_lake_narrow_bursts_total[10m]) > 0`。
- 成员与租户 id 只在事件字段中（L1），不作指标标签。不记录参数、SQL、行内容。
- 连接器自身的 `lake.query`、`lake.source-check-failed`、`lake.session-settings`、`lake.out-of-domain` 只写标准输出（规格 026 偏离第 12 项：连接器不导出遥测）。数据源停用在没有调用时不告警，首次调用即告警（R50 处置中说明）。

## 接口改动

- **OpenAPI / AsyncAPI**：无。
- **`docs/04-api/mcp/guling-tools.md`**：数据湖连接器一节（五个工具、参数、输出与字段级别、错误文本与错误码）；`_meta.guling` 的 `aggregate`（含 `grid`）、`revision`，结果 `_meta.guling.errorCode` / `sourceRole`；令牌 `level`；`CONNECTORS.statistical`；PEP 的聚合复核、每日上限与拒绝原因。
- **审计载荷**（`tool.called`）：可选 `revision`、`connectorError`、`level`、`sourceRole`、`aggregate`。
- **mcp-kit**：`CallerContext.level`（必需）、`ToolFailure(message, code?)`、结果元数据 `sourceRole`、`ConnectorTool` 的 `aggregate` / `revision`。

## 数据改动

- **迁移 `packages/db/migrations/0026_connector_usage.sql`**（运行 `pnpm db:docs`）：

  | 列 | 类型 | 级别 | 加密 | 说明 |
  |---|---|---|---|---|
  | `tenant_id` | uuid | L1 | 否 | RLS 键 |
  | `connector` | text | L0 | 否 | 连接器名 |
  | `day` | date | L1 | 否 | UTC 日 |
  | `subject` | text | L1 | 否 | `tenant` 或 `member:<uuid>`（检查约束） |
  | `calls` | integer | L1 | 否 | ≥ 0 |
  | `narrow` | integer | L1 | 否 | ≥ 0 |

  - 主键 `(tenant_id, connector, day, subject)`；启用并强制 RLS；只授予 `guling_dataplane`（select、insert、update `calls` / `narrow`、delete）；`guling_app` 等其他角色无权限（规格 019 授权矩阵增加一行）。
  - 会话清理不涉及（不含会话标识）；成员删除随 5.3。
- 数据湖替身：`deploy/compose/lake/init/*`（只含合成数据，不进平台数据字典）。
- OpenBao：KV 前缀、策略与 AppRole `connector-lake`、专用监听。

## 安全与隐私影响

| 项 | 说明 | 验证 |
|---|---|---|
| 租户隔离 | 令牌租户 → 绑定 → 数据源（每个数据集独立角色）；未绑定即拒；通配与合成只在本地；计数表 RLS | 隔离 AC14-3、AC14-9；`bindings.test.ts` |
| PEP / 判定 | 策略不变；聚合复核含完整格表、键名、最小格；`sourceRole` 核对；每日上限 | 期望表；`tool-bus.test.ts`；`statistical-budget.test.ts` |
| 级别闸门（数据源） | 分级角色列级授权；按 `level` 选角色与投影；自检含成员关系、`TEMP`、扩展；启动即停用直至自检通过 | 隔离 AC14-1、AC14-2；`grants.test.ts` |
| 只读与会话设置 | 每个事务内 `SET LOCAL` 并读回核对；角色无写、无 `TEMP` | 隔离 AC14-1、AC14-7 |
| 令牌 | 新增 `level`（签名覆盖）；缺失即 401 | mcp-kit 测试 |
| 个体标识 | 标识列一律句柄化；research 无行级、无标识参数；`person` 视图输出 ≥ L2；过滤列不高于服务级别 | 期望表；`catalog.test.ts` |
| 再识别 | 完整格表、0 与 1–9 同为 `null`、查询集与互补、取整（`minCell % base === 0`）、总数抑制、维度与准标识上限、截顶平均、小时与每日预算；剩余 R49 | `sdc.test.ts`；隔离 AC14-5 |
| 行级范围 | 非合成数据源只能 `none`（行级一律拒绝） | `bindings.test.ts`；隔离 AC14-4 |
| 自由查询 | 无 SQL / 列名 / 运算符参数；标识符双重校验；值只经 `$n` | `compile.test.ts`；隔离 AC14-6 |
| 出域 | 连接器无外网；结果经总线，句柄别名与出域判定照常 | 冒烟 |
| L3 | 只在允许级别 L3（域内执行者）时取 L3 列，经规格 024 标记与台账 | T012 |
| 审计 | 每次调用 `tool.called`（含 `level`、`sourceRole`、`revision`、`connectorError`、聚合统计）；审计失败结果作废（不变） | `tool-bus.test.ts` |
| 密钥 | 口令只在 OpenBao；专用监听只在 `connsecrets` / 专用端口；AppRole 绑定 `/32`；策略只读自己的前缀 | `openbao-policies.isolation.test.ts`；冒烟 |
| 敏感数据 | 只用合成数据；姓名"测试"前缀、病历号 `SYN`；无证件号、手机号、住址 | `synthetic-data.isolation.test.ts` |
| 网络 | `connector-lake` 只在 `connectors`、`lake`、`connsecrets`；kernel 与合成连接器到不了数据湖与专用监听 | 冒烟 AC15 |
| 遥测 | data-plane 代生成，只有 L0 / L1；连接器不导出 | 规格 026 哨兵测试含 `lake` 调用 |

## 被否决的更简单方案

- **数据湖替身**：连接器内存生成（生产路径不在测试中）；平台 `postgres` 另建库（连接器进 app 网络或平台库进 `connectors` 网络，R17 / R39）；`node:sqlite`（方言不同、仍在活跃开发）；DuckDB / Parquet（新增原生依赖）。
- **查询模型**：受限 SQL（解析器依赖与差异注入面，查询集不可控）；"按列过滤"的通用工具（等价于受限 SQL）。
- **级别闸门**：只靠 PEP 裁剪（低级别调用也读出 L3 列，授权漂移无人发现）；按用途选角色（复制策略）。
- **只返回有数据的格**：缺失的格泄露"0 人"（安全审查 H1）；完整格表只多一次内存展开。
- **小时预算即可**：重启清零、按会话可绕过；每日上限放在数据库中只多一条语句，且只作用于统计型连接器。
- **从审计链推导每日用量**：data-plane 对审计表只有追加权限，按日聚合的查询在热路径上过重。
- **统计披露控制只在连接器**：连接器不被信任（ADR-0018）。
- **差分隐私噪声**：需要隐私预算与合规确认，列入 8.4 评估（R49）。
- **数据类别进入 PDP**：要升策略版本；目录自检足以表达"类别决定级别下限与过滤限制"。
- **口令文件挂载**：违背 4.3a 与规格 025。
- **连接器访问 OpenBao 的 app 网络监听**：连接器要进入 app 网络（R17），或 OpenBao 整体进入 `connectors` 网络（合成连接器也能到达）；专用监听只多一段配置。
- **租户绑定存平台数据库并由控制台维护**：试点期部署配置足够，7.7 再议。

## 风险（写入 arc42 第 11 章）

- **R49（新）统计披露控制的剩余**：
  - 跨查询差分：不同过滤条件的查询相减可缩小某格的取值范围（取整与互补保护缩小但不消除）；没有跨查询重叠控制与二次抑制；
  - 每日上限按 UTC 日、按成员与租户计数，同一租户多名成员合谋可累积查询；
  - 去标识视图的泛化质量由数据湖方保证，古灵只核对声明；
  - 行级视图的准标识随句柄进入可能出域的会话（R19 (b) 延伸；本步只对合成数据源开放行级）；
  - 最小格 10、取整 5、截顶 30 天为惯例取值，须合规确认。
  - 处置：4.9 红队针对差分与预算；合规确认阈值；差分隐私在 8.4 评估。
- **R50（新）数据湖连接器的特权**：
  - `connector-lake` 持有绑定数据源全部分级角色（含 L3）的口令。被远程代码执行时：可绕过**数据源一侧**的闸门读取该数据集全部服务视图（不含贴源区与标准区）；可把高级别值放进声明为低级别的字段——总线只按路径裁剪、不识别内容，因此对行级工具的结果无法发现；对统计型连接器的 L1 工具，总线的格表、键名与最小格复核仍然有效，只能在取值域内伪造计数。连接器无外网，数据只能经总线进入会话（再经出域判定）。
  - 授权自检只证明"授权与目录一致"，不证明"目录分级正确"。
  - 数据源停用在没有调用时不告警（连接器不导出遥测），首次调用即告警。
  - 4.12 之前 data-plane → 连接器的令牌明文（R17）。
  - OpenBao 专用监听向被攻破的 `connector-lake` 暴露完整的 OpenBao 接口，包括无需认证的 `sys/unseal`、`sys/init`、`sys/generate-root`（以及 `sys/health` 等）：可提交伪造的解封份额干扰解封流程、发起生成根令牌的尝试（仍需法定数量的份额），或探测状态。T001（规格 027 实现时）核实 OpenBao 2.4 能否按监听限制可访问的路径（如监听级的端点限制或只允许特定路径）；能则专用监听只放行登录与 `platform/data/connector-lake/*` 所需路径，不能则在 R50 中保留并以审计设备监控这些端点的调用。
  - 缓解：只在三个内部网络、只读根文件系统、非 root、单副本；L3 角色可不配置（4.10 之前不需要）；数据湖侧开启角色审计；OpenBao 审计记录口令读取；目录修改须签认与安全审查。处置：持续；7.7 评估按调用的短期数据库凭据。
- **R17 扩充**：本地 `lake` 网络的数据库连接不加密（只含合成数据）；非合成数据源强制 TLS 1.3。
- **R21 扩充**：本地 `dev-ports` 另接 `lake` 网络（只转发合成数据湖 5432；仅本地）。

## 需要同步的文档

- arc42：`05`（连接器行、`connectors-boundaries` 例外）、`07`（`lake`、`connsecrets` 网络，两个服务，OpenBao 专用监听）、`08` 8.4（数据湖分区、类别下限、统计披露控制）、8.8（密钥分布表增加 connector-lake）、`11`（R49、R50、R17、R21）。
- ADR：ADR-0018 补充；ADR-0024、ADR-0030 的修订文本（ADR-0032 接受时写入）；ADR-0031 补充（数据湖指标与告警由 data-plane 代生成）；ADR 索引。
- 规格 019 设计：专用监听、PKI 允许 SAN、AppRole 与策略、授权矩阵中的 `connector_usage`、引导播种清单与泄漏扫描（已追加修订记录，实现时写入正文）。
- 规格 021 设计：原语清单（已增补三行）。
- 规格 025 设计：`connectors[]` 的配置、ConfigMap、服务账号、OpenBao 专用端口与 NetworkPolicy、schema 拒绝合成数据源与 `*`、`statistical` 强制（已追加修订记录）。
- 规格 026 设计：data-plane 指标名白名单、事件、告警规则（已追加修订记录）。
- 规格 024 期望表（4.10 实现时若本步已合入）。
- 路线图：4.8 / 4.10 / 4.11 / 7.7 / 8.4 行文字（已改）；4.8 状态；进展日志。
- `PRD-data-plane.md` REQ-DP-007 注记；`PRD-tenancy.md` REQ-TEN-006 注记；`docs/04-api/mcp/guling-tools.md`；`packages/mcp-kit/README.md`；连接器 README；`docs/07-operations/README.md`（新服务、配置、`secrets:lake-source`、停用告警处置、目录变更流程）；`docs/08-compliance/`（阈值与类别下限待确认）。

## 验收标准 → 测试

测试名以需求编号开头。

| AC | 需求 | 测试（文件 · 测试名） |
|---|---|---|
| AC1 | REQ-DP-007、NFR-SEC-003 | `apps/connectors/data-lake/test/driver.test.ts` · `REQ-DP-007 每次查询在只读事务内设置并核对会话参数，不符即不执行`、`REQ-DP-007 非合成数据源缺 TLS 1.3 即不启用`；`test/lake.isolation.test.ts` · `REQ-DP-007 连接池丢弃 SET LOCAL 时查询不执行` |
| AC2 | REQ-TEN-006、NFR-SEC-001 | `test/bindings.test.ts` · `REQ-TEN-006 非合成数据源只能使用 none 范围模式`、`NFR-SEC-003 未允许时合成数据源与通配绑定拒绝启动`；`lake.isolation.test.ts` · `NFR-SEC-001 不同租户绑定的数据集互不可见` |
| AC3 | REQ-OPS-004 | `test/main.test.ts` · `REQ-OPS-004 数据湖口令只从 OpenBao 读取，失败即停用数据源`；`packages/secrets/test/openbao-policies.isolation.test.ts` · `REQ-OPS-004 connector-lake 只能读取自己的前缀且只能经专用监听`；冒烟 `lakeSecretsCheck` |
| AC4 | REQ-DP-007、NFR-SEC-003 | `test/catalog.test.ts` · `REQ-DP-007 目录拒绝低于类别下限的列`、`REQ-DP-007 过滤与排序列不得高于服务级别或为特殊类别`；`test/grants.test.ts` · `NFR-SEC-003 授权自检发现成员关系、TEMP、扩展与列级越权即停用`；`lake.isolation.test.ts` · `NFR-SEC-003 数据源在首次自检通过前不可用` |
| AC5 | REQ-DP-007、REQ-DP-001、REQ-DP-008 | `test/bus.test.ts` · `REQ-DP-001 lake 的全部模板经目录收录，无一被跳过`；`test/tools.test.ts` · `REQ-DP-008 以 mcp-kit 声明的工具参数校验不回显输入`、`REQ-DP-007 每个模板经总线后的结果不超过 2000 字`；`test/compile.test.ts` · `REQ-DP-007 参数值只经占位符进入 SQL` |
| AC6 | REQ-DP-002 | `test/tools.test.ts` · `REQ-DP-002 按允许级别选择数据湖角色并只投影可见列`；`packages/mcp-kit/test/connector.test.ts` · `REQ-DP-002 连接器令牌缺少 level 即拒绝` |
| AC7 | REQ-TEN-005、NFR-PRIV-001 | `test/sdc.test.ts` · `REQ-TEN-005 完整格表中 0 人格与不足最小格的格结果相同`、`REQ-TEN-005 查询集或其补集不足最小格即拒绝`；`test/budget.test.ts` · `REQ-TEN-005 成员过窄查询达到阈值后暂停统计查询` |
| AC8 | REQ-DP-002、NFR-SEC-003 | `packages/core/test/tool-policy.test.ts` · `REQ-DP-002 aggregate 声明要求最小格为取整基数的整数倍`、`REQ-DP-002 统计型连接器的 L1 工具必须声明 aggregate`；`packages/core/test/tool-bus.test.ts` · `NFR-SEC-003 聚合结果格数、键名或计数不合规即拒绝` |
| AC9 | REQ-TEN-005、NFR-SEC-003 | `packages/core/test/statistical-budget.test.ts` · `NFR-SEC-003 每日计数失败即拒绝`；`packages/db/test/connector-usage.isolation.test.ts` · `NFR-SEC-001 每日计数表按租户隔离且只有数据平面可访问` |
| AC10 | REQ-AUD-001 | `packages/core/test/tool-bus.test.ts` · `REQ-AUD-001 tool.called 记录 level、sourceRole、revision 与连接器错误码`、`REQ-DP-002 越级的 sourceRole 即拒绝` |
| AC11 | REQ-DP-002、REQ-DP-004、REQ-TEN-005、REQ-TEN-006、REQ-TEN-007 | `test/decision-matrix.test.ts` · `REQ-DP-007 判定正确：实例类别 × 模板 × 范围`、`REQ-TEN-006 / REQ-TEN-007 范围列（encounter_list，synthetic-team）`、`REQ-TEN-006 rowScope 列（space-only / none）` |
| AC12 | REQ-DP-004、REQ-DP-002 | `test/decision-matrix.test.ts` · `REQ-DP-004 行级结果只为新生成的句柄登记披露`（T011）、`REQ-DP-002 域内执行者以 L3 角色取数并得到带标记的值`（T012） |
| AC13 | REQ-DP-007、NFR-SEC-001 | `test/decision-matrix.test.ts`（全部，期望表 `test/decision-matrix.expected.ts`）；`test/sdc.test.ts` · `REQ-TEN-005 完整格表中 0 人格与不足最小格的格结果相同`、`REQ-TEN-005 查询集或其补集不足最小格即拒绝` |
| AC14 | REQ-DP-007、REQ-TEN-006、NFR-SEC-001、NFR-SEC-003 | `test/lake.isolation.test.ts` · 第 1–8 组各一个 `describe`（`REQ-DP-007 分级角色读不到高级别列与其他分区` 等）；`test/synthetic-data.isolation.test.ts` · `NFR-PRIV-001 合成数据湖不含证件号与手机号模式`；`packages/db/test/connector-usage.isolation.test.ts`（第 9 组） |
| AC15 | REQ-DP-001、REQ-DP-007 | `tools/stack` 冒烟 `lakeBusCheck`、`lakeNetworkCheck`、`lakeHardeningCheck` |
| AC4、AC7（原语） | NFR-CMP-001 | `test/compile.test.ts` · `NFR-CMP-001 原语清单：数据湖诊疗组分配为非密码例外`；`test/driver.test.ts` · `NFR-CMP-001 数据湖 TLS 下限为 1.3`；`test/synthetic-data.isolation.test.ts` · `NFR-CMP-001 合成数据湖的假名不使用杂凑` |
| AC16 | REQ-OPS-005、NFR-PERF-002 | `apps/data-plane/test/lake-telemetry.test.ts` · `REQ-OPS-005 数据平面依据错误码与 Server-Timing 生成数据湖指标`；规格 026 哨兵测试；`pnpm bench:pep`（默认与 `statistical`） |

## 验证方式

- `pnpm check`（含依赖边界与 `pnpm db:docs` 后的文档门禁）。
- `pnpm test:isolation`（需 `pnpm stack:up` 后的 `lake-synthetic`；vitest isolation 项目增加 `apps/connectors/*/test/**/*.isolation.test.ts`）。
- `pnpm stack:up && pnpm stack:smoke`。
- `pnpm bench:pep` 默认与 `BENCH_SCENARIO=statistical`。
- 不改内核适配层：`pnpm test:contract` 复跑确认无回归。

## 修订记录

- 2026-11-15 起草（draft）。
- 2026-11-15 按文档审查（9 项）与安全审查（2 高 4 中 4 低）修订（对应关系见规格修订记录）：完整格表与 `grid`；`space-only` 只限合成；过滤与排序列限制；`statistical` 声明与格键检查；每日上限（迁移 0026）、单副本、互补保护；事务内 `SET LOCAL` 并核对；每个数据集独立角色与扩展、成员关系、`TEMP` 自检、启动即停用；生产拒绝合成与通配；截顶平均；审计 `level` / `sourceRole`；遥测由 data-plane 代生成、`lake-narrow-burst` 为指标规则；OpenBao 专用监听；`minCell % base === 0` 与反例；TLS 1.3；假名改为种子化排列；验收标准 → 测试表带需求列。
- 2026-11-15 按复审（均通过）的收尾修改：统计型连接器的 `l0Tools` 清单与收录测试；R50 增加专用监听暴露的未认证端点与 T001 核实项；遥测表改用告警目录级别 C / W，每个告警只有一条规则；验收标准 → 测试表增加 NFR-CMP-001 行。
- 2026-11-21 规格修订（阶段 9 之后，P2 准备）：实例类别上限的接线、非生产实例排除、OpenBao 专用监听沿用规格 044 的先例、网络地址核对、迁移号、`bench:pep` 修复与测试，见下一节。**修订已批准（2026-11-21，文档一致性复审通过）**（文档一致性与安全审查）。
- 2026-11-21 按审查意见修改：第 1 小节改为实例类别允许清单；第 4 小节定为选项 a 并写入选项 c 与允许清单核对项、提议风险 R163；第 5 小节测试名。
- 2026-11-22 实施（步骤 4.8）与安全审查修订，按设计各节：
  - "数据湖替身"：单库 `lake` 两个 schema；`svc_fault` 由隔离测试建立；无 profile `dev`；dev-ports 转发只绑定 devports 地址（L5）。
  - "生产连接"：OpenBao 2.4 监听不能按路径限制（R50 处置改为审计 + 4.7 告警）。
  - "视图目录"：去标识视图中个人级类别下限 L1，未登记取值域者不能作过滤或维度、不能用编码前缀（L4）。
  - "模板编译"：全集改为同一时间段不带其他过滤（L2），按（数据源、时间段）缓存。
  - "连接器结构"：错误码增加 `lake-invalid`。
  - "总线改动"：`checkAggregate` 的顶层与中间层键名、度量 1 位小数（H1）；统计型连接器错误文本按码给总线固定文本（M1）；`auth_tool_context.instance_evaluation`（迁移 0037，M2）；`lake` 必须为统计型、带 `aggregate` 的工具只在统计型连接器上收录（M3）；过窄计数失败即暂停（L1；暂停集合只在 data-plane 进程内存中、重启即丢失，满时一律拒绝聚合、从不逐出——偏离 17）；统计型连接器只收录读工具；以其他名称指向数据湖连接器主机的登记拒绝启动；未声明的参数拒绝（`inputParams`，L8）；每日上限迁移为 0036。
  - "验收标准 → 测试"：总线测试在 `tool-bus-statistical.test.ts` / `statistical-budget.test.ts`；AC11 / AC13 行已更正；第 10 组在总线层；`bench:pep` 个人实例替身。
  - 偏离全表见 spec.md 修订记录 2026-11-22 与 tasks.md"实施状态"。

## 规格修订（2026-11-21，阶段 9 之后）

对应规格同名一节的 AC17–AC20。

### 1 总线改动（补充"总线改动"一节）

- **实例类别上限**：`ConnectorClaims.level` 取 PEP 最终的允许级别。个人与创作实例的上限已由 `personal-instances.ts` 的 `personalLevelCap`（`PERSONAL_MAX_LEVEL`）施加，本步只加测试，不另写一处上限。
- **实例类别允许清单**（审查修订 M9，取代原来的"`instance_class ∈ {authoring, trial}` 排除"）：`CatalogEntry.statistical` 为真的连接器，其工具只在下列会话中进入 `tools/list` 并可调用：

  ```
  statisticalAllowed(ctx) =
       ctx.instanceClass == 'personal'
    || (ctx.instanceClass == 'space' && ctx.trial == false && ctx.evaluation == false)
    || ctx.instanceClass == 'executor'
  ```

  任一字段缺失（含 `instanceClass` 为 null）即为假；`evaluation` 取规格 035 的评测运行标记，查询失败即按真。为假时不进入 `tools/list`，调用 deny（新原因 `statistical-nonprod`，"该实例不能访问数据湖"，T002 登记）。判断取 `auth_tool_context` 已返回的实例类别与试跑标志（规格 039 / 043 已有）；规格 035 实施前不存在评测实例，`evaluation` 恒为假；035 实施时须同时把评测标记加入 `auth_tool_context` 的返回列（与规格 023 审查修订的显示判定共用），未加入前出现的评测实例按真（拒绝）。创作工具允许清单的合并在此之后，不能放宽。
  - 测试：`test/decision-matrix.test.ts` · `REQ-DP-007 实例类别缺失即拒绝统计型连接器`、`REQ-DP-007 评测实例不能访问统计型连接器`、`REQ-DP-007 统计型连接器只对个人、生产空间与执行者实例可用`。
- 个人总线（`mcpPersonal`）与生产总线共用 `ToolBusService`；`checkAggregate`、`sourceRole` 核对与每日上限对两者同样生效（测试各一）。

### 2 部署（补充"数据湖替身"与"生产连接"）

- **OpenBao 专用监听**：规格 044 已为数据插件运行器加了同形的专用监听（`deploy/compose/openbao/config.hcl` 中 `172.30.140.73:8200`，与主监听共用证书、SAN 含两个 IP）。`connsecrets` 监听按同一做法加入：同一证书的 SAN 增加 `172.30.71.73`，`tools/stack` 的证书生成在 SAN 变化时重签（规格 043 的"证书 SAN 变化即重签"）。AppRole 绑定 `/32` 与只读自己前缀的策略不变。
- **网络地址**：`lake`（172.30.70.0/24）与 `connsecrets`（172.30.71.0/24）与 main 现有网络（172.30.10–50、110–128、140–144 段）不冲突；实现时以 compose 文件为准复核。
- `connector-lake` 的进程数、内存上限与阶段 9 的服务无关；compose profile 仍为 `dev`。

### 3 基准（AC20）

- `e2e/bench/pep.bench.ts`：plain 场景改为直接以个人监听凭据驱动工具总线 PEP（测试宿主证书与测试标注密钥，与规格 022 修订第 5 小节的负载生成器共用同一测试辅助；测试宿主只经运维函数登记，见规格 022 审查修订），不经 server 建会话、不启动 DSH。修复后先记录同机基线（默认、`handles`），再测 `statistical`。该修复由先开始的步骤（4.8 或 4.4）实施，另一方复用。

### 4 与数据插件的边界（AC19，已决定：选项 a + 运维手册写入选项 c 与允许清单核对项）

- 选项 a（**已采用**，协调者决定）：只写运维约束——数据湖服务视图的主机与端口不登记为数据插件的数据源；租户管理员登记数据源时由平台允许清单（规格 044）把关。
- 选项 b：server 在登记数据源时读取 `LAKE_SOURCES` 的主机清单（部署配置），主机与端口相同即拒绝（`data-source-is-lake`）。需要 server 读取连接器配置，增加耦合，且主机别名可以绕过；只是辅助手段。
- 选项 b：**不采用**。
- 选项 c：数据湖方为 `lake` 以外的任何登录角色都不授服务视图权限——这是数据湖侧的授权，古灵无法验证，只能写入运维手册（与选项 a 一起，**写入**）。`lake` 登录的凭据只存于 `connsecrets`（OpenBao KV，`connector-lake` 的 AppRole 只读），从不交给租户管理员，也不出现在数据源登记界面或接口中。
- 平台数据源允许清单的核对项（**写入**）：`docs/07-operations/data-plugins.md` 的允许清单维护检查表增加一项——允许清单中没有任何 CIDR 或主机项覆盖数据湖服务视图的主机（以 `LAKE_SOURCES` 的主机解析结果逐项比对，由平台管理员人工执行）。
- 残余风险（提议编号 R163）：上述两项都是古灵无法自动验证的约束；数据湖方授权失误或允许清单误配时，数据插件可直接读取服务视图，绕过统计披露控制与小时预算。缓解：运维检查表、数据源登记的平台审核、数据网关审计中数据源主机可查。

### 5 测试名（增补"验收标准 → 测试"）

| AC | 需求 | 测试（文件 · 测试名） |
|---|---|---|
| AC17 | REQ-DP-002、REQ-DP-007 | `test/decision-matrix.test.ts` · `REQ-DP-007 判定正确：实例类别 × 模板 × 范围`（个人实例 L3 列裁剪、令牌 level ≤ L2、L3 角色从不被选；创作、试跑、评测与类别缺失不在 tools/list 且调用拒绝）、`REQ-DP-007 实例类别缺失即拒绝统计型连接器`、`REQ-DP-007 评测实例不能访问统计型连接器`、`REQ-DP-007 统计型连接器只对个人、生产空间与执行者实例可用` |
| AC18 | REQ-DP-001、NFR-SEC-001 | `test/lake.isolation.test.ts` 第 10 组 · `REQ-DP-001 个人实例经个人监听调用 lake：回合外拒绝、按会话限速、egress-flag-stale 只拒绝 L2 与带标识的模板` |
| AC19 | REQ-DP-007 | 运维手册条目（含选项 c 与允许清单核对项；文档一致性审查核对）；选项 b 不采用，无代码测试 |
| AC20 | NFR-PERF-002 | `pnpm bench:pep`（默认、`handles`、`statistical`），修复后的基线记入进展日志 |

### 6 迁移

- `00NN_connector_usage.sql`：合入时取下一个空号；表结构与授权不变。阶段 9 的服务角色（如 `guling_pkgsrc`）对该表无任何权限（`grants.isolation.test.ts` 增补）。
