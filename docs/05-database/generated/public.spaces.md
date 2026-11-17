# public.spaces

## Description

## Columns

| Name            | Type                     | Default           | Nullable | Children                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Parents                             | Comment                                                             |
| --------------- | ------------------------ | ----------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------- |
| id              | uuid                     | gen_random_uuid() | false    | [public.space_members](public.space_members.md) [public.web_sessions](public.web_sessions.md) [public.kernel_credentials](public.kernel_credentials.md) [public.kernel_instances](public.kernel_instances.md) [public.sessions](public.sessions.md) [public.approvals](public.approvals.md) [public.space_grants](public.space_grants.md) [public.break_glass](public.break_glass.md) [public.presets](public.presets.md) [public.preset_revisions](public.preset_revisions.md) [public.preset_drafts](public.preset_drafts.md) [public.plugins](public.plugins.md) |                                     | L1 加密:否 空间标识                                                        |
| tenant_id       | uuid                     |                   | false    | [public.space_members](public.space_members.md) [public.web_sessions](public.web_sessions.md) [public.kernel_credentials](public.kernel_credentials.md) [public.kernel_instances](public.kernel_instances.md) [public.sessions](public.sessions.md) [public.approvals](public.approvals.md) [public.space_grants](public.space_grants.md) [public.break_glass](public.break_glass.md) [public.presets](public.presets.md) [public.preset_revisions](public.preset_revisions.md) [public.preset_drafts](public.preset_drafts.md) [public.plugins](public.plugins.md) | [public.tenants](public.tenants.md) | L1 加密:否 所属租户                                                        |
| name            | text                     |                   | false    |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |                                     | L1 加密:否 空间名称                                                        |
| status          | text                     | 'active'::text    | false    |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |                                     | L1 加密:否 active / disabled                                           |
| config          | jsonb                    | '{}'::jsonb       | false    |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |                                     | L1 加密:否 空间配置（preset、模型路由、工具白名单、默认范围与用途）                             |
| config_revision | integer                  | 1                 | false    |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |                                     | L1 加密:否 配置版本号，每次修改加一                                                |
| created_at      | timestamp with time zone | now()             | false    |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |                                     | L1 加密:否 创建时间                                                        |

## Constraints

| Name                      | Type        | Definition                                                       |
| ------------------------- | ----------- | ---------------------------------------------------------------- |
| spaces_name_check         | CHECK       | CHECK (((length(name) >= 1) AND (length(name) <= 100)))          |
| spaces_status_check       | CHECK       | CHECK ((status = ANY (ARRAY['active'::text, 'disabled'::text]))) |
| spaces_tenant_id_fkey     | FOREIGN KEY | FOREIGN KEY (tenant_id) REFERENCES tenants(id)                   |
| spaces_pkey               | PRIMARY KEY | PRIMARY KEY (id)                                                 |
| spaces_tenant_id_id_key   | UNIQUE      | UNIQUE (tenant_id, id)                                           |
| spaces_tenant_id_name_key | UNIQUE      | UNIQUE (tenant_id, name)                                         |

## Indexes

| Name                      | Definition                                                                                   |
| ------------------------- | -------------------------------------------------------------------------------------------- |
| spaces_pkey               | CREATE UNIQUE INDEX spaces_pkey ON public.spaces USING btree (id)                            |
| spaces_tenant_id_id_key   | CREATE UNIQUE INDEX spaces_tenant_id_id_key ON public.spaces USING btree (tenant_id, id)     |
| spaces_tenant_id_name_key | CREATE UNIQUE INDEX spaces_tenant_id_name_key ON public.spaces USING btree (tenant_id, name) |

## Relations

![er](public.spaces.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
