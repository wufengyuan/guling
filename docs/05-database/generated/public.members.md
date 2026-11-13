# public.members

## Description

## Columns

| Name           | Type                     | Default           | Nullable | Children                                                                                                                                                                                                                                                                                                                                      | Parents                             | Comment                                                             |
| -------------- | ------------------------ | ----------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------- |
| id             | uuid                     | gen_random_uuid() | false    | [public.space_members](public.space_members.md) [public.web_sessions](public.web_sessions.md) [public.kernel_credentials](public.kernel_credentials.md) [public.sessions](public.sessions.md) [public.instruction_texts](public.instruction_texts.md) [public.approvals](public.approvals.md) [public.model_catalog](public.model_catalog.md) |                                     | L1 加密:否 成员标识                                                        |
| tenant_id      | uuid                     |                   | false    | [public.space_members](public.space_members.md) [public.web_sessions](public.web_sessions.md) [public.kernel_credentials](public.kernel_credentials.md) [public.sessions](public.sessions.md) [public.instruction_texts](public.instruction_texts.md) [public.approvals](public.approvals.md) [public.model_catalog](public.model_catalog.md) | [public.tenants](public.tenants.md) | L1 加密:否 所属租户                                                        |
| login          | text                     |                   | false    |                                                                                                                                                                                                                                                                                                                                               |                                     | L2 加密:否 登录名                                                         |
| display_name   | text                     |                   | false    |                                                                                                                                                                                                                                                                                                                                               |                                     | L2 加密:否 显示名                                                         |
| password_hash  | text                     |                   | true     |                                                                                                                                                                                                                                                                                                                                               |                                     | L3 加密:否 scrypt 哈希（不可逆）；SSO 用户为空                                     |
| tenant_roles   | text[]                   | '{}'::text[]      | false    |                                                                                                                                                                                                                                                                                                                                               |                                     | L1 加密:否 租户级角色：tenant_admin、auditor                                  |
| platform_admin | boolean                  | false             | false    |                                                                                                                                                                                                                                                                                                                                               |                                     | L1 加密:否 平台管理员标记，只能由初始化命令设置（应用角色无写权限）                                |
| status         | text                     | 'active'::text    | false    |                                                                                                                                                                                                                                                                                                                                               |                                     | L1 加密:否 active / disabled                                           |
| failed_logins  | integer                  | 0                 | false    |                                                                                                                                                                                                                                                                                                                                               |                                     | L1 加密:否 连续登录失败次数                                                    |
| locked_until   | timestamp with time zone |                   | true     |                                                                                                                                                                                                                                                                                                                                               |                                     | L1 加密:否 锁定截止时间                                                      |
| created_at     | timestamp with time zone | now()             | false    |                                                                                                                                                                                                                                                                                                                                               |                                     | L1 加密:否 创建时间                                                        |

## Constraints

| Name                        | Type        | Definition                                                              |
| --------------------------- | ----------- | ----------------------------------------------------------------------- |
| members_display_name_check  | CHECK       | CHECK (((length(display_name) >= 1) AND (length(display_name) <= 100))) |
| members_login_check         | CHECK       | CHECK ((login ~ '^[A-Za-z0-9._@-]{2,64}$'::text))                       |
| members_status_check        | CHECK       | CHECK ((status = ANY (ARRAY['active'::text, 'disabled'::text])))        |
| members_tenant_roles_check  | CHECK       | CHECK ((tenant_roles <@ ARRAY['tenant_admin'::text, 'auditor'::text]))  |
| members_tenant_id_fkey      | FOREIGN KEY | FOREIGN KEY (tenant_id) REFERENCES tenants(id)                          |
| members_pkey                | PRIMARY KEY | PRIMARY KEY (id)                                                        |
| members_tenant_id_login_key | UNIQUE      | UNIQUE (tenant_id, login)                                               |
| members_tenant_id_id_key    | UNIQUE      | UNIQUE (tenant_id, id)                                                  |

## Indexes

| Name                        | Definition                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------ |
| members_pkey                | CREATE UNIQUE INDEX members_pkey ON public.members USING btree (id)                              |
| members_tenant_id_login_key | CREATE UNIQUE INDEX members_tenant_id_login_key ON public.members USING btree (tenant_id, login) |
| members_tenant_id_id_key    | CREATE UNIQUE INDEX members_tenant_id_id_key ON public.members USING btree (tenant_id, id)       |

## Relations

![er](public.members.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
