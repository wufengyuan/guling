---
status: accepted
date: 2026-11-14
related: [REQ-TEN-003, REQ-AUD-001, NFR-SEC-002, NFR-PRIV-002, ADR-0006, ADR-0009, ADR-0015, ADR-0016]
---

# ADR-0021 单点登录：server 作为 OIDC 机密客户端（授权码 + PKCE），Keycloak 经 edge 的独立源暴露

## 背景

REQ-TEN-003 要求：生产可通过 OIDC 对接 Keycloak，Keycloak 再对接 LDAP / AD / SAML 或客户 SSO。步骤 2.2 的 `IdentityProvider` 只有本地口令实现。

约束：

- 浏览器只持有古灵自己的会话 Cookie（`HttpOnly`、`SameSite=Strict`，规格 002），令牌不出现在浏览器可读的位置。
- 外网出口只有模型网关（REQ-EGR-001、NFR-PRIV-002）。本地栈 app 网络为 internal（规格 015），新增组件不应再多一个有出站路由的容器。
- 失败即拒绝：身份、签名、回调参数任一环节不确定时，结果是拒绝；登录必须审计。

相关决策：ADR-0006（模块化单体：认证在 server 内完成，不新增认证服务）、ADR-0009（本地 compose：Keycloak 以 profile 提供，网络分区沿用）、ADR-0015（OpenAPI 校验：SSO 路由同样登记在 OpenAPI，失败走重定向而非 JSON 错误）、ADR-0016（审计例外路径：登出总是生效）。

## 决策驱动因素

- 不把 IdP 令牌交给浏览器或内核：古灵只需要"这是谁"。
- 账号由租户管理员开通。SSO 不自动创建成员，也不能借 IdP 中的用户名（可改、可复用、可由目录映射产生）接管成员，尤其是管理员。
- 第三方 Web 组件（Keycloak）不与古灵同源：古灵会话 Cookie 不送给它，它的页面漏洞不落在古灵的源里。
- 依赖最少、协议细节交给成熟实现：签名、`iss` / `aud` / `nonce` / `exp`、授权响应 `iss`（RFC 9207）最容易写错。

## 考虑过的方案

### 协议形态

1. **server 作为机密客户端（BFF），授权码 + PKCE（选定）**：浏览器只被重定向；server 用客户端密钥换取令牌，校验 ID 令牌后签发古灵会话；访问令牌与刷新令牌不保存。
2. **浏览器端公共客户端**：令牌进入浏览器 JavaScript。被否决。
3. **edge 认证代理（oauth2-proxy 等）**：多一个组件，成员映射、绑定与审计仍在 server。被否决。

### OIDC 实现

1. **`openid-client`（选定，锁定精确版本，以安装时满足供应链规则的 6.x 为准，记入设计）**：依赖只有 `jose` 与 `oauth4webapi`。发现地址用完整的 `…/.well-known/openid-configuration`（Keycloak 后端通道发现时返回的是前端发行者），另行校验 `issuer` 等于配置。
2. **自写**：声明校验、算法限制、混淆攻击防护容易遗漏。被否决。

### 成员映射与绑定

1. **管理员按成员开启 SSO + 首次登录绑定 + 特权成员不走 SSO（选定）**：
   - 成员默认不允许 SSO，租户管理员逐个开启（`sso_enabled`）。
   - 以白名单内的声明匹配本租户已开启 SSO、状态正常的成员登录名：`preferred_username`，或要求 `email_verified=true` 的 `email`。匹配前做 NFC 规范化，不区分大小写。
   - 首次登录绑定 `(issuer, sub)`（只存 HMAC），之后只认该绑定。
   - 平台管理员与租户管理员本步不能经 SSO 登录（保留口令作为应急）。
   - 不同租户不得共用同一发行者。
   - IdP 侧须关闭自助注册与改用户名（运维要求，演示 realm 中已关闭）。
2. **管理员预先绑定 `(issuer, sub)`**：管理员通常不知道 `sub`，不可行。
3. **首次绑定要求已有本地会话（账户关联）**：SSO 成员通常没有本地口令。
4. **即时创建成员**、**只按登录名匹配不绑定**：被否决（越权、改名接管）。

