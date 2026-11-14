# public.members

## Description

## Columns

| Name             | Type                     | Default           | Nullable | Children                                                                                                                                                                                                                                                                                                                                      | Parents                             | Comment                                                             |
| ---------------- | ------------------------ | ----------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------- |
| id               | uuid                     | gen_random_uuid() | false    | [public.space_members](public.space_members.md) [public.web_sessions](public.web_sessions.md) [public.kernel_credentials](public.kernel_credentials.md) [public.sessions](public.sessions.md) [public.instruction_texts](public.instruction_texts.md) [public.approvals](public.approvals.md) [public.model_catalog](public.model_catalog.md) |                                     | L1 加密:否 成员标识                                                        |
| tenant_id        | uuid                     |                   | false    | [public.space_members](public.space_members.md) [public.web_sessions](public.web_sessions.md) [public.kernel_credentials](public.kernel_credentials.md) [public.sessions](public.sessions.md) [public.instruction_texts](public.instruction_texts.md) [public.approvals](public.approvals.md) [public.model_catalog](public.model_catalog.md) | [public.tenants](public.tenants.md) | L1 加密:否 所属租户                                                        |
| login            | text                     |                   | false    |                                                                                                                                                                                                                                                                                                                                               |                                     | L2 加密:否 登录名                                                         |
| display_name     | text                     |                   | false    |                                                                                                                                                                                                                                                                                                                                               |                                     | L2 加密:否 显示名                                                         |
| password_hash    | text                     |                   | true     |                                                                                                                                                                                                                                                                                                                                               |                                     | L3 加密:否 scrypt 哈希（不可逆）；SSO 用户为空                                     |
| tenant_roles     | text[]                   | '{}'::text[]      | false    |                                                                                                                                                                                                                                                                                                                                               |                                     | L1 加密:否 租户级角色：tenant_admin、auditor                                  |
| platform_admin   | boolean                  | false             | false    |                                                                                                                                                                                                                                                                                                                                               |                                     | L1 加密:否 平台管理员标记，只能由初始化命令设置（应用角色无写权限）                                |
| status           | text                     | 'active'::text    | false    |                                                                                                                                                                                                                                                                                                                                               |                                     | L1 加密:否 active / disabled                                           |
| failed_logins    | integer                  | 0                 | false    |                                                                                                                                                                                                                                                                                                                                               |                                     | L1 加密:否 连续登录失败次数                                                    |
| locked_until     | timestamp with time zone |                   | true     |                                                                                                                                                                                                                                                                                                                                               |                                     | L1 加密:否 锁定截止时间                                                      |
| created_at       | timestamp with time zone | now()             | false    |                                                                                                                                                                                                                                                                                                                                               |                                     | L1 加密:否 创建时间                                                        |
| sso_enabled      | boolean                  | false             | false    |                                                                                                                                                                                                                                                                                                                                               |                                     | L1 加密:否 是否允许单点登录（租户管理员逐个开启；特权成员恒为否）                                 |
| idp_issuer       | text                     |                   | true     |                                                                                                                                                                                                                                                                                                                                               |                                     | L1 加密:否 已绑定的 IdP 发行者                                                |
| idp_subject_hmac | text                     |                   | true     |                                                                                                                                                                                                                                                                                                                                               |                                     | L2 加密:否 已绑定的 IdP 主体的 HMAC-SHA256（主体原值不落库）                           |

## Constraints

| Name                           | Type        | Definition                                                                                    |
| ------------------------------ | ----------- | --------------------------------------------------------------------------------------------- |
| members_display_name_check     | CHECK       | CHECK (((length(display_name) >= 1) AND (length(display_name) <= 100)))                       |
| members_idp_issuer_check       | CHECK       | CHECK (((idp_issuer IS NULL) OR ((length(idp_issuer) >= 1) AND (length(idp_issuer) <= 255)))) |
| members_idp_pair               | CHECK       | CHECK (((idp_issuer IS NULL) = (idp_subject_hmac IS NULL)))                                   |
| members_idp_subject_hmac_check | CHECK       | CHECK (((idp_subject_hmac IS NULL) OR (idp_subject_hmac ~ '^[0-9a-f]{64}$'::text)))           |
| members_login_check            | CHECK       | CHECK ((login ~ '^[A-Za-z0-9._@-]{2,64}$'::text))                                             |
| members_status_check           | CHECK       | CHECK ((status = ANY (ARRAY['active'::text, 'disabled'::text])))                              |
| members_tenant_roles_check     | CHECK       | CHECK ((tenant_roles <@ ARRAY['tenant_admin'::text, 'auditor'::text]))                        |
| members_tenant_id_fkey         | FOREIGN KEY | FOREIGN KEY (tenant_id) REFERENCES tenants(id)                                                |
| members_pkey                   | PRIMARY KEY | PRIMARY KEY (id)                                                                              |
| members_tenant_id_login_key    | UNIQUE      | UNIQUE (tenant_id, login)                                                                     |
| members_tenant_id_id_key       | UNIQUE      | UNIQUE (tenant_id, id)                                                                        |
| members_idp_unique             | UNIQUE      | UNIQUE (tenant_id, idp_issuer, idp_subject_hmac)                                              |

## Indexes

| Name                        | Definition                                                                                                     |
| --------------------------- | -------------------------------------------------------------------------------------------------------------- |
| members_pkey                | CREATE UNIQUE INDEX members_pkey ON public.members USING btree (id)                                            |
| members_tenant_id_login_key | CREATE UNIQUE INDEX members_tenant_id_login_key ON public.members USING btree (tenant_id, login)               |
| members_tenant_id_id_key    | CREATE UNIQUE INDEX members_tenant_id_id_key ON public.members USING btree (tenant_id, id)                     |
| members_idp_unique          | CREATE UNIQUE INDEX members_idp_unique ON public.members USING btree (tenant_id, idp_issuer, idp_subject_hmac) |

## Triggers

| Name                      | Definition                                                                                                                                                                                |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| members_privileged_no_sso | CREATE TRIGGER members_privileged_no_sso BEFORE INSERT OR UPDATE OF tenant_roles, platform_admin, sso_enabled ON public.members FOR EACH ROW EXECUTE FUNCTION members_privileged_no_sso() |

## Relations

![er](public.members.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
