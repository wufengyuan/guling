# public.audit_events

## Description

## Columns

| Name       | Type                     | Default | Nullable | Children | Parents                             | Comment                                                                                                     |
| ---------- | ------------------------ | ------- | -------- | -------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| tenant_id  | uuid                     |         | false    |          | [public.tenants](public.tenants.md) | L1 加密:否 所属租户（链按租户独立）                                                                                        |
| seq        | bigint                   |         | false    |          |                                     | L1 加密:否 租户内序号，由触发器分配（从 1 连续递增）                                                                              |
| created_at | timestamp with time zone |         | false    |          |                                     | L1 加密:否 记录时间，由触发器写入 clock_timestamp()（参与哈希，按微秒）                                                             |
| type       | text                     |         | false    |          |                                     | L1 加密:否 事件类型，如 member.disabled                                                                              |
| actor      | text                     |         | false    |          |                                     | L1 加密:否 操作者：成员标识或 system                                                                                    |
| target     | text                     |         | false    |          |                                     | L1 加密:否 对象标识                                                                                                |
| payload    | text                     |         | false    |          |                                     | L2 加密:否 变更前后摘要（键排序的 JSON 文本，无换行；不含消息正文、问题与答复、指令原文、密码、令牌、凭据）                                                 |
| alg        | text                     |         | false    |          |                                     | L1 加密:否 哈希算法（sha256；国密 SM3 见步骤 4.3）                                                                         |
| prev_hash  | text                     |         | false    |          |                                     | L1 加密:否 前一条的哈希（首条为 64 个 0）                                                                                  |
| hash       | text                     |         | false    |          |                                     | L1 加密:否 本条哈希（规格 005 设计中的 v1 输入格式）                                                                           |

## Constraints

| Name                         | Type        | Definition                                                                                                                                                                   |
| ---------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| audit_events_actor_check     | CHECK       | CHECK (((actor = 'system'::text) OR (actor ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text)))                                                       |
| audit_events_alg_check       | CHECK       | CHECK ((alg = 'sha256'::text))                                                                                                                                               |
| audit_events_hash_check      | CHECK       | CHECK ((hash ~ '^[0-9a-f]{64}$'::text))                                                                                                                                      |
| audit_events_payload_check   | CHECK       | CHECK (((octet_length(payload) <= 8192) AND (POSITION(('<br>'::text) IN (payload)) = 0) AND (POSITION(('<br>'::text) IN (payload)) = 0) AND ((payload)::jsonb IS NOT NULL))) |
| audit_events_prev_hash_check | CHECK       | CHECK ((prev_hash ~ '^[0-9a-f]{64}$'::text))                                                                                                                                 |
| audit_events_target_check    | CHECK       | CHECK ((((length(target) >= 1) AND (length(target) <= 200)) AND (POSITION(('<br>'::text) IN (target)) = 0) AND (POSITION(('<br>'::text) IN (target)) = 0)))                  |
| audit_events_type_check      | CHECK       | CHECK ((type ~ '^[a-z][a-z0-9._-]{1,63}$'::text))                                                                                                                            |
| audit_events_tenant_id_fkey  | FOREIGN KEY | FOREIGN KEY (tenant_id) REFERENCES tenants(id)                                                                                                                               |
| audit_events_pkey            | PRIMARY KEY | PRIMARY KEY (tenant_id, seq)                                                                                                                                                 |

## Indexes

| Name                 | Definition                                                                                                       |
| -------------------- | ---------------------------------------------------------------------------------------------------------------- |
| audit_events_pkey    | CREATE UNIQUE INDEX audit_events_pkey ON public.audit_events USING btree (tenant_id, seq)                        |
| audit_events_target  | CREATE INDEX audit_events_target ON public.audit_events USING btree (tenant_id, target)                          |
| audit_events_session | CREATE INDEX audit_events_session ON public.audit_events USING btree (tenant_id, audit_payload_session(payload)) |

## Triggers

| Name                        | Definition                                                                                                                                    |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| audit_events_no_truncate    | CREATE TRIGGER audit_events_no_truncate BEFORE TRUNCATE ON public.audit_events FOR EACH STATEMENT EXECUTE FUNCTION audit_events_append_only() |
| audit_events_reserved_types | CREATE TRIGGER audit_events_reserved_types BEFORE INSERT ON public.audit_events FOR EACH ROW EXECUTE FUNCTION audit_events_reserved_types()   |
| audit_events_no_update      | CREATE TRIGGER audit_events_no_update BEFORE DELETE OR UPDATE ON public.audit_events FOR EACH ROW EXECUTE FUNCTION audit_events_append_only() |
| audit_events_chain          | CREATE TRIGGER audit_events_chain BEFORE INSERT ON public.audit_events FOR EACH ROW EXECUTE FUNCTION audit_events_chain()                     |

## Relations

![er](public.audit_events.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
