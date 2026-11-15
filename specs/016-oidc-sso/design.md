---
status: approved (autonomous, 2026-11-14)
spec: 016-oidc-sso
adrs: [ADR-0021]
---

# 单点登录与登录审计 设计

## 方案

### 领域（`packages/core/src/oidc-login.ts`、`auth-service.ts`）

- **端口 `OidcClient`**（server 适配器以 `openid-client` 实现）：
  - `authorizationUrl({ state, nonce, codeChallenge })`；
  - `exchange(callbackUrl, { state, nonce, codeVerifier, expectedIssuer }) → { issuer, subject, login }`。
  - 适配器内完成 RFC 9207 `iss`、令牌交换与 ID 令牌校验。
  - 只返回登录名声明（白名单：`preferred_username`，或 `email_verified=true` 时的 `email`），不返回其他声明。
  - 任何失败抛 `OidcFailure(reason)`。`reason` 为固定码：`idp-error` / `iss` / `exchange` / `id-token` / `claim`，不携带 IdP 的消息或 `cause`。
- **`OidcLoginService`**：
  - `start(tenantCode)`：
    - 查租户（状态正常）与 IdP 配置；生成 `state`、`nonce`（各 32 字节随机）与 PKCE 校验码；
    - 返回授权 URL 与加密 Cookie。
  - `finish(tenantCode, cookie, query)`：
    1. 解密并校验 Cookie：版本、未过期、租户代码与路径一致、`state` 一致。失败 → 只记日志（租户不可信）。
    2. 查询参数中任一键重复即拒绝；有 `error` → `idp-error`。
    3. 调 `exchange`。
    4. 登录名规范化：NFC；不符合成员登录名格式（ASCII）→ `claim`；只对 ASCII 小写折叠，比较只在应用层一处进行（不依赖数据库排序规则）。
    5. 在一个 `inTenant` 事务内：
       - `findSsoMember(tenantId, login)`：不区分大小写匹配；状态正常、`sso_enabled`、非特权。多于一个匹配 → 拒绝。
       - 未绑定：`bind_member_idp(member_id, issuer, subject_hmac)`。返回 false 时重读：等于本次 HMAC 则视为已绑定，否则 `subject-mismatch`；唯一约束冲突同样为 `subject-mismatch`。成功写 `member.idp-bound`。
       - 已绑定：比较 HMAC，不等 → `subject-mismatch`。
       - 签发会话，写 `auth.login`（`method: 'oidc'`）。
       - 审计写入失败则整个事务回滚，绑定也回滚。
    6. 失败分支（租户可信时）写 `auth.login-failed`（`reason`：`idp-error` / `iss` / `exchange` / `id-token` / `claim` / `not-provisioned` / `subject-mismatch` / `disabled` / `privileged`），再抛 `unauthenticated`。
  - SSO 登录不检查也不重置口令锁定计数。
- **`subject_hmac`**：`HMAC-SHA256(subjectKey, issuer + '\n' + sub)` 的十六进制，`subjectKey` 来自 `OIDC_SUBJECT_KEY_FILE`。该密钥实际上不可轮换：轮换即须所有 SSO 成员重新绑定（关闭再开启 SSO），运维文档写明。
- **加密状态 Cookie**：
  - AES-256-GCM，密钥来自 `OIDC_STATE_KEY_FILE`（可随时轮换：只影响进行中的登录），12 字节随机 IV，附加数据为固定版本标签。
  - 内容：`{ v, tenantCode, issuer, state, nonce, codeVerifier, exp }`。
  - 名称为 `guling_oidc`，启用安全 Cookie 时为 `__Secure-guling_oidc`。
  - `HttpOnly`、`SameSite=Lax`、`Path=/api/auth/oidc/<tenantCode>/callback`、`Max-Age=600`，`Secure` 跟随 `COOKIE_SECURE`。
  - 不复用 `@fastify/cookie` 的签名：校验码与 `nonce` 需要保密，签名只防篡改不保密。
