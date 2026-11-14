---
status: approved (autonomous, 2026-11-14)
spec: 016-oidc-sso
requirements: [REQ-TEN-003, REQ-AUD-001, NFR-SEC-002]
roadmap-step: 4.1
---

# 单点登录（OIDC / Keycloak）与登录审计

## 目标

REQ-TEN-003 验收标准 2：租户可通过 OIDC 对接 Keycloak（Keycloak 再对接 LDAP / AD / SAML 或客户 SSO）。

- 本地口令登录保留（验收标准 1）。
- 登录、登出与 IdP 绑定写入审计。
- 认证改在请求体解析之前执行（3.6 安全审查 L4）。
- 决策见 ADR-0021。

## 用户故事

- 作为医院员工，我用医院统一账号登录古灵。
- 作为租户管理员，我开通成员并逐个开启 SSO；IdP 里的改名、复用、目录映射都不能冒用他人的成员身份，管理员账号不经 SSO。
- 作为审计员，我能看到每次登录（方式、结果）、登出与 IdP 绑定。

## 验收标准

- AC1 发起登录：`GET /api/auth/oidc/{tenantCode}/start`（租户代码受格式约束）对已配置 IdP 的租户重定向（302）到 IdP 授权端点。
  - 参数：`response_type=code`、`response_mode=query`、`scope=openid`、`state`、`nonce`、`code_challenge`（S256）。
  - `state`、`nonce`、PKCE 校验码、租户代码与配置的发行者保存在加密 Cookie（AES-256-GCM）中：10 分钟，`HttpOnly`、`SameSite=Lax`，路径为该租户的回调，启用安全 Cookie 时加 `Secure` 与 `__Secure-` 前缀。
  - 未配置 IdP 或租户不存在时，重定向回登录页并带固定错误码。
  - 按来源地址限流（SSO 独立的限流桶，容量大于口令登录：同一院区出口地址后有大量员工）。
- AC2 回调：`GET /api/auth/oidc/{tenantCode}/callback`。以下任一情况都拒绝：
  - 路径中的租户与 Cookie 中的不一致；
  - Cookie 缺失、过期、篡改或用其他密钥加密；
  - 查询参数重复，或 IdP 返回 `error`；
  - `state` 不一致；
  - 授权响应缺少 `iss` 或与配置不一致（RFC 9207；不声明支持 `authorization_response_iss_parameter_supported` 的 IdP 在首次发现时即被拒）；
  - 令牌交换失败；
  - ID 令牌签名算法不是 RS256（拒绝 `none`、对称算法、未知 `kid`），或 `iss`、`aud`、`nonce` 校验不通过，或已过期（超出 30 秒时钟容差）。

  拒绝时重定向回登录页并带固定错误码，不回显任何 IdP 返回的内容，不签发会话。两个 SSO 接口的一切失败（含参数格式不合法、租户停用、IdP 返回 `error`）都走重定向，不返回 JSON 错误；回调接受 IdP 附带的其他查询参数（`iss`、`session_state` 等）。Cookie 用后即清除（同一路径）。重放保护来自 IdP 授权码的一次性与 PKCE：测试中假 IdP 拒绝重复使用的授权码，重放的回调因此失败。
- AC3 成员映射：
  - 登录名取自配置的声明：只允许 `preferred_username`，或 `email`（要求 `email_verified=true`）。
  - 规范化：NFC，只对 ASCII 做大小写折叠（成员登录名本就限 ASCII），不区分大小写；声明值不符合成员登录名格式即拒绝（`claim`）；不区分大小写时匹配到多个成员即拒绝。
  - 匹配本租户中状态正常、已开启 SSO 的成员。平台管理员与租户管理员不能经 SSO 登录。
  - 成员未绑定时，首次登录绑定 `(issuer, sub)` 的 HMAC。已绑定时只认同一绑定：同名另一主体被拒，主体已绑定他人也被拒。
  - 并发的两次首次登录只有一次绑定成功。
  - 不存在、未开启 SSO、已停用、特权或租户停用的成员一律被拒，不自动创建成员。
- AC4 会话：成功后签发与口令登录相同的古灵会话 Cookie，重定向到固定的工作台地址（不接受 `returnTo`）。IdP 的访问令牌、刷新令牌与 ID 令牌都不保存。ID / 访问 / 刷新令牌、授权码、`state`、PKCE 校验码、客户端密钥、ID 令牌声明与 IdP 错误描述在日志、响应与审计中出现 0 次（审计只记方式、原因码与成员 id）；回调路径的请求日志不记查询串。SSO 登录不检查也不重置口令锁定计数（锁定只针对口令），但检查成员与租户状态。
- AC5 审计：
  - 事件：`auth.login`（`method`: `password` / `oidc`）、`auth.login-failed`（租户由租户代码确定；`actor` 为 `system`，`target` 为租户；载荷含方式、原因码，成员存在时含成员 id；不含尝试的登录名、口令与令牌）、`member.idp-bound`、`member.sso-changed`（含解除绑定）、`auth.logout`。只在通过限流后写入。
  - SSO 的 `state` 类失败只记日志（Cookie 未通过校验时租户不可信）。
  - 绑定、会话签发与 `auth.login` 同一事务：审计写入失败则全部回滚并拒绝（口令登录 503，SSO 重定向带错误码）。
  - 口令登录对存在与不存在的账号写入相同数量的审计、返回相同的状态（含审计失败时）。口令失败计数与锁定不随审计失败回滚。
  - 登出总是生效（204）；审计失败只告警（`audit.write-failed`）。
