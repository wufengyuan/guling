---
status: approved (autonomous, 2026-11-14)
spec: 011-synthetic-clinical-connector
adrs: [ADR-0018]
---

# 合成临床数据连接器 设计

## 方案

### 包与依赖

新包 `apps/connectors/synthetic-clinical`（`@guling/connector-synthetic-clinical`，arc42 05 "连接器 `apps/connectors/*`"）。运行时依赖：`@guling/mcp-kit`、`@guling/crypto`、`zod`（工作区已锁定 4.1.12）。不新增第三方依赖。测试另以 devDependency 使用 `@guling/core`（`ToolBusService`；测试中自写最小端口替身）与 `@guling/data-plane`（目录收录与调用器；data-plane 包新增子路径导出 `./catalog`、`./connectors`）。

依赖规则（`.dependency-cruiser.cjs` 新增 `connectors-boundaries`，允许名单）：`apps/connectors/*/src` 只能引用自身、`packages/mcp-kit`、`packages/crypto`、`zod` 与 Node 内置模块。

文件：
- `src/data.ts`：确定性合成数据生成器（纯函数）。
- `src/tools.ts`：6 个 `ConnectorTool` 定义与草稿存储。
- `src/main.ts`：读 `BUS_PUBLIC_KEY_FILE`、`BUS_KID`（默认 `data-plane`，须与数据平面签名密钥的 kid 一致）、`HOST`、`PORT`（默认 127.0.0.1:9101），`createConnector({ name: 'synth', … }).listen()`。
- `README.md`：工具清单、字段级别、合成标识格式、数据范围规则、运行方式。

### 合成数据（`data.ts`）

- 时间：所有日期时间（入院、检验、体征、医嘱开始）都由固定基准日期 `2026-01-01` 加伪随机偏移得到，从不读当前时间。
- 伪随机数：`mulberry32`，种子 = `sha256("synthetic-clinical:v1:" + tenantId)` 的前 4 字节。同一租户每次相同，不同租户不同；数据不落盘，每次按需生成并按租户缓存（进程内 `Map`，上限 1000 个租户，超出时清空重建——纯计算，可随时重算）。
- 病区（固定）：`C3` 心内科三病区、`R2` 呼吸科二病区、`E5` 内分泌科五病区；每病区 12 张床，按伪随机占用 8–11 张。
- 患者：`mrn` = `SYN` + 8 位数字（伪随机、租户内唯一）；`name` = `测试` + 天干（甲…癸）+ 两位序号（如"测试丙07"）；`sex`（男 / 女）；`age` 18–90；`ward`、`bed`（`<病区>-<两位床号>`，如 `C3-07`）；`admittedOn`（`2026-01-01` 起 0–20 天，固定基准日期，保证确定性）；`diagnosis` 取自病区诊断表（心衰、房颤、肺炎、COPD 急性加重、2 型糖尿病等；不含 8.4 中属于 L3 的特殊病种，如传染病、精神疾病、生殖健康）；`team` = 序号 mod 3（诊疗组 0–2）。
- 检验：每患者 4–6 项，取自病区检验表（K、Na、Glu、Cr、BNP、cTnI、HbA1c、WBC、CRP），值在参考范围附近浮动，越界标 `H` / `L`。
- 医嘱：每患者 2–4 条（药名、剂量、途径、频次、`status: active`、开始日期）。
- 体征：每患者最近 3 次（时间、体温、心率、血压、血氧）。
- 不生成证件号、手机号、住址、真实人名；所有文本来自代码中的固定词表。

### 数据范围

- 成员诊疗组 = `sha256(tenantId + ":" + memberId)` 首字节 mod 3（确定性；真实连接器按自身的人员与排班关系判断，README 说明）。
- `scope: own` → 只看 `patient.team === 成员诊疗组` 的患者；`scope: space` → 全部。
- 患者参数解析：先按 `mrn` 精确匹配，再按床位（大小写不敏感）匹配，**都在范围内的患者集合上进行**；范围外与不存在统一抛 `ToolFailure('未找到患者')`。

### 工具（`tools.ts`）

