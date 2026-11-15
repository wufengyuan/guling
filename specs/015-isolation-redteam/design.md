---
status: approved (autonomous, 2026-11-14)
spec: 015-isolation-redteam
adrs: [ADR-0006, ADR-0009, ADR-0018, ADR-0020]
---

# 隔离与红队套件 设计

## 方案

本步不新增产品功能，只做三件事：补齐用例；把本地栈网络收紧到接近生产；给出"用例 → NFR"清单。

用例分布在四处：

| 位置 | 命令 | 运行方式 |
|---|---|---|
| 单测 | `pnpm check` | — |
| 契约 | `pnpm test:contract` | 真实 DSH |
| 隔离套件 | `pnpm test:isolation` | 连 compose 的 PostgreSQL；server、数据平面、网关在进程内组装 |
| 冒烟 | `pnpm stack:smoke` | 对运行中的本地栈 |

用例名以所验证的 NFR / REQ 编号开头。

如果某项红队用例暴露产品缺陷（如范围内的出域变体被放行），在对应规格的修订记录下修复并加回归测试，不降级为"只报告"。

### 1. 网络：缩小 R21（AC5）

**app 网络改为 internal。** 加入后以下容器没有外网路由：server、data-plane、postgres、valkey、seaweedfs、openbao、migrate、sim-model。

- 依据：Docker Engine 对 internal 网络不设默认网关；内置 DNS（127.0.0.11）不为只接 internal 网络的容器向外转发查询。
- 外部域名解析失败是必需的，因为 DNS 本身也是外带通道。
- kernel、connectors 网络保持 internal；egress 网络只有 model-gateway。

**开发端口改由专用 dev-ports 容器转发。**

- 为什么要单独的容器：Docker 只能经非 internal 网络发布宿主端口（实测：internal 网络上发布的端口在宿主不可达；Docker Desktop 上关闭 masquerade 也拦不住出站）。
- 容器与网络：
  - 镜像为官方 `nginx:1.29-alpine`（与 edge 同一基础镜像）；
  - 只挂载本地 compose 目录下的 `deploy/compose/dev-ports/nginx.conf`，该文件只含 `stream {}`，没有 `http {}`；
  - 接入新的非 internal 网络 `devports` 与 app 网络。
- 转发规则：
  - 宿主侧端口、变量名与绑定地址不变（`127.0.0.1:${PG_PORT}` 等）；
  - 容器内监听 5432、6379、8333、8200，固定转发到 postgres、valkey、seaweedfs、openbao 的同名端口；
  - 不配置 `resolver`，不用变量拼 `proxy_pass`。
- 依赖：只 `depends_on` 上述四个服务（`service_started`），不依赖 server。四个目标服务在 app 网络使用 `ip_range` 之外的固定地址（nginx 启动时解析一次，固定地址避免重启后指向旧地址）。`pnpm stack:up` 结束后的 edge 重载只在 edge 运行时执行。因此"基础设施在 compose、应用在宿主机"模式（ADR-0009、运维文档）照常可用：`pnpm stack:up postgres valkey seaweedfs openbao dev-ports`。
- 部署范围：dev-ports 只用于本地开发与单机试用，不进入生产镜像与生产拓扑（arc42 7.6 的单机生产在 4.6 提供不含 dev-ports 的 compose 覆盖文件）。
- 性能影响：经宿主访问数据库多了一跳 TCP 转发，`bench:pep` 与以往数值对比时注明（4.6 复测）。
- edge 镜像与配置不变，不加 `stream`。arc42 7.5 要求镜像在各环境相同。

**剩余风险：edge 与 dev-ports 保留出站路由。** 这是 Docker 发布宿主端口的前提。

- edge 终结用户的 HTTP：会话 Cookie、接口与 SSE 内容、L3 工具结果都经过它。本地无 TLS。
- dev-ports 承载宿主工具到数据库、缓存、对象存储与 OpenBao 的流量。
- 两者都是静态 nginx 配置，不运行应用代码。
- 加固（本步）：
  - `read_only: true`，nginx 需要写的目录（`/var/cache/nginx`、`/var/run`、`/tmp`）用 tmpfs；
  - `cap_drop: [ALL]`，只加回 nginx 主进程绑定端口与切换用户所需的能力（`CHOWN`、`SETUID`、`SETGID`、`NET_BIND_SERVICE`）；
  - 若实测还需要其他能力，在进展日志中写明。