### Keycloak 的位置

1. **独立源（选定）**：
   - edge 增加一个 `server` 块，监听另一端口（本地 `127.0.0.1:18081`；生产为独立主机名）；
   - 只放行租户 realm 的授权、登录交互与静态资源路径，其他路径（`master` realm、`/admin`、账户控制台、客户端注册、令牌端点）一律 404；
   - 转发前从 `Cookie` 头中去掉古灵会话 Cookie，因为 Cookie 不按端口隔离；
   - Keycloak 只接新的 internal 网络 `sso`（成员：keycloak、edge、server），不接 app 网络；
   - server 经 `sso` 网络访问令牌与密钥端点（后端通道）。
   - 不新增有出站路由的容器。
   - 本地以不同站点运行：Keycloak 对外为 `http://localhost:${SSO_PORT}`，工作台为 `http://127.0.0.1:${EDGE_PORT}`，跨站的 Cookie 行为在本地即被测试覆盖。Keycloak 镜像锁定 `26.4.7`（hostname v2 需要 25 及以上）。
2. **与古灵同源（`/realms/` 反代）**：古灵会话 Cookie 被送到 Keycloak，Keycloak 页面漏洞落在古灵源内。被否决。
3. **Keycloak 自己发布宿主端口**：多一个有出站路由的容器（R21）。被否决。

### 租户与 IdP 的对应

1. **部署配置 `OIDC_PROVIDERS`（选定，本步）**：每个租户至多一个 IdP，发行者在租户间不重复，`(issuer, clientId)` 与客户端密钥不重复；客户端密钥只以文件提供；发行者须在域内（server 无外网出口；对接客户 SSO 经域内 Keycloak 转接）。
2. **数据库表 + 控制台**：推迟。

## 决策

server 作为 OIDC 机密客户端（授权码 + PKCE，`response_mode=query`），实现为 `openid-client`；Keycloak 经 edge 的独立源暴露、只接 internal `sso` 网络。

- **发起**：`GET /api/auth/oidc/{tenantCode}/start` 生成 `state`、`nonce`、PKCE 校验码，与租户代码、配置的发行者一起写入加密 Cookie（AES-256-GCM，10 分钟，`HttpOnly`、`SameSite=Lax`、路径限定该租户回调），重定向到 IdP。
- **回调**：`GET /api/auth/oidc/{tenantCode}/callback` 要求路径中的租户与 Cookie 中的一致，再由 `openid-client` 校验 `state`、授权响应 `iss`（RFC 9207）、ID 令牌签名（算法白名单）、`iss`、`aud`、`exp`（明确的时钟容差）与 `nonce`。
- **成员映射**：见上。绑定、会话签发与审计在同一事务中提交。
- **审计**：
  - `auth.login`（`method`）、`auth.login-failed`（租户由租户代码确定，与账号是否存在无关）、`member.idp-bound`、`auth.logout`；
  - 登录与绑定的审计写入失败则拒绝；
  - 登出总是生效，审计失败只告警。本决策把"用户登出"加入 ADR-0016 的例外清单：登出虽有请求方在等结果，但它只收回访问权，若因审计失败回滚，会话将继续有效——这是失败即放行，违背宪章 4。
- **口令登录**：SSO 租户可配置关闭非特权成员的口令登录；控制台可新建不设口令的成员（R10）。
- **认证顺序**：认证在请求体解析之前执行（`onRequest`）。

## 后果

- **正面**：
  - 浏览器与内核看不到 IdP 令牌；
  - 改名、复用或目录映射产生的用户名不能接管成员，管理员不经 SSO；
  - Keycloak 不与古灵同源，也不新增外网出口；
  - 本地口令登录保留。
- **负面**：
  - 新增依赖 `openid-client`（及 `jose`、`oauth4webapi`）；
  - edge 多一个监听端口；
  - 管理员需逐个开启成员的 SSO；
  - 管理员本步只能用口令登录；
  - IdP 中停用的人在古灵会话到期（绝对 12 小时）前仍可使用现有会话；
  - IdP 侧会话不随古灵登出而结束。