| 工具 | 类型 / 级别 | 参数 | 结果与字段级别 |
|---|---|---|---|
| `ward_census` | 读 / L1 | `ward?`（病区代码） | `{ wards: [{ code, name, beds, occupied }] }`（全部 L1；病区统计，不受数据范围影响） |
| `patient_search` | 读 / L3 | `ward?`、`query?`（≤ 20 字：完整的病历号或床位，只在范围内匹配；不按姓名匹配） | `{ total, patients: [{ mrn, name, sex, age, ward, bed, admittedOn, diagnosis }] }`，按床位排序最多 10 条，`total` 为匹配总数；`mrn` / `name` L3，`sex` / `age` / `bed` / `admittedOn` / `diagnosis` L2，`ward` / `total` L1 |
| `lab_results` | 读 / L2 | `patient`、`item?` | `{ bed, results: [{ item, value, unit, range, flag, takenAt }] }`（全部 L2） |
| `medication_orders` | 读 / L2 | `patient` | `{ bed, orders: [{ orderId, drug, dose, route, frequency, status, startedOn }] }`（全部 L2）；含最近 5 条草稿 |
| `vital_signs` | 读 / L2 | `patient` | `{ bed, vitals: [{ takenAt, temperature, heartRate, bloodPressure, spo2 }] }`（全部 L2） |
| `order_draft` | 写 / L2 | `patient`、`drug`（≤ 40）、`dose`（≤ 20）、`frequency`（≤ 20）、`note?`（≤ 200） | `{ draftId, bed, status: 'draft' }`（全部 L2） |

床位按 8.4 定为 L2：它是指向单个患者的间接标识（病区里的人知道某床是谁），不是去标识数据。因此 `research`（≤ L1）只能看到 `ward_census` 与 `patient_search` 的 `ward` / `total`，其余患者级工具被拒绝；`clinical`（≤ L2）可见床位，用床位指代患者。

**结果长度**：总线对结果文本截断到 2000 字（`MAX_RESULT`），超出会让模型拿到不完整的 JSON。上限按最大数据量估算并由测试断言：`patient_search` 10 条（裁剪后约 1400 字）；`lab_results` 最多 6 项、`vital_signs` 3 次、`medication_orders` 4 条医嘱 + 最近 5 条草稿（约 1100 字）。

参数一律 zod 校验（字符串长度上限、病区代码枚举、拒绝控制 / 格式 / 代理项 / 行段分隔字符与双引号 / 反斜杠；草稿的 `drug` / `dose` / `frequency` 只允许汉字、字母、数字、空格与 `. % / -`，因为它们会回流到同空间其他成员的会话——既是输入卫生，也让 JSON 转义不会把结果撑过 2000 字），非法参数返回 `isError` 的校验文本（SDK 1.32.2 的 `Input validation error: …`，不使用会回显输入的自定义消息），在 `redact` 判定下会被总线屏蔽。`research` 用途下 `patient_search` 忽略 `query`（只按 `ward` 过滤），避免 `total` / `ward` 反映某个病历号或姓名是否存在于本租户。`order_draft` 只在 `context.approvalId` 存在时执行（没有审批编号 → `ToolFailure('写操作必须经审批执行')`，纵深：总线本就只在批准后调用），草稿编号 `DRAFT-` + 审批编号；草稿按 `(租户, mrn)` 存进程内存，每患者上限 20 条（超出 `ToolFailure('该患者草稿过多')`），全进程上限 10000 条（超出 `ToolFailure('草稿存储已满')`）。草稿在 `medication_orders` 中的形态：`orderId` = 草稿编号，`drug` / `dose` / `frequency` 取自参数，`route` = `待定`，`status` = `draft`，`startedOn` = `null`；`note` 只存不返回（自由文本回流是注入面，3.5 之前不返回）。

### 附带改动（规格 010 范围内的小修）