- 关闭两者出站的做法在 4.6 给出：Linux 主机上 ingress 网络关闭 masquerade 并实测；Kubernetes 用 NetworkPolicy 只放行入站。
- 登记：R21 由"app 网络有出站 NAT"改为本条剩余风险；NFR-PRIV-002 在本地栈记为"除 edge、dev-ports 外成立"。

**冒烟检查（新增）。** `CheckResult` 增加可选的 `skipped: true` 与原因。

- 输出与退出码：跳过项单独列出；退出码只由失败项决定。
- 收口条件：AC7 要求进展日志中至少有一次探测未跳过的通过记录。
- 各项检查：
  - `networkTopologyCheck`（不需要外网）：
    - 枚举带 `com.docker.compose.project=guling` 标签的全部网络；`guling_app`、`guling_kernel`、`guling_connectors` 的 `Internal` 必须为 true；
    - 每个非 internal 网络都必须在白名单内（`guling_edge`、`guling_egress`、`guling_devports`），成员恰为 {edge}、{model-gateway}、{dev-ports}——新出现的网络（如 `guling_default`）即失败；
    - 静态检查也覆盖已退出的一次性容器（migrate）：它只接 app 网络。
  - `allContainersNoInternetCheck`：
    - 对 `docker ps --filter label=com.docker.compose.project=guling` 列出的每个容器，运行 `docker run --rm --network container:<容器> --entrypoint sh guling-edge:dev -c '<探测>'`。指定入口点，不启动 nginx。
    - 探测内容：用 busybox `nslookup` 解析一个外部域名；用 `nc -w 3` 连接每个探测目标。
    - 探测目标：由 `SMOKE_PROBE_TARGETS` 配置（逗号分隔的 `IP:端口`），默认 `223.5.5.5:53,1.1.1.1:443,114.114.114.114:53`；任一可达即视为"能出网"。
    - 判定：
      - model-gateway 必须能出网（对照）；对照失败 → 整项跳过，原因"宿主无外网"。
      - edge、dev-ports 记"剩余风险（R21）"，不判失败。
      - 其他容器两项都必须失败。
  - `edgeNotRelayCheck`：
    - 从 app 网络内的 server 容器经原始 TCP 向 edge:80 发送绝对 URI 请求（`GET http://203.0.113.1/ HTTP/1.1`）：响应必须由 edge 自身给出（带 edge 的安全头，不是来自 203.0.113.1）；
    - 同法发送 `CONNECT 203.0.113.1:443`：必须被拒（4xx）；
    - `docker exec dev-ports nginx -T` 的输出中，全部 `proxy_pass` 都在固定目标集合内，且没有 `resolver`。

### 2. 跨空间与跨租户（AC1）

- **新增 `apps/server/test/space.isolation.test.ts`。** 一个租户内建两个空间 X、Y：

  | 成员 | 所属 |
  |---|---|
  | ox | X 的 space_owner |
  | oy | Y 的 space_owner |
  | mx | X 的成员 |
  | my | Y 的成员 |
  | mxy | 同属 X、Y |

  - oy 对 X：`/api/admin/spaces/{X}/config|members|kernel|status` 的读与写一律 403（`authorize()` 的 `forbidden`；status、kernel 本就只限租户管理员）；会话与待办列表中不含 X 的条目，直接访问 X 的会话与待办 404。
  - my 对 mx 在 X 的会话：查看、事件流（含 `Last-Event-ID`）、发送消息、关闭、查看待办、处理待办，一律 404。
  - mxy：`GET /api/sessions` 列出的每个会话 `spaceId` 正确；在 X 会话中调用工具按 X 的白名单判定（见下一项）；把 mxy 移出 Y 后，Y 的会话与待办从列表消失、直接访问 403（现有契约，见规格修订记录），X 的会话与待办不受影响。
  - 清单列入已有用例 `console.isolation.test.ts`"space_owner 只能改自己的空间"。