- **`AuthService`**：口令登录与 SSO 共用会话签发与审计。
  - **口令登录**：
    1. 限流放行后，按租户代码查租户。租户不存在 → 401，不写审计。
    2. 认证。`LocalIdentityProvider` 不变：失败计数与锁定在自身事务中先提交，不随审计回滚。
    3. 成功：签发会话与 `auth.login`（`method: 'password'`）同一事务。
    4. 失败：写 `auth.login-failed`（`reason`：`invalid-credentials` / `locked` / `password-disabled`；成员存在时含成员 id）。对外一律 401。
    5. 无论账号是否存在都写一条（等量）。审计写入失败 → 一律 503。
    6. `passwordLogin: false` 的租户，非特权成员的口令登录视为失败（`password-disabled`），对外与口令错误相同。
  - **登出**：先吊销会话，再写 `auth.logout`。审计失败只记 `audit.write-failed` 告警，仍返回 204。

### server

- **适配器 `apps/server/src/oidc-client.ts`**：
  - `openid-client` 锁定精确版本，以安装时满足供应链规则（`minimumReleaseAge`）的 6.x 为准，写入本设计修订记录。
  - `discovery(new URL(discoveryUrl))` 使用完整的 well-known 地址。之后显式校验：
    - `issuer` 等于配置；
    - `token_endpoint`、`jwks_uri` 与发现地址同源；
    - 声明支持 `authorization_response_iss_parameter_supported`。
  - 客户端元数据：`token_endpoint_auth_method: 'client_secret_basic'`、`id_token_signed_response_alg: 'RS256'`（固定）。
  - 授权码交换用 `authorizationCodeGrant`（`pkceCodeVerifier`、`expectedState`、`expectedNonce`、`idTokenExpected: true`），`clockTolerance` 30 秒。
  - `http://` 只在 `allowInsecureRequests` 开启时使用。
  - 发现与令牌请求 5 秒超时；发现结果按租户缓存，失败（含上述三项校验不通过）缓存 30 秒（防放大），记告警 `oidc.discovery-failed`（不含 IdP 返回内容）。
  - 回调 URL = 配置的 `redirectUri` + 原始查询串，不从请求头推导。
- **路由**（OpenAPI `internal.yaml`，`security: []`，`x-req: [REQ-TEN-003]`）：
  - `getOidcStart`：`/api/auth/oidc/{tenantCode}/start`，`tenantCode` 带 `pattern`。
  - `oidcCallback`：`/api/auth/oidc/{tenantCode}/callback`，查询参数宽松声明（`additionalProperties: true`）。
  - 两者只有 302 响应。路由级错误处理把一切错误（含 schema 校验失败、限流）转为 `302 /login?error=sso-failed`。
  - 两者按来源地址限流：SSO 独立的限流桶（容量大于口令登录，同一出口地址后有大量员工）；`auth.login-failed` 只在放行后写入。
- **请求日志**：pino 请求序列化器对 `/api/auth/oidc/` 路径去掉查询串。edge 的回调 location 使用不含 `$args` 的日志格式。
- **认证顺序**：
  - `openapi-routes.ts` 中需要认证的路由改用路由级 `onRequest`。全局 `onRequest`（Cookie 解析、同源防护）先于路由级执行，所以跨源请求仍为 403。
  - 内部监听器（`internal.ts`）的服务令牌认证同样移到 `onRequest`。
  - 测试枚举全部路由（含 HEAD 与内部监听器），断言不需要认证的集合恰为 {登录、SSO 发起、SSO 回调、健康检查}。
- **成员 SSO 开关**：`setMemberSso`（`PUT /api/admin/members/{memberId}/sso`，`{ enabled }`，租户管理员）。
  - 特权成员开启 → 409。
  - 经数据库函数 `set_member_sso` 写入。关闭时同时清除绑定，并在同一事务中吊销该成员全部 Web 会话与内核会话凭据（复用停用成员的吊销路径）。
  - `setMemberTenantRoles` 授予 `tenant_admin`（或平台管理员标志变化）时，若该成员已开启 SSO，同一事务中关闭 SSO、清除绑定、吊销会话。
  - 同事务写 `member.sso-changed`（`before` / `after`，是否清除了绑定，原因 `admin` / `privileged-role`）。