- AC6 成员 SSO 开关：`PUT /api/admin/members/{memberId}/sso`（`{ enabled }`，租户管理员）。
  - 开启只对非特权成员有效（特权成员 409）。
  - 关闭时同时清除绑定，并在同一事务中吊销该成员全部 Web 会话与内核会话凭据（与停用成员一致，规格 002 AC4c）。
  - 授予特权角色（平台或租户管理员）时，若该成员已开启 SSO，同一事务中关闭 SSO、清除绑定、吊销会话——SSO 会话不会因提权而获得管理员权限。
  - 以上均写审计 `member.sso-changed`。
- AC7 认证顺序：需要认证的接口在请求体解析与 schema 校验之前认证。同源的未认证请求（含畸形请求体）一律 401；跨源请求仍由现有同源防护先返回 403。内部监听器的接口（数据平面调用）同样先认证服务令牌，未认证一律 401。不需要认证的接口恰为登录、SSO 发起与回调、健康检查（测试枚举全部路由，含内部监听器）。
- AC8 配置：
  - `OIDC_PROVIDERS`（JSON 数组）每项：租户代码、`issuer`、可选的发现地址、`clientId`、`clientSecretFile`、登录名声明（白名单）、`redirectUri`（必须为 `<对外源>/api/auth/oidc/<租户代码>/callback`）、可选的 `passwordLogin: false`（关闭该租户非特权成员的口令登录）。
  - 以下情况拒绝启动：
    - 格式不合法；
    - 密钥文件不可读或为空；
    - 同一租户重复，或发行者在租户间重复，或 `(issuer, clientId)` 重复、客户端密钥内容重复；
    - `http://` 发行者、发现地址或回调地址未经 `GULING_ALLOW_INSECURE_OIDC=1` 允许（含生产环境：与 `GULING_ALLOW_INSECURE_COOKIE` 相同，该开关是显式确认；值不为 1 即拒绝启动）。
  - `OIDC_STATE_KEY_FILE`（状态 Cookie 加密，可随时轮换）与 `OIDC_SUBJECT_KEY_FILE`（主体 HMAC，轮换即须全部重新绑定）：各为 64 个小写十六进制字符（32 字节），只接受文件形式，只在 `OIDC_PROVIDERS` 非空时必填，两者不得相同。
  - 发现地址为完整的 `…/.well-known/openid-configuration`；发现延迟到首次使用（5 秒超时，失败缓存 30 秒，不阻塞启动）。首次发现时校验：`issuer` 等于配置、令牌与密钥端点与发现地址同源、声明支持 RFC 9207；任一不满足即视为发现失败（该租户 SSO 一律失败，记告警）。
  - ID 令牌签名算法固定为 RS256。
- AC9 本地部署（profile `sso`）：
  - Keycloak 只接 internal 网络 `sso`。
  - edge 在独立端口（`127.0.0.1:${SSO_PORT}`）上只放行租户 realm 的授权、登录交互与静态资源路径；其余路径（`master`、`/admin`、账户控制台、客户端注册、令牌端点）一律 404。转发前去掉古灵会话 Cookie。
  - 演示 realm 关闭注册、改用户名与重复邮箱，开启暴力破解防护；客户端只允许精确回调、无直接授权与隐式授权、要求 PKCE S256。
  - 只含合成用户，不创建 `master` 管理员。
  - 冒烟检查：
    - 经 Keycloak 登录已开通的合成用户，取得 `/api/me`；
    - 未开通、未开启 SSO 的用户被拒；
    - edge 白名单与 Cookie 剥离生效；
    - `auth.login` 有记录。
  - 工作台登录页有"单位账号登录"入口（以 `location.assign` 跳转、租户代码 URL 编码，不用表单提交——edge CSP 的 `form-action 'self'` 会拦截跳到 IdP 的表单重定向）。
  - 本地以不同站点运行 IdP：Keycloak 对外地址为 `http://localhost:${SSO_PORT}`，工作台为 `http://127.0.0.1:${EDGE_PORT}`，跨站的 Cookie 行为（`Lax` 状态 Cookie、`Strict` 会话 Cookie）在本地即被覆盖。
  - 启用方式：`COMPOSE_PROFILES=sso pnpm stack:up`；未启用时 SSO 冒烟与 e2e 报告为"跳过"。
- AC10 口令可停用（R10）：`OIDC_PROVIDERS` 某项 `passwordLogin: false` 时，该租户非特权成员的口令登录被拒（与账号不存在不可区分）；控制台新建成员时可选择"仅单位账号登录"（不设口令）。

## 边界情况

- 同一浏览器并发两次登录：后一次覆盖前一次的 Cookie，前一次回调被拒（可接受）。
- 成员被停用或关闭 SSO 后被拒；重新开启 SSO 后需重新绑定。
- IdP 中停用的人在古灵会话到期前仍可使用现有会话（剩余风险，见 ADR-0021 后续）。
- 非特权成员的首次绑定仍是"首次使用即信任"：管理员开启 SSO 前须确认古灵登录名与该员工在 IdP 中的用户名一致（运维文档写明）。
- 租户代码是否配置了 SSO 可由 `start` 的跳转观察到（接受的风险：租户代码不保密，IdP 地址本就对员工公开）。
- 未认证请求可大量写入 `auth.login-failed`：每条审计取租户咨询锁并永久留在哈希链中——以限流约束，并在安全分析中记为成本。

## 不做

- RP 发起的 IdP 登出、后端通道登出。
- 控制台管理 IdP 配置；IdP 客户端密钥存入 OpenBao。
- 管理员经 SSO 登录（需要预先绑定的管理流程）。
- 生产 Keycloak 部署（TLS、持久数据库、高可用）：随 4.6 部署形态。
- SCIM / 自动开通成员。
