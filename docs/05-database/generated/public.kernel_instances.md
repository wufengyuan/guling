# public.kernel_instances

## Description

## Columns

| Name              | Type                     | Default          | Nullable | Children                              | Parents                             | Comment                                                                                        |
| ----------------- | ------------------------ | ---------------- | -------- | ------------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------- |
| id                | text                     |                  | false    | [public.sessions](public.sessions.md) |                                     | L1 加密:否 实例标识（同时是 runtime-host 实例目录名，含随机后缀保证全局唯一）                                               |
| tenant_id         | uuid                     |                  | false    | [public.sessions](public.sessions.md) | [public.tenants](public.tenants.md) | L1 加密:否 所属租户（实例从不跨租户）                                                                          |
| route_key         | text                     |                  | false    |                                       |                                     | L1 加密:否 路由键：租户、内核版本、编译后 profile 的哈希                                                            |
| kernel_version    | text                     |                  | false    |                                       |                                     | L1 加密:否 内核版本                                                                                   |
| dialect           | text                     |                  | false    |                                       |                                     | L1 加密:否 适配器方言                                                                                  |
| host              | text                     |                  | false    |                                       |                                     | L1 加密:否 运行该实例的 runtime-host 地址                                                                 |
| status            | text                     | 'starting'::text | false    |                                       |                                     | L1 加密:否 starting / ready / draining / failed / stopped                                         |
| active_sessions   | integer                  | 0                | false    |                                       |                                     | L1 加密:否 活动会话数                                                                                  |
| restarts          | integer                  | 0                | false    |                                       |                                     | L1 加密:否 同路由键连续重启次数                                                                             |
| started_at        | timestamp with time zone | now()            | false    |                                       |                                     | L1 加密:否 启动时间                                                                                   |
| updated_at        | timestamp with time zone | now()            | false    |                                       |                                     | L1 加密:否 最近更新时间                                                                                 |
| model_key_version | integer                  |                  | true     |                                       |                                     | L1 加密:否 实例模型凭据所用的 Transit 签名密钥版本（规格 019；为空表示 4.3a 之前启动、须重启）                                    |
| trial             | boolean                  | false            | false    |                                       |                                     | L0 加密:否 试跑池实例（pool = trial，只承载试跑会话；ADR-0043）                                                   |

## Constraints

| Name                                     | Type        | Definition                                                                                                         |
| ---------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------ |
| kernel_instances_active_sessions_check   | CHECK       | CHECK ((active_sessions >= 0))                                                                                     |
| kernel_instances_id_check                | CHECK       | CHECK ((id ~ '^[a-z0-9][a-z0-9-]{2,62}$'::text))                                                                   |
| kernel_instances_model_key_version_check | CHECK       | CHECK (((model_key_version IS NULL) OR (model_key_version > 0)))                                                   |
| kernel_instances_status_check            | CHECK       | CHECK ((status = ANY (ARRAY['starting'::text, 'ready'::text, 'draining'::text, 'failed'::text, 'stopped'::text]))) |
| kernel_instances_tenant_id_fkey          | FOREIGN KEY | FOREIGN KEY (tenant_id) REFERENCES tenants(id)                                                                     |
| kernel_instances_pkey                    | PRIMARY KEY | PRIMARY KEY (id)                                                                                                   |
| kernel_instances_tenant_id_id_key        | UNIQUE      | UNIQUE (tenant_id, id)                                                                                             |

## Indexes

| Name                              | Definition                                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| kernel_instances_pkey             | CREATE UNIQUE INDEX kernel_instances_pkey ON public.kernel_instances USING btree (id)                        |
| kernel_instances_tenant_id_id_key | CREATE UNIQUE INDEX kernel_instances_tenant_id_id_key ON public.kernel_instances USING btree (tenant_id, id) |
| kernel_instances_route            | CREATE INDEX kernel_instances_route ON public.kernel_instances USING btree (tenant_id, route_key, status)    |

## Relations

![er](public.kernel_instances.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