- **配置**（`config.ts`，zod）：
  - `OIDC_PROVIDERS`：未设置或空数组时，SSO 路由一律重定向到错误码。
  - `OIDC_STATE_KEY_FILE`、`OIDC_SUBJECT_KEY_FILE`：只在有 IdP 时必填，各 64 个小写十六进制字符，两者不得相同。
  - 校验项：AC8 全部；`redirectUri` 的路径必须是 `/api/auth/oidc/<租户代码>/callback`；`https` 校验（`GULING_ALLOW_INSECURE_OIDC=1` 例外，生产环境拒绝该开关）。
  - `clientSecretFile` 读取后去首尾空白，空即拒绝；客户端密钥在租户间重复即拒绝。
- **启动**：不做发现（延迟到首次使用）；只做静态校验。

### 数据（迁移 `0014_member_sso.sql`）

`members` 增加列：

| 列 | 定义 | 数据级别 | 加密 |
|---|---|---|---|
| `sso_enabled` | `boolean not null default false` | L1 | 否 |
| `idp_issuer` | `text`，≤ 255 | L1 | 否 |
| `idp_subject_hmac` | `text`，64 位十六进制 | L2 | 否；只存 HMAC，原值不落库 |

- 约束：`check ((idp_issuer is null) = (idp_subject_hmac is null))`；唯一约束 `(tenant_id, idp_issuer, idp_subject_hmac)`。
- 权限：应用角色对三列没有 insert 与 update 权限（插入时取默认值），只能经下列函数写入。
- 函数模板沿用 0002：`security definer`、`set search_path = pg_catalog, public, pg_temp`、对象带 schema、`revoke execute … from public`、只授权 `guling_app`。
  - `bind_member_idp(p_member uuid, p_issuer text, p_subject_hmac text) returns boolean`：
    - 租户取自 `app.tenant_id`，缺失即报错；
    - 更新条件：`tenant_id = 当前租户`、`id = p_member`、`status = 'active'`、`sso_enabled`、非特权（`not platform_admin and not 'tenant_admin' = any(tenant_roles)`）、两列为空；
    - 返回是否更新了一行。
  - `set_member_sso(p_member uuid, p_enabled boolean) returns table(before boolean, cleared boolean)`：限当前租户；开启要求非特权（纵深防御，应用层另行检查）；关闭时清除绑定。
  - 不提供单独的解除绑定函数（关闭 SSO 即解除，且有审计）。
- `pnpm db:docs`。

### 工作台

- **登录页**："单位账号登录"按钮读取租户代码，执行 `location.assign('/api/auth/oidc/' + encodeURIComponent(code) + '/start')`。
- `/login?error=sso-failed` 显示："单位账号登录未成功，请联系管理员确认是否已开通"。
- **控制台成员页**：
  - 新建成员时可选"仅单位账号登录（不设口令）"；
  - 成员行有"单位账号登录"开关（非特权成员），调用 `setMemberSso`。

### 部署

- **网络**：新增 `sso` 网络（`internal: true`），成员为 keycloak（172.30.40.10）、edge、server。冒烟拓扑检查加入 `sso` 为 internal 网络，并在服务清单中登记各服务允许接入的网络。
- **keycloak 服务**（profile `sso`）：
  - 镜像 `quay.io/keycloak/keycloak:26.4.7`，`start-dev --import-realm`。
  - 环境变量：`KC_HOSTNAME=http://localhost:${SSO_PORT}`、`KC_HOSTNAME_BACKCHANNEL_DYNAMIC=true`、`KC_HTTP_ENABLED=true`、`KC_HEALTH_ENABLED=true`。
  - 不创建 `master` 管理员（不设 `KC_BOOTSTRAP_ADMIN_*`）。
  - 加固：`cap_drop: [ALL]`、`no-new-privileges`、`mem_limit`。
  - 健康检查：bash 经 `/dev/tcp` 访问管理端口 9000 的 `/health/ready`（镜像无 curl）。
  - `start-dev` 只用于本地；生产部署见 4.6。