1. **mcp-kit `ToolFailure`**：处理函数抛 `new ToolFailure(text)` 时，连接器返回 `isError` 与该文本（截断 200 字）；其他异常仍为"工具执行失败"（不回显内部错误）。README 增加一节：文本只能是固定提示，不得包含参数、上游错误或个人信息；总线按工具级别决定放行还是屏蔽。
2. **工具总线对连接器错误结果的处理**（`packages/core/src/tool-bus.ts` 的 `shape`）：连接器返回 `isError` 时，工具级别 ≤ 允许级别 → 原样返回错误文本（经输入防护挂接点）；否则 → 固定文本"工具返回错误（详情超出可见级别，未展示）"。判定与审计照旧（`allow` / `redact`，不再误报为"结果无法按字段裁剪"的拒绝）。理由：错误文本是连接器自由文本，无法按字段裁剪，只能按工具级别整体放行或屏蔽（失败即拒绝）。写执行（`executeWrite`）同理：连接器返回 `isError` 且超出可见级别时，状态 `failed`、结果文本"详情超出可见级别，未展示"，投递为"已同意，执行未成功：详情超出可见级别，未展示"（原先会走"执行完成（结果超出可见级别，未展示）"分支，与 `failed` 状态矛盾）。这修改了规格 010 AC3（"判定为 `redact` 而没有结构化结果 → 拒绝"只适用于非错误结果）：规格 010 spec.md AC3 加修订注记、设计修订记录补一条、`guling-tools.md` 的拒绝与写操作结果两处补文本。

### 部署（compose）

- **新网络 `connectors`**（`internal: true`，子网 `172.30.30.0/24`，`ip_range` `172.30.30.128/25`）：只接 data-plane（`172.30.30.30`，只出站，不在该地址监听）与连接器。连接器因此没有外网（app 网络有出站 NAT，07 中"app 无公网"是目标态），也到不了 postgres、server、模型网关与 app 网络上的服务间流量（缓解 R17 中"同网段不可信连接器截获令牌"的部分）。代价：data-plane 接入第三个网络；以后需要访问域内业务系统的真实连接器另接相应网络（7.x 设计）。
- 新服务 `connector-synthetic`：镜像 `deploy/docker/node-app.Dockerfile`（`APP=@guling/connector-synthetic-clinical`，`APP_DIR=apps/connectors/synthetic-clinical`）；只接 `connectors` 网络，固定地址 `172.30.30.40`；`HOST=172.30.30.40`、`PORT=9101`；secret `data_plane_public_key`（`BUS_PUBLIC_KEY_FILE`）；`read_only`、`cap_drop: [ALL]`、`no-new-privileges`、非 root；健康检查 `http://172.30.30.40:9101/healthz`。
- data-plane：`CONNECTORS=[{"name":"synth","url":"http://172.30.30.40:9101/mcp"}]`，`depends_on` 该服务健康（目录启动时即可收录；之后每 60 秒刷新，晚到也会补上）。

### 冒烟

- "server + DSH：经工具总线调用合成连接器"：管理员建空间，把自己加入为 `member`，空间配置 `toolAllowlist: { member: ['synth_patient_search', 'synth_lab_results'] }`、`defaultScope: 'space'`；建会话（`clinical`）。第一轮发 `[[call:mcp__guling__synth_patient_search {}]]`，从事件流的 `tool.update` 中取第一个床位（哪些床位有人由租户种子决定），断言其 `pep.decision` 为 `redact`、姓名为 `[已裁剪：L3]`；第二轮发 `[[call:mcp__guling__synth_lab_results {"patient":"<床位>"}]]`，断言有含 `results` 的 `tool.update` 与 `allow` 的 `pep.decision`。
- kernel 网络检查增加：runtime-dsh 容器访问 `http://172.30.30.40:9101/healthz` 不可达。
- "connector-synthetic：加固"：容器内 `uid` 不为 0；写 `/data/ws/probe`（镜像中归 `guling` 所有，只有根文件系统只读时以 EROFS 失败）失败且错误为 EROFS；访问外网（`registry.npmmirror.com:443`）、server 固定地址 `172.30.10.20:8080`、`postgres:5432`（在 `connectors` 网络上解析失败）均不可达；访问自身健康检查可达（证明探测有效）。

## 接口改动