- **风险**：
  - IdP 不可用时 SSO 成员无法登录；
  - 后端通道端点必须与发现地址同源、IdP 必须声明支持 RFC 9207，否则首次发现即视为失败（该租户 SSO 不可用，记告警）。
  - 主体 HMAC 密钥（`OIDC_SUBJECT_KEY_FILE`）实际上不可轮换：轮换即须所有 SSO 成员重新绑定；状态 Cookie 密钥独立，可随时轮换。
  - 提权：授予特权角色时自动关闭该成员的 SSO 并吊销其会话；关闭 SSO 即吊销会话。
  - 后续：后端通道登出或缩短 SSO 会话的绝对时长；控制台管理 IdP 与改绑。

## 验证方式

- 单测（假 IdP）：state / nonce / PKCE / RFC 9207 / 算法白名单 / 时钟容差 / 重复参数 / 租户混淆；成员映射、绑定、特权成员拒绝；审计失败即拒绝且绑定回滚；口令登录审计等量；日志不含授权码、`state`、声明。
- 隔离测试：他租户发行者的令牌不能登录本租户；未开启 SSO、停用、特权成员被拒；数据库权限。
- 冒烟（profile `sso`）：经 Keycloak 登录合成用户取得 `/api/me`；未开通用户被拒；edge 独立源只放行白名单路径且不转发古灵会话 Cookie。

## 补充（2026-11-15，ADR-0024，步骤 4.3a）

- OIDC 客户端密钥改由 `OIDC_PROVIDERS[].clientSecretRef`（格式 `platform:server/oidc/<租户代码>#clientSecret`，须指向本条目自己的租户）从 OpenBao 读取；`clientSecretFile` 只在文件后端（宿主机开发）下使用，两者必须且只能有一个。
- 状态 Cookie 密钥与主体 HMAC 密钥改从 `platform/server/oidc-keys`（`stateKey`、`subjectKey`）读取；主体密钥原值迁入，已绑定成员不受影响（规格 019 AC4）。

## 补充（2026-11-15，ADR-0030，步骤 4.6，规格 025）

- 启用安全 Cookie（`COOKIE_SECURE=true`）时：会话 Cookie 名为 `__Host-guling_session`，OIDC 状态 Cookie 名为 `__Host-guling_oidc`。
- 两种模式下，状态 Cookie 的路径都由"该租户的回调路径"改为 `/`：`__Host-` 前缀要求 `Path=/`、`Secure`、无 `Domain`。`HttpOnly`、`SameSite=Lax`、10 分钟有效与加密不变。
- 安全模式下只读取带前缀的名称，不回退读取旧名；请求带旧名时，按其原路径以 `Max-Age=0` 清除（会话为 `/`，旧状态 Cookie 为该租户的回调路径）。
- 理由：防止兄弟主机写入 Cookie（4.1 安全审查 L4）。代价：同一浏览器的两个并发登录中，后发起者覆盖先发起者，先发起者的回调因 `state` 不符被拒；状态 Cookie 在 10 分钟内随同源请求发送。安全模式部署升级后全部用户须重新登录一次。

## 补充（2026-11-22，ADR-0026，步骤 4.3c 第一部分）

按 ADR-0026（规格 021）：国密模式下状态 Cookie 为 `v2.`（SM4-CTR + HMAC-SM3，附加数据 `guling-oidc-state-v2`，密钥由状态密钥经 HKDF-SM3 派生），`v1.` 被拒；主体 HMAC 为 HMAC-SM3，`members.idp_subject_alg` 记录算法（迁移 0032），存量 `sha256` 绑定在下次 SSO 登录成功时改写并审计 `member.idp-rebound`。PKCE `S256` 是协议规定，经 `INTL.hash`（协议例外）。`intl` 下格式与行为不变。只属于切换的部分（`sm` 策略集的应用、`audit.alg-switched` 的实际写入、旧签名能力的收回）随第二部分（路线图 8.2）；第一部分 `GULING_CRYPTO=sm` 在启动时拒绝（`crypto.sm-not-enabled`）。