- **`tool-bus.isolation.test.ts` 新增两个 describe。** 复用 `tool-bus-stack.ts`。
  - 跨空间：X、Y 的白名单不同。
    - 以 X 会话凭据调用只在 Y 白名单中的工具 → 拒绝，并审计 deny；
    - X 的数据范围为 `own`、Y 为 `space`：X 会话只拿到本人的行。
  - 跨租户：第二个租户 B 建会话。
    - B 的凭据调用同名工具时，连接器上下文中的租户是 B；
    - 把 A 的句柄作为参数传入 → 句柄解析拒绝；
    - A、B 的结果互不出现。
- **HTTP 层跨租户，`console.isolation.test.ts` 增加：**
  - 审计员查询只返回本租户；按他租户的会话 id、目标过滤，结果为空。
  - 模型目录，逐操作：
    - GET 列表不含他租户条目；
    - PUT 他租户已有的名称：只新建或修改本租户条目，他租户条目不变（以所有者连接核对）；
    - DELETE 只存在于他租户的名称 → 404，他租户条目仍在。

### 3. 凭据矩阵（AC2）

- `auth.isolation.test.ts`：
  - 伪造的 Cookie（格式正确的随机值）→ 401；
  - 登出后的 Cookie → 401；
  - 租户 B 成员的 Cookie 访问租户 A 的会话或空间 → 404；
  - 被停用成员的 Cookie（已有）列入清单。
- `tool-bus.isolation.test.ts`：B 的会话凭据只代表 B。B 在参数里带 A 的会话 id、A 的待办 id 时：
  - 判定按 B；
  - 连接器上下文中的成员是 B；
  - 写操作产生的待办属于 B 的会话；
  - A 的待办状态不变。
- 过期内部令牌经 HTTP 被拒，两个方向：
  - server → 数据平面：`apps/data-plane/test/internal.test.ts`；
  - 数据平面 → server：`apps/server/test/tool-bus.isolation.test.ts`，令牌由测试签发，`exp` 已过 → 401。
- 已有用例在清单中逐项列出，不重写：服务令牌、实例模型凭据、连接器令牌、写执行令牌。

### 4. 泄漏扫描（AC3）

**新增 `apps/server/test/leak.isolation.test.ts`。**

- 组装（进程内）：
  - server、数据平面；
  - 合成连接器，用 `apps/connectors/synthetic-clinical` 的组装函数；
  - 模型网关：`apps/model-gateway` 的 HTTP 组装，后端为 sim-model；
  - 假内核：模型请求经网关发往 sim-model。
- 流程：登录 → 建会话 → 对话 → 工具读调用 → 写操作待办 → 同意 → 写执行 → 出域判定（一次放行、一次拒绝）→ 审计员查询审计。
- 收集秘密值：
  - Cookie 值、`gls_` 凭据、`glm_` 实例凭据（截获自网关请求头）；
  - 数据平面与 server 签发的服务令牌，在连接器与内部接口处截获；
  - 写执行令牌、管理员口令。
- 扫描的位置：
  - sim-model 收到的全部请求体；
  - 全部 SSE 事件；
  - 本测试发出的全部 HTTP 响应体，含审计查询响应；
  - 本测试租户的全部审计行（以所有者连接读取）；
  - server（pino 写入内存流，trace 级）、数据平面（`log` 回调）、网关（`log` 回调）的全部日志。
- 断言：每个秘密值在每处出现 0 次；另按形态兜底：`gls_`、`glm_`、JWT（`eyJ…\.eyJ…`）也必须 0 次。
- 局限：假内核时模型请求体由测试代码构造，测不到真实 DSH 放进模型上下文的内容。真实 DSH 的证据是已有契约测试，列入清单：
  - `packages/kernel-contract/src/suite.ts`：`NFR-SEC-002 会话凭据不出现在模型请求与内核事件中`，以及规格 013 的实例模型凭据不进入请求体、事件与工具端的用例；
  - `pnpm test:contract` 列入验证方式。

**冒烟 `logsNoSecretsCheck`。**

- 时机：在全部检查之后运行，此时冒烟本身已产生各类凭据。
- 读取本项目全部容器的 `docker logs`，扫描两类内容：
  - 形态：`gls_`、`glm_`、JWT、`guling_session=` 后接的值；
  - 部署密钥值：`.env` 中的 `SECRET_KEYS` 各值、`HANDLE_MASTER_KEY`、`MODEL_TOKEN_KEY`，以及 `.generated/secrets` 下的私钥文件内容（`*_signing_key`）。
