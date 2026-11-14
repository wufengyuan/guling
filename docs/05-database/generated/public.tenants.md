# public.tenants

## Description

## Columns

| Name           | Type                     | Default           | Nullable | Children                                                                                                                                                                                                                                                                                                                      | Parents | Comment                                                                          |
| -------------- | ------------------------ | ----------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------- |
| id             | uuid                     | gen_random_uuid() | false    | [public.members](public.members.md) [public.spaces](public.spaces.md) [public.kernel_instances](public.kernel_instances.md) [public.instruction_texts](public.instruction_texts.md) [public.audit_events](public.audit_events.md) [public.model_catalog](public.model_catalog.md) [public.model_usage](public.model_usage.md) |         | L1 加密:否 租户标识                                                                     |
| code           | text                     |                   | false    |                                                                                                                                                                                                                                                                                                                               |         | L1 加密:否 租户代码，登录时使用，创建后不可修改                                                       |
| name           | text                     |                   | false    |                                                                                                                                                                                                                                                                                                                               |         | L1 加密:否 租户名称                                                                     |
| status         | text                     | 'active'::text    | false    |                                                                                                                                                                                                                                                                                                                               |         | L1 加密:否 active / disabled                                                        |
| created_at     | timestamp with time zone | now()             | false    |                                                                                                                                                                                                                                                                                                                               |         | L1 加密:否 创建时间                                                                     |
| egress_allowed | boolean                  | false             | false    |                                                                                                                                                                                                                                                                                                                               |         | L1 加密:否 是否允许出域（默认否：全域内模式，出域模型改用本地模型，REQ-EGR-004）                                 |

## Constraints

| Name                 | Type        | Definition                                                       |
| -------------------- | ----------- | ---------------------------------------------------------------- |
| tenants_code_check   | CHECK       | CHECK ((code ~ '^[a-z0-9][a-z0-9-]{1,62}$'::text))               |
| tenants_name_check   | CHECK       | CHECK (((length(name) >= 1) AND (length(name) <= 200)))          |
| tenants_status_check | CHECK       | CHECK ((status = ANY (ARRAY['active'::text, 'disabled'::text]))) |
| tenants_pkey         | PRIMARY KEY | PRIMARY KEY (id)                                                 |
| tenants_code_key     | UNIQUE      | UNIQUE (code)                                                    |

## Indexes

| Name             | Definition                                                                |
| ---------------- | ------------------------------------------------------------------------- |
| tenants_pkey     | CREATE UNIQUE INDEX tenants_pkey ON public.tenants USING btree (id)       |
| tenants_code_key | CREATE UNIQUE INDEX tenants_code_key ON public.tenants USING btree (code) |

## Relations

![er](public.tenants.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