- **`pnpm stack:up` 生成**（密钥与口令只在不存在时生成并保存在 `.env`，从不覆盖；realm 文件每次按 `.env` 中的值重新生成，端口改变即随之更新；目录 `.generated/keycloak/` 为 0700、文件 0644——与现有 `.generated/secrets` 处理一致：容器用户需可读，目录限宿主用户）：
  - `.generated/keycloak/guling-demo-realm.json`，内容：
    - realm `guling-demo`：关闭注册、改用户名、重复邮箱，开启暴力破解防护；
    - 客户端 `guling`：机密客户端，精确回调 `http://127.0.0.1:${EDGE_PORT}/api/auth/oidc/demo-hospital/callback`，`webOrigins` 空，无直接授权与隐式授权，`pkce.code.challenge.method=S256`；
    - 合成用户 `sso-doctor`（已开通）与 `sso-stranger`（未开通）。
  - 口令与客户端密钥生成到 `.env`（`SSO_DEMO_PASSWORD`、`OIDC_DEMO_CLIENT_SECRET`）。
  - `.generated/secrets/oidc_client_secret`、`oidc_state_key`、`oidc_subject_key`：compose secrets，只挂载给 server。
- **edge**：新增 `server` 块，监听 8081，宿主 `127.0.0.1:${SSO_PORT:-18081}`。
  - 只放行以下 location，反代到 172.30.40.10:8080（固定地址，无 `resolver`）：
    - `= /realms/guling-demo/protocol/openid-connect/auth`（精确匹配，`…/auth/device` 等不放行）
    - `^~ /realms/guling-demo/login-actions/`
    - `^~ /resources/`
  - 其余一律 404；`$request_uri` 含 `;`、`%2e`、`%2f`、`%5c`、`\\` 或 `..` 时也一律 404（`proxy_pass` 不带 URI 时转发原始 URI，防止与 nginx 规范化后的匹配不一致）。
  - `proxy_set_header Cookie`：经 `map` 去掉 `guling_session` 与 `guling_oidc` 的全部出现（同名多次出现也去掉）；以回显 `$http_cookie` 的桩上游测试，而非静态检查。生产部署（4.6）以 `__Host-` 前缀命名古灵会话 Cookie，防兄弟主机写入（登录 CSRF）。
  - 不加古灵的 CSP 与 `X-Frame-Options`（由 Keycloak 自己的头生效），只加 `X-Content-Type-Options` 与 `Referrer-Policy`。
  - 主 `server` 块中回调的 location（`/api/auth/oidc/`）使用不含 `$args` 的访问日志格式，并重复 `/api/` 的代理头（`Host $http_host`、覆盖 `X-Forwarded-For`、`X-Forwarded-Proto`），否则同源防护与限流的来源地址失效。该 location 的 `error_log` 设为 `crit`（上游错误时 nginx 会记录含查询串的请求行；授权码一次性、绑定 PKCE 与客户端密钥，剩余风险可接受）。
  - `localhost` 可能先解析为 `::1`：SSO 端口同时发布在 `127.0.0.1` 与 `[::1]`（实现时验证 Node fetch 与 Chromium 的行为并记入进展日志）。
- **server 环境**：
  - `OIDC_PROVIDERS` 始终设置，指向演示租户：
    - 发现地址 `http://172.30.40.10:8080/realms/guling-demo/.well-known/openid-configuration`；
    - `issuer` 为 `http://localhost:${SSO_PORT}/realms/guling-demo`；
    - 回调为 `http://127.0.0.1:${EDGE_PORT}/api/auth/oidc/demo-hospital/callback`。
  - `GULING_ALLOW_INSECURE_OIDC=1`（本地无 TLS）。
  - 未启用 profile 时发现失败，SSO 一律重定向到错误码。
- **启用**：`COMPOSE_PROFILES=sso pnpm stack:up`（compose 的全局 profile 变量）。之后不带该变量的 `up` 不会启动 keycloak，`--remove-orphans` 不会删除它，因为它仍在 compose 文件中。
- **bootstrap**：`DEMO_SSO_MEMBER=sso-doctor` 为演示租户开通该成员（无口令，`sso_enabled`，非特权）。
- **冒烟扩展**：
  - `ssoLoginCheck`：keycloak 未运行时跳过。检查内容：
    - 发起登录；
    - 跟随跳转到 Keycloak 登录表单；
    - 提交合成凭据；
    - 回调后取得 `/api/me` 为 `sso-doctor`；
    - `sso-stranger` 被拒；
    - `auth.login` 有记录。
  - `ssoEdgeCheck`：不依赖 keycloak，总是运行（白名单之外的路径由 edge 直接 404）。检查内容：
    - `/realms/master/`、`/admin/`、`/realms/guling-demo/account`、`/realms/guling-demo/clients-registrations/`、`/realms/guling-demo/protocol/openid-connect/token` 一律 404；
    - 转发到 Keycloak 的请求不含古灵会话 Cookie：Keycloak 不可插桩，以 edge 的 `nginx -T` 静态检查 `map` 与 `proxy_set_header` 代替。
  - `ssoEdgeCheck` 另含 `/realms/guling-demo/login-actions/..%2f..%2fmaster/` 与 `..;/` 变体 404。
  - `logsNoSecretsCheck` 的密钥集合加入 `OIDC_DEMO_CLIENT_SECRET`、`OIDC_STATE_KEY`、`OIDC_SUBJECT_KEY`、`SSO_DEMO_PASSWORD`。
  - 实现时在本机 Compose 版本上验证：关闭 profile 后的 `up --remove-orphans` 不删除 keycloak，结果记入进展日志。
