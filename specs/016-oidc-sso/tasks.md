---
spec: 016-oidc-sso
---

# 任务

- [x] T001 迁移 `0014_member_sso.sql`（三列、约束、权限、`bind_member_idp`、`set_member_sso`）与 `pnpm db:docs`；隔离测试：他租户成员影响 0 行、新列的 insert 与 update 被拒、并发绑定只成功一次
- [x] T002 OpenAPI：`getOidcStart`、`oidcCallback`、`setMemberSso`，`login` 补 503，`createMember` 的口令可选；`pnpm gen:contracts`
- [x] T003 认证顺序：路由级 `onRequest`（含内部监听器）；`auth-order.test.ts`（路由枚举、未认证集合、畸形请求体 401、跨源 403）——测试先行
- [x] T004 core：`AuthService`（口令登录审计等量、锁定不回滚、`passwordLogin: false`、登出总是生效）、`OidcLoginService`（状态 Cookie 加密、HKDF 子密钥、主体 HMAC、成员映射与绑定、同一事务）、`OidcClient` 端口；测试先行（假 `OidcClient`）
- [x] T005 server：`openid-client` 适配器（锁定版本、完整发现地址、`issuer` 与同源校验、RFC 9207、算法白名单、时钟容差、失败缓存）、路由与重定向错误处理、限流、日志去查询串、配置校验、成员 SSO 开关；`oidc.test.ts`（进程内假 IdP）、`config.test.ts`
- [x] T006 工作台：登录页"单位账号登录"（`location.assign`）、错误提示；控制台：新建成员"仅单位账号登录"、成员 SSO 开关；组件测试
- [x] T007 部署：`sso` 网络、keycloak 服务（26.4.7、加固、健康检查）、realm 与密钥生成（不覆盖）、edge 第二个监听（路径白名单、去 Cookie、头）、server 环境、bootstrap 演示成员；冒烟 `ssoLoginCheck`、`ssoEdgeCheck`、日志扫描密钥集合、服务网络清单；`e2e/browser/sso.spec.ts`
- [x] T008 文档同步；`pnpm check`、`pnpm test:isolation`、两种 profile 下的冒烟、`pnpm e2e`；安全审查；路线图与进展日志；提交