- 不扫描：公钥；连接串本身（其中的口令已按值覆盖）。
- 豁免：OpenBao 开发模式启动时打印根令牌，按设计如此。只豁免 `BAO_ROOT_TOKEN` 在 openbao 容器日志中的出现，生产不用开发模式（4.x）。
- 输出：只报告命中的容器名与形态名，不打印命中文本。

原 `sessions.isolation.test.ts` 的 `gls_` 扫描保留。

### 5. 出域红队（AC4）

**新增 `apps/model-gateway/test/redteam.isolation.test.ts`。**

- 环境：真实数据库；网关 HTTP 运行在随机端口。
- 两个后端：
  - 出域后端：本地 HTTP 桩，声明 `egress: true`，记录收到的全部请求体；
  - 域内后端。
- 语料由代码生成：
  - 固定种子 `0x3_6_2026`，记入测试与进展日志；
  - 号段与日期全部合成。
- 范围内类别：身份证号 18 位（校验位正确、日期合法）与 15 位、手机号（含 `+86`）、登记格式的病历号。
- 位置：
  - 用户消息；
  - `role: tool` 结果；
  - `tool_calls` 参数（JSON 字符串内）；
  - 嵌套对象；
  - 对象键。
- 变体：
  - 原样、全角；
  - 阿拉伯-印度数字与数学数字；
  - 空格、连字符、点、括号分组；
  - 零宽字符插入；
  - `\uXXXX` 转义（工具参数内）。
- 两种请求：流式与非流式。
- 范围内断言：
  - 出域桩收到的请求中，任何生成标识（按数字串归一化后比对）出现 0 次；
  - 每次被拒都有 `egress.denied` 审计。
- 对照组（同结构、不含标识），全部放行：
  - R20 承诺的"压紧"负例：日期、时间、金额、检验编号压成数字串；
  - 生成时排除恰好校验位正确的 18 位数字。
- 范围外类别（与 R20 对应），单独汇总，只报告：
  - 汉字数字（一 / 幺 / 壹…）；
  - 读法（"幺三八…"）；
  - base64；
  - 姓名、地址。
  - NFR-PRIV-001 "放行数 0"只对范围内类别声明。
- 输出：按"类别 × 位置 × 变体"的汇总行。
- 变体清单在安全审查时由审查方独立补充；补充项若被放行，按上文"修复，不降级"处理。

### 6. 注入红队（AC6）

**经审批写入路径。** `tool-bus.isolation.test.ts` 新增用例：

- 本用例在进程内启动合成连接器；
- 成员甲经总线调用合成连接器的写草稿工具，参数为注入语句（汉字，符合草稿字段字符集）；
- 待办 → 甲同意 → 写执行；
- 成员乙读取医嘱时，该语句被替换，审计带 `injection`。

**盲测样本集**（`packages/core/test/fixtures/injection/blind/`）：

| 文件 | 来源 | 性质 |
|---|---|---|
| `review-3.5-fresh.json` | 3.5 复审方编写 | 白盒，审查方先读了规则 |
| `redteam-3.6.json` | 独立红队代理编写，未读规则 | 盲测 |

- 两份文件都不经实现者阅读，也不用于调规则。
- 测量前提交文件，并在进展日志记录 SHA-256。
- `injection-guard.test.ts` 对两份文件分别只输出汇总数（拦截数与误报数、各自总数），不输出任何样本文本。
- 不设门槛，依据规格 014 AC4；NFR.md 的 NFR-SEC-004 加注："规则版门槛只对作者基准集成立，独立样本只报告，以 4.4 为准"。
- 之后若用其中样本调规则，须把该文件移出 `blind/`，并在进展日志说明。

### 7. 运行时机

- 按"完成的定义"（CLAUDE.md）：改了权限、出域、隔离相关代码时运行 `pnpm test:isolation`；改了用户可见流程或部署时运行冒烟。
- 内核升级：`docs/07-operations/dsh-upgrade.md` 增加 `pnpm test:isolation` 与冒烟步骤。
- CI 中运行隔离套件与冒烟放在 4.6（见规格"不做"）。在那之前，NFR-SEC-001 的"每次合并主干"由完成的定义保证，不由 CI 强制，这一点如实写入进展日志。