- **e2e**：`e2e/browser/sso.spec.ts`，keycloak 未运行时 `test.skip`。在跨站（`localhost` 与 `127.0.0.1`）下走完单位账号登录。

## 接口改动

OpenAPI `internal.yaml`：

- 新增 `getOidcStart`、`oidcCallback`（302）、`setMemberSso`；
- `login` 补 503（审计失败）；
- `createMember` 的 `password` 明确为可选（仅单位账号登录）。

## 数据改动

迁移 `0014_member_sso.sql`（见上）；`pnpm db:docs`。

## 安全与隐私影响

- **令牌**：IdP 令牌不保存、不记录、不进入浏览器（BFF）。
- **协议防护**：
  - `state`、`nonce`、PKCE、RFC 9207 `iss`、按租户回调路径与 Cookie 中的发行者，防 CSRF、重放、授权码拦截与 IdP 混淆；
  - 算法白名单与明确的时钟容差。
- **防接管**：
  - 成员逐个开启 SSO；
  - 特权成员不经 SSO；
  - 声明白名单（`email` 须已验证）；
  - 绑定 `(issuer, sub)` 的 HMAC；
  - 发行者在租户间唯一；
  - IdP 关闭注册与改用户名。
- **审计**：绑定、会话与审计同一事务，失败即拒绝；登出总是生效；口令登录审计等量，不泄露账号是否存在。
- **独立源**：
  - Keycloak 不与古灵同源，古灵会话 Cookie 在 edge 被去掉；
  - 只放行登录必需的路径，`master`、`/admin`、账户控制台、客户端注册与令牌端点不可达；
  - Keycloak 只接 internal `sso` 网络，接触不到数据库、缓存、OpenBao 与内部接口。
- **日志**：回调查询串、IdP 错误与声明不进日志。
- **认证顺序**：认证先于请求体解析，未认证一律 401（跨源为 403）。
- **剩余风险**：
  - IdP 中停用的人在古灵会话到期前仍可使用（绝对 12 小时）；
  - 租户是否配置 SSO 可被观察到；
  - 未认证请求可写入 `auth.login-failed`（以限流约束；每条审计取租户咨询锁并永久留在哈希链中）；
  - 发行者须在域内：server 无外网出口，对接客户 SSO 经域内 Keycloak 转接。
  - 非特权成员的首次绑定仍是"首次使用即信任"：管理员开启 SSO 前须确认古灵登录名与该员工在 IdP 中的用户名一致。
- **依赖**：新增 `openid-client`（及 `jose`、`oauth4webapi`），锁定精确版本，只由 `apps/server` 依赖。

## 被否决的更简单方案

见 ADR-0021：浏览器端公共客户端、edge 认证代理、自写 OIDC 校验、即时创建成员、只按登录名匹配、管理员预先绑定、同源反代、Keycloak 自己发布端口。另：

- 复用 `@fastify/cookie` 签名：不保密校验码与 `nonce`；
- Keycloak 接 app 网络：接触面过大；
- 服务端存储一次性 `state`：重放已由 IdP 一次性授权码与 PKCE 覆盖，不增加存储。

## 偏离

- 管理员经 SSO、控制台管理 IdP、RP / 后端通道登出推迟（规格"不做"）。
- R10 以租户级 `passwordLogin: false` 与"仅单位账号登录"的新建方式交付，不提供"清除已有口令"。

## 需要同步的文档

