# public.tool_writes

## Description

## Columns

| Name        | Type                     | Default          | Nullable | Children | Parents                                 | Comment                                                                         |
| ----------- | ------------------------ | ---------------- | -------- | -------- | --------------------------------------- | ------------------------------------------------------------------------------- |
| tenant_id   | uuid                     |                  | false    |          | [public.approvals](public.approvals.md) | L1 加密:否 所属租户                                                                    |
| approval_id | uuid                     |                  | false    |          | [public.approvals](public.approvals.md) | L1 加密:否 对应的写操作待办（会话、成员、空间、处理人见 approvals）                                       |
| connector   | text                     |                  | false    |          |                                         | L1 加密:否 连接器名                                                                    |
| tool        | text                     |                  | false    |          |                                         | L1 加密:否 连接器内工具名                                                                 |
| args        | jsonb                    |                  | false    |          |                                         | L3 加密:否 写操作参数（可能含业务与个人信息；列级加密见步骤 4.3，R12）                                       |
| status      | text                     | 'awaiting'::text | false    |          |                                         | L1 加密:否 awaiting / approved / executing / executed / failed / unknown / void    |
| result      | text                     |                  | true     |          |                                         | L3 加密:否 执行结果文本（已按会话用途裁剪；列级加密见步骤 4.3，R12）                                        |
| created_at  | timestamp with time zone | now()            | false    |          |                                         | L1 加密:否 创建时间                                                                    |
| updated_at  | timestamp with time zone | now()            | false    |          |                                         | L1 加密:否 最后状态变更时间                                                                |

## Constraints

| Name                                   | Type        | Definition                                                                                                                                             |
| -------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| tool_writes_args_check                 | CHECK       | CHECK (((jsonb_typeof(args) = 'object'::text) AND (length((args)::text) <= 16384)))                                                                    |
| tool_writes_connector_check            | CHECK       | CHECK ((connector ~ '^[a-z][a-z0-9-]{1,30}$'::text))                                                                                                   |
| tool_writes_result_check               | CHECK       | CHECK ((length(result) <= 2000))                                                                                                                       |
| tool_writes_status_check               | CHECK       | CHECK ((status = ANY (ARRAY['awaiting'::text, 'approved'::text, 'executing'::text, 'executed'::text, 'failed'::text, 'unknown'::text, 'void'::text]))) |
| tool_writes_tool_check                 | CHECK       | CHECK ((tool ~ '^[a-z][a-z0-9_]{0,47}$'::text))                                                                                                        |
| tool_writes_tenant_id_approval_id_fkey | FOREIGN KEY | FOREIGN KEY (tenant_id, approval_id) REFERENCES approvals(tenant_id, id)                                                                               |
| tool_writes_pkey                       | PRIMARY KEY | PRIMARY KEY (tenant_id, approval_id)                                                                                                                   |

## Indexes

| Name              | Definition                                                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| tool_writes_pkey  | CREATE UNIQUE INDEX tool_writes_pkey ON public.tool_writes USING btree (tenant_id, approval_id)                                                         |
| tool_writes_stale | CREATE INDEX tool_writes_stale ON public.tool_writes USING btree (status, updated_at) WHERE (status = ANY (ARRAY['approved'::text, 'executing'::text])) |

## Relations

![er](public.tool_writes.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