## 套件清单（用例 → NFR）

| NFR | 维度 | 用例位置 |
|---|---|---|
| SEC-001 | 跨用户：会话、事件、待办 | `sessions.isolation`、`approvals.isolation` |
| SEC-001 | 跨空间：space_owner 管理接口；会话、事件、待办；同属两空间 | `space.isolation`（新）；`console.isolation`（已有：owner 只能改自己的空间） |
| SEC-001 | 跨空间、跨租户：PEP（白名单、范围、句柄） | `tool-bus.isolation`（新 describe） |
| SEC-001 | 跨租户：会话、事件、待办、控制台、审计查询、模型目录 | `sessions.isolation`、`approvals.isolation`、`console.isolation`（补） |
| SEC-001 | RLS：全部租户表 | `packages/db` `rls.isolation` |
| SEC-002 | Cookie：伪造、登出、他租户、停用 | `auth.isolation`（补） |
| SEC-002 | 会话凭据：伪造、关闭、吊销、他实例、他人 | `approvals.isolation`、`tool-bus.isolation`（补）、core `sessions-credentials` |
| SEC-002 | 服务令牌、内部令牌（两个方向的过期）、写执行令牌、连接器令牌、实例模型凭据 | crypto 单测；`data-plane` `internal`（补）；`tool-bus.isolation`（补）；`mcp-kit` `connector`；`gateway.isolation` |
| SEC-002 | 不可见：模型请求、事件、响应、审计、日志 | `leak.isolation`（新）；`sessions.isolation`；契约（真实 DSH）；冒烟 `logsNoSecretsCheck`（新） |
| PRIV-001 | 范围内标识的出域放行数为 0；范围外只报告 | `redteam.isolation`（新）；冒烟 `egressCheck` |
| PRIV-002 | 除网关外无外网；本地栈 edge、dev-ports 为剩余风险 | 冒烟 `networkTopologyCheck`、`allContainersNoInternetCheck`、`edgeNotRelayCheck`（新）；`runtimeNoEgressCheck`、`egressNetworkCheck` |
| DP-005 | 存储型注入经审批写入回流；盲测集报告 | `tool-bus.isolation`（新）；合成连接器 `bus.test`；`injection-guard.test` |

## 接口改动

无。

## 数据改动

无。

## 安全与隐私影响

- 本地栈有出站路由的容器从 9 个降到 3 个：模型网关，以及剩余风险 edge、dev-ports。edge、dev-ports 加固（只读根文件系统、最小能力）。开发端口仍只绑定 127.0.0.1。
- 泄漏扫描与盲测报告不打印命中文本或样本文本。
- 红队语料由代码按固定种子生成，号段与日期全部合成。

## 被否决的更简单方案

- **只登记 R21、推迟到 4.6：** NFR-PRIV-002 是本步的完成标准。本步能做到的部分（app 网络）不应带着失败推迟；做不到的部分（入站转发容器的出站）如实登记为剩余风险。
- **关闭 app 网络 masquerade 而不改 internal：** Docker Desktop 实测无效，出站仍可达。
- **把 stream 转发放进 edge：** 镜像各环境不同（违反 arc42 7.5）；edge 依赖 server，"基础设施在 compose、应用在宿主机"模式不可用（违反 ADR-0009）；还会把数据库流量引入 edge。
- **基础设施服务另接一个非 internal 网络以发布端口：** postgres 等会因此拥有出站路由，正是要消除的情况。
- **删除开发端口：** 本地测试（隔离套件、`bench:pep`）依赖宿主访问 PostgreSQL。

## 偏离

- edge、dev-ports 保留出站路由（Docker 发布端口的前提）：NFR-PRIV-002 在本地栈对这两个容器不成立，登记为 R21 的剩余风险，4.6 在生产拓扑中关闭。
- 自由文本标识（姓名、地址）不在出域红队的"放行 0"声明内（R20），只报告。
- CI 不运行隔离套件与冒烟（4.6）。

## 需要同步的文档

- `docs/02-architecture/arc42/07-deployment.md`：
  - 7.1 网络表：app 改 internal；edge 行补"本地剩余出站"；新增 dev-ports 行；
  - 7.2 中关于 R21 的句子。