- arc42：
  - 05（构件：OIDC 适配器、AuthService）；
  - 06（登录运行时视图）；
  - 07（7.1 网络表加 `sso`、keycloak；edge 第二个监听；7.2）；
  - 08（认证；第 58 行"所有请求同源"在 IdP 一跳不再成立）；
  - 11（R10 交付方式；R21 不变：edge 仍是唯一的入站转发容器）。
- 运维文档：`OIDC_PROVIDERS`、`OIDC_KEY_FILE`、`GULING_ALLOW_INSECURE_OIDC`、`COMPOSE_PROFILES=sso`、成员 SSO 开关、IdP 侧要求（关闭注册与改用户名）。
- PRD：REQ-TEN-003 注；`PRD-approval-audit.md` 中 REQ-AUD-001 注（登录、登出、绑定事件入链）。
- 规格 015：冒烟检查与服务网络清单。
- `docker-compose.yml`：头部注释与固定地址注释。
- `bootstrap.ts`：SSO 演示成员。
- ADR-0016：例外路径加入"用户登出"（见 ADR-0021）。
- ADR-0021 状态；路线图与进展日志。

## 验收标准 → 测试

用例名以 `REQ-TEN-003` / `REQ-AUD-001` / `NFR-SEC-002` 开头。

| AC | 测试 |
|---|---|
| AC1、AC2、AC4 | `apps/server/test/oidc.test.ts`：进程内假 IdP（发现、JWKS、令牌端点，发现主机与发行者主机不同，`jose` 签 ID 令牌）。覆盖：篡改签名、`alg` 为 `none` / HS256 / 未知 `kid`、`iss`、`aud`、`nonce`、过期超容差、RFC 9207 `iss` 缺失或不符、`state`、重复参数、IdP `error`、授权码重放、租户 A 的 Cookie 配租户 B 的回调、Cookie 篡改、过期、换密钥。断言 Cookie 属性。令牌、授权码、校验码、客户端密钥、声明在日志、响应与审计中出现 0 次 |
| AC3、AC5、AC6 | `packages/core/test/oidc-login.test.ts`（假 `OidcClient`）；`apps/server/test/oidc.isolation.test.ts`（真实数据库）。覆盖：绑定；同名另一主体；主体已绑定他人；大小写与 Unicode 变体；`email` 未验证；未开启 SSO；停用；特权成员；并发首次登录只绑定一次；审计失败时绑定回滚；他租户发行者；`bind_member_idp` 对他租户成员影响 0 行；应用角色对新列的 insert 与 update 被拒；`bind_member_idp` 对特权成员影响 0 行；SSO 开关与审计；关闭 SSO 后旧 SSO 会话 401、内核凭据失效；授予租户管理员时自动关闭 SSO 且旧会话 401 |
| AC5（口令） | `apps/server/test/auth.isolation.test.ts`：存在与不存在的账号审计条数相同、状态相同（含审计失败）；锁定计数不随审计失败回滚；登出在审计失败时仍生效 |
| AC7 | `apps/server/test/auth-order.test.ts`：路由枚举与未认证集合；畸形请求体 401；跨源 403；内部监听器 |
| AC8 | `apps/server/test/config.test.ts` |
| AC9 | `tools/stack/test/keycloak-realm.test.ts`（生成的 realm 逐项断言：关闭注册、改用户名、重复邮箱，暴力破解防护，精确回调、空 `webOrigins`、无直接与隐式授权、PKCE S256、无 `master` 管理员）；edge Cookie 剥离以回显桩上游测试；冒烟 `ssoLoginCheck`（keycloak 未运行时跳过）、`ssoEdgeCheck`（总是运行）；`e2e/browser/sso.spec.ts` |
| AC10 | `auth.isolation.test.ts`（`passwordLogin: false`）；`apps/workbench/test/console/MembersPage.test.tsx`（仅单位账号登录、SSO 开关） |

## 验证方式

`pnpm check`、`pnpm test:isolation`、`pnpm stack:up && pnpm stack:smoke`、`COMPOSE_PROFILES=sso pnpm stack:up && pnpm stack:smoke`（SSO 项未跳过）、`pnpm e2e`。

## 修订记录