- 无 OpenAPI / AsyncAPI 改动。
- `docs/04-api/mcp/guling-tools.md`：新增"合成临床连接器（`synth`）"一节（工具、参数、字段级别）与连接器错误文本的处理规则。

## 数据改动

无（数据由种子派生，不入库；草稿只在连接器进程内存）。

## 安全与隐私影响

| 项 | 说明 | 验证 |
|---|---|---|
| 敏感数据 | 全部合成；姓名"测试"前缀、病历号 `SYN` 前缀；无证件号 / 手机号 / 住址；词表写在代码中 | `data.test.ts` 断言形态与无证件号 / 手机号模式 |
| 租户隔离 | 数据由租户 id 派生，令牌中的租户决定数据集；草稿按租户分开 | `data.test.ts`（不同租户不同）；`tools.test.ts`（他租户看不到草稿） |
| 数据范围 | 处理函数只用令牌 claims；范围外与不存在同一错误 | `tools.test.ts` |
| PEP / 分级 | 字段级别按 8.4 分级；`clinical` 看不到姓名与病历号；`research` 只见 L1，且 `query` 不按标识匹配 | `bus.test.ts`（`ToolBusService` + 真实目录与调用器） |
| 令牌 | mcp-kit 中间件（规格 010）；连接器只持数据平面公钥 | mcp-kit 已有测试；`bus.test.ts` 用真实签名令牌 |
| 写操作 | 只在审批编号存在时执行；草稿上限；内存存储无持久副作用 | `tools.test.ts` |
| 错误文本 | 连接器错误按工具级别整体放行或屏蔽 | `packages/core/test/tool-bus.test.ts` |
| 网络 | 只在内部网络 `connectors`（无外网、无 server / postgres），绑定固定地址；kernel 网络不可达 | 冒烟 |
| 加固 | 只读根文件系统、非 root、`cap_drop: ALL` | 冒烟"connector-synthetic：加固" |
| 出域 | 连接器无外网（内部网络）；结果经总线进入内核，出域由 3.4 网关负责 | 冒烟 |

## 被否决的更简单方案

- 在 `packages/mcp-kit/examples` 扩展示例连接器：示例应保持最小（README 教学用），演示数据源需要独立部署与镜像。
- 数据放进数据库 / JSON 种子文件：需要迁移或文件挂载；种子派生零存储、按租户天然隔离。
- 引入 faker 类库：新增依赖且生成的人名可能与真实人名重合；固定词表 + "测试"前缀足够。
- 由数据平面把成员登录名放进 claims 来判断"本人负责"：扩大令牌内容；诊疗组按成员标识确定性分配即可演示 `own` 范围。
- 连接器继续放在 app 网络：有出站 NAT（L3 数据的外传路径），且与 postgres、server 同网段；新增内部网络只多一段 compose 配置。

## 修订记录（实现审查，2026-11-14）

安全审查（有条件通过，1 中 3 中低 4 低 4 提示）后的修改：
- `patient_search` 不再按姓名子串匹配（`clinical` 下可用"姓名片段 → 可见床位"逐字还原 L3 姓名，审查者约 40 次查询即可还原）：`query` 只接受完整病历号或床位。
- 参数拒绝 `\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}`（含双向控制、零宽、孤立代理项）；草稿字段收窄字符集（存储型注入面，3.5 红队夹具登记）。
- 草稿编号用完整审批编号（前 8 位可能撞号）。
- 总线对放行的连接器错误文本同样截断到 200 字（不依赖连接器使用 mcp-kit）。
- compose：data-plane 不再 `depends_on` 连接器（连接器不健康不应拖垮整个工具总线，目录每 60 秒补收录）；连接器 `mem_limit` 256m、`pids_limit` 128。
- 冒烟：网络探测改为 TCP，只有"不可达"（ENOTFOUND / EAI_AGAIN / EHOSTUNREACH / ENETUNREACH / 超时）算阻断；外部域名必须解析失败（无 DNS 外传）并补 IP 直连探测；data-plane 在 `connectors` 地址上的两个端口必须拒绝连接；合成连接器检查加反向断言（事件流中不得出现合成姓名与病历号）。
- 依赖规则：连接器运行代码不得引用 mcp-kit 测试桩；数据平面子路径导出只供连接器测试使用。
- 未改：全局草稿上限跨租户共享（每条草稿需人工审批，风险极低）。