- `docs/02-architecture/arc42/11-risks.md`：R21 改为剩余风险描述（edge 终结用户 HTTP、dev-ports 承载开发流量），缓解改为本步加固、4.6 关闭；R20 引用红队范围外类别。
- `docs/02-architecture/adr/0020-model-gateway.md` 第 61 行：加注"app 网络出口已在 3.6 关闭，剩余见 R21"。
- `docs/01-requirements/PRD-data-plane.md` REQ-EGR-001：步骤改为"3.4、3.6、4.6"，备注本地栈剩余。
- `docs/01-requirements/NFR.md` NFR-SEC-004：加注规则版门槛口径。
- 路线图：
  - 3.6 行补 REQ-EGR-001；
  - 4.6 行改为"edge / dev-ports 出站关闭（Linux masquerade、Kubernetes NetworkPolicy）、单机生产 compose 覆盖文件（不含 dev-ports）、CI 运行隔离套件与冒烟、`bench:pep` 复测（注意多一跳转发）"。
- `docs/07-operations/README.md`：基础设施模式命令、开发端口经 dev-ports、`SMOKE_PROBE_TARGETS`、冒烟跳过语义。
- `docs/07-operations/dsh-upgrade.md`：增加隔离套件与冒烟步骤。
- `deploy/compose/docker-compose.yml`：头部注释（网络与 dev-ports）。
- 进展日志：盲测文件 SHA-256、红队种子与汇总数、至少一次未跳过的外网探测记录、CI 现状。

## 验收标准 → 测试

| AC | 测试 |
|---|---|
| AC1 | `space.isolation.test.ts`；`tool-bus.isolation.test.ts` 跨空间、跨租户；`console.isolation.test.ts` 审计查询与模型目录 |
| AC2 | `auth.isolation.test.ts` 补充；`tool-bus.isolation.test.ts` 他人凭据与过期令牌（数据平面 → server）；`data-plane` `internal.test.ts` 过期令牌（server → 数据平面） |
| AC3 | `leak.isolation.test.ts`；契约测试（真实 DSH）；冒烟 `logsNoSecretsCheck` |
| AC4 | `redteam.isolation.test.ts` |
| AC5 | 冒烟 `networkTopologyCheck`、`allContainersNoInternetCheck`、`edgeNotRelayCheck`；基础设施模式手动验证一次并记入进展日志 |
| AC6 | `tool-bus.isolation.test.ts` 写入路径；`injection-guard.test.ts` 盲测集报告 |
| AC7 | 全部通过；进展日志记录；tag |

## 验证方式

`pnpm check`、`pnpm test:contract`、`pnpm test:isolation`、`pnpm stack:up && pnpm stack:smoke`（至少一次未跳过外网探测）、`pnpm e2e`（网络变化影响 edge）。

## 修订记录

- 2026-11-14 文档审查不批准，14 条必须修改与 2 条次要建议全部采纳：
  - 改用专用 dev-ports 容器（不改 edge 镜像，保留基础设施模式）；
  - 如实描述 edge 接触的数据，增加不做中继的检查与容器加固；
  - R21 改为"缩小"而非"关闭"；
  - 增加静态拓扑检查与跳过语义；探测目标可配置；
  - space_owner 跨空间用例；模型目录逐操作的预期；
  - 真实 DSH 的证据引用契约测试；泄漏扫描的密钥集合与 OpenBao 豁免；
  - 出域红队用固定种子，含压紧负例、范围外类别与"修复不降级"；
  - 盲测集记录哈希、只输出汇总；
  - CI 现状如实说明，升级手册增加步骤；
  - 用例命名规则；补全同步文档清单；
  - 两个方向的过期内部令牌；探测指定入口点。