- 2026-11-14（文档审查不批准 19 条、安全设计审查不通过 2 高 8 中 10 低，全部采纳）：
  - 成员逐个开启 SSO，特权成员不经 SSO，声明白名单，绑定存 HMAC，发行者在租户间唯一；
  - Keycloak 改为独立源与 internal `sso` 网络，edge 路径白名单、去掉古灵 Cookie；
  - 按租户回调，RFC 9207，状态 Cookie 加密；
  - 绑定、会话与审计同一事务，口令登录审计等量，登出总是生效；
  - 数据库函数按租户限定，迁移写明权限；
  - 日志去查询串；完整发现地址；配置校验与生产拒绝不安全开关；
  - `onRequest` 与同源防护的顺序；R10 交付方式；跨站本地测试；启用 profile 的方式；
  - 文档同步清单。
- 2026-11-14（复审：文档审查附 8 条条件批准、安全审查附条件通过，条件全部写入）：首次发现时的同源与 RFC 9207 校验（不再写作启动时拒绝）；RFC 9207 必须；ID 令牌算法固定 RS256；登出列入 ADR-0016 例外清单；授予特权角色自动关闭 SSO 并吊销会话、关闭 SSO 即吊销会话，数据库函数加非特权条件；状态密钥与主体 HMAC 密钥分开；realm 生成器单测与控制台测试文件；edge 精确匹配、编码路径 404、Cookie 剥离以回显桩测试、回调 location 的代理头与日志级别；SSO 独立限流桶；5 秒超时；只对 ASCII 折叠；首次绑定的剩余风险写入运维文档。
- 2026-11-14（实现）：
  - `openid-client` 锁定 6.8.9（6.9.0 发布不足 3 天，被供应链规则挡住），依赖 `jose` 6.2.17、`oauth4webapi` 3.8.8；测试的假 IdP 以 `jose` 签名（server 的开发依赖）。
  - `openid-client` 默认不校验经后端通道取得的 ID 令牌签名：开启 `enableNonRepudiationChecks`，否则篡改签名与未知 `kid` 会被接受（测试覆盖）。
  - `GULING_ALLOW_INSECURE_OIDC`：原写"生产环境拒绝该开关"与本地栈（镜像为 `NODE_ENV=production`）冲突，改为与 `GULING_ALLOW_INSECURE_COOKIE` 相同——该开关是显式确认，生产环境未设置时 `http` 一律拒绝，值不为 1 即拒绝启动。
  - 设计未点名的原因码：重复查询参数为 `idp-error`；不区分大小写匹配到多个成员为 `not-provisioned`（计入任意状态的成员，更严）；回调时租户已停用为 `disabled`。
  - `passwordLogin: false` 在口令校验之后判断（`auth_login_lookup` 不返回角色），口令正确时同样拒绝。
  - 关闭 SSO 只在由开到关时吊销会话（从未开启的成员不受影响），审计照写；bootstrap 的 `--reset` 把 SSO 成员提为管理员时同样吊销并审计。
  - 状态密钥与主体密钥直接使用两个密钥文件（tasks 中的 HKDF 子密钥已被设计修订取代）；SSO 限流桶 120、每秒补 2。
  - OpenAPI 两个 SSO 路由的 `tenantCode` 补 `pattern`；格式不合法同样重定向（路由级错误处理）。
  - 本机 Docker Desktop 不能发布 `[::1]`：只发布 `127.0.0.1`，`localhost` 在本机先解析为 IPv4（Node fetch 与 Chromium 实测可达）。Compose v2.31.0 实测：不带 profile 的 `up --remove-orphans` 不删除运行中的 keycloak；不带 profile 的 `down` 会留下 keycloak 而删不掉 `sso` 网络——`stack:down` / `reset` / `ps` 改为 `--profile '*'`。realm 变化时以标签哈希强制重建 keycloak（`--import-realm` 会跳过已存在的 realm）。

## 修订记录（规格 019，步骤 4.3a，2026-11-15）

- AC8 配置：`OIDC_PROVIDERS[]` 增加 `clientSecretRef`（`platform:server/oidc/<租户代码>#clientSecret`，须指向本条目的租户），与 `clientSecretFile` 必须且只能有一个；`clientSecretFile` 只在文件后端下使用。状态密钥与主体密钥改从 `platform/server/oidc-keys` 读取（原值迁入，已绑定成员不受影响）。