## 需要同步的文档

- `docs/04-api/mcp/guling-tools.md`：synth 一节；连接器错误文本规则（拒绝与写操作结果两处）。
- 规格 010：spec.md AC3 修订注记；design.md 修订记录。
- `packages/mcp-kit/README.md`：`ToolFailure`。
- arc42 `05`（连接器行与 `connectors-boundaries` 允许依赖）、`07`（`connectors` 网络、`connector-synthetic` 服务）、`11`（R17 更新：连接器不在 app 网络）；ADR-0018 后果一节加注（3.2 起连接器在 `connectors` 内部网络）；compose 中 `TRUSTED_PROXIES` 的注释。
- 连接器 README：残余风险——`research` 已忽略 `query`；`clinical` 下按病历号查询可得知其是否在范围内（用户本人输入的标识，低风险）。
- `docs/07-operations/README.md`：新服务、`BUS_PUBLIC_KEY_FILE` / `BUS_KID`、重启清空草稿、空间如何开放 `synth_*` 工具。
- `PRD-data-plane.md` REQ-DP-008 注记（3.2 按模板完成只读与写接入）。
- 路线图、进展日志。

## 验收标准 → 测试

测试名以 REQ 编号开头（REQ-DP-001 / REQ-DP-002 / REQ-DP-008 / REQ-TEN-006）。

| AC | 测试 |
|---|---|
| AC1 | `apps/connectors/synthetic-clinical/test/bus.test.ts`（`RegistryCatalog` 收录全部 6 个工具，无跳过）；冒烟 |
| AC2 | `test/data.test.ts`（确定性、租户差异、姓名 / 病历号形态、无证件号与手机号模式、不读当前时间） |
| AC3 | `test/tools.test.ts`（`own` / `space`、诊疗组分区、范围外与不存在同一错误、`query` 只在范围内匹配、`ward_census` 不受范围影响） |
| AC4 | `test/bus.test.ts`（`ToolBusService` + 真实目录与调用器：`clinical` / `research` 下的判定与可见字段） |
| AC4b | `test/bus.test.ts`（最大数据量、参数取最大长度，`clinical` 与 `research` 下每个工具结果 ≤ 2000 字）；`test/tools.test.ts`（控制字符、引号、反斜杠被拒） |
| AC5 | `test/tools.test.ts`（无审批编号拒绝、草稿出现在医嘱、每患者与全局上限、他租户不可见、`note` 不回显）；冒烟不覆盖写（3.1 冒烟与隔离测试已覆盖审批执行链路） |
| AC6 | 冒烟（经总线调用、加固、网络隔离） |
| AC7 | `test/tools.test.ts`（参数校验文本不含传入值）；mcp-kit 令牌中间件测试（规格 010） |
| 附带 | `packages/mcp-kit/test/connector.test.ts`（`ToolFailure`）；`packages/core/test/tool-bus.test.ts`（错误文本按级别放行 / 屏蔽，读与写执行两条路径） |

## 验证方式

- `pnpm check`：见上表。
- `pnpm test:isolation`：不新增（数据不入库；隔离由令牌与总线测试覆盖），全量复跑。
- `pnpm stack:up && pnpm stack:smoke`：新增的合成连接器检查与 kernel 网络检查。
- 不改内核适配层，不跑 `test:contract`；不改工作台，`pnpm e2e` 复跑确认无回归。
- 2026-11-14（规格 014）：草稿 `note` 仍只存不返回——规则版输入防护不足以放行这类自由文本，4.4 本地分类模型上线后再议；`drug` / `dose` / `frequency` 回流时经输入防护（含跨字段拼接检测）。
- 2026-11-16 注记（规格 038 / 步骤 6.4）：运维部署的连接器仍是访问上游系统的唯一途径；空间内开发的插件只提供只读、≤ L2、不含标识的工具（规格 038）。