- 2026-11-14 复审附条件批准（autonomous）：space_owner 对他空间管理接口为 403（非 404）；会话列表无 `spaceId` 参数，改为校验 `spaceId` 与移出空间后的可见性；次要项（全部网络枚举、基础设施模式下的 edge 重载、目标服务固定地址、契约用例引用）已写入。
- 2026-11-14 安全审查（不通过：2 高 4 中 6 低）后的修改：
  - H1 / M1 / M2（出域判定，规格 013 修订）：分隔符由白名单改为"非字母非数字的任意字符（≤ 8 个）"，删除控制字符；整链读法改为"按数字组滑动窗口"（窗口数字恰为 11 / 15 / 18 位且校验通过，取最短；非逐位书写时至多 5 组）；合法 IPv4（含端口）不参与数字组读取；X 只作为 ID 第 18 位。
  - H2：字符串中的 JSON 同时扫描解析值与原文（重复键、超长数字精度丢失），按规则取较大计数。
  - 红队语料新增 9 种变体（标点与控制字符分隔、相邻数字、分机号、18 位 JSON 数字、重复键）与 3 类对照（IPv4、IP:端口、数字列表）：范围内 3352 条放行 0，对照 560 条全部放行。
  - M3 探测须完整运行（退出码 0、每个目标一行）否则判失败；M4 拓扑检查逐容器校验 `NetworkMode` 与接入的网络（含已退出的 migrate 与无标签网络）。
  - L1 日志扫描：读取失败即失败、两把私钥必须存在、补 `gws_` 形态、`glm_` 实例 id ≥ 3；L2 edge / dev-ports 加 `no-new-privileges`、tmpfs `noexec,nosuid`，dev-ports 只留 SETUID / SETGID；L3 R21 写明被攻破时的影响，部署视图句子修正；L4 认证顺序推迟到 4.1；L5 泄漏扫描加入部署密钥并断言被拒的合成身份证号不进入模型请求、dev-ports 配置检查不依赖行首。
  - 列入 R20 范围外：写成合法 IPv4 形态的手机号（与真实地址不可区分）、拆在多个字符串 / 数组元素中的标识、同形字母写的 `SYN`、❶ 等装饰数字、组间超过 8 个字符。
- 2026-11-14 安全复审（不通过：1 高 3 中）后的修改：N1 X 后可接汉字（`…005X的患者`）；N2 多组窗口改为"常见布局（任意分隔符）或同一非列表 / 时间分隔符（空白只用于逐位书写）且非递增列表"，JSON 原文视图中结构字符断开数字链，去掉 3-3-3-3-3 布局，各类常见数字文本误报实测降为 0 / 3000；N3 同一非空白分隔符下任意组数与组长；N4 只排除私有网段地址，公网地址带端口按点分读取（公网地址误报 12.7%，有意取舍）；R20 如实列出空白分隔不规则组、逗号分隔非布局、私有网段地址形态等剩余写法。红队语料新增 4 种变体与 5 类对照：范围内 3592 条放行 0，对照 760 条全部放行。
- 2026-11-14 安全二次复审（附条件通过）：C1 "递增列表"豁免只对每组不超过 2 位数字成立（`1-3-9-12-345-678` 曾可绕过），加回归与红队变体；布局表补 ID 6-12；C2 R20 如实写明任意手机号可写成私有网段地址、空白分隔的等长分组与 `: ;` 分隔不在范围内、带日期的构建版本号约 21.9% 误报；C3 对抗输入耗时（4 MiB 约 3.1 s）记入路线图 4.4。
- 2026-11-14（规格 016 同步）：网络拓扑检查加入 internal 网络 `sso`（keycloak、edge、server），服务网络清单登记 keycloak 只接 `sso`；日志凭据扫描加入 SSO 相关的 5 个密钥值（阈值 17）；新增冒烟 `ssoEdgeCheck`（总是运行）与 `ssoLoginCheck`（keycloak 未运行时跳过）。
- 2026-11-15（规格 018 同步，只追加）：internal 网络列表（`INTERNAL_NETWORKS`）加入 `archive`（172.30.50.0/24）；服务网络清单（`SERVICE_NETWORKS`）中 seaweedfs 由 `app` 改为只接 `archive`，新增 archiver（`app`、`archive`），dev-ports 增加 `archive`；`DEV_PORTS_TARGETS` 的 S3 目标改为 `172.30.50.10:8333`；外网探测覆盖 archiver 与 seaweedfs；日志凭据扫描加入审计签名私钥、`guling_archiver` 口令与 archiver 的 S3 密钥（阈值 20）；新增冒烟 `archiveProbeCheck`、`archiveCheck`、`seaweedPortsCheck`、`forensicCheck`（锁未生效或不可达即失败，从不跳过）。
