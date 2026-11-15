# public.tool_writes

## Description

## Columns

| Name        | Type                     | Default          | Nullable | Children | Parents                                 | Comment                                                                                                                                                     |
| ----------- | ------------------------ | ---------------- | -------- | -------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| tenant_id   | uuid                     |                  | false    |          | [public.approvals](public.approvals.md) | L1 加密:否 所属租户                                                                                                                                                |
| approval_id | uuid                     |                  | false    |          | [public.approvals](public.approvals.md) | L1 加密:否 对应的写操作待办（会话、成员、空间、处理人见 approvals）                                                                                                                   |
| connector   | text                     |                  | false    |          |                                         | L1 加密:否 连接器名                                                                                                                                                |
| tool        | text                     |                  | false    |          |                                         | L1 加密:否 连接器内工具名                                                                                                                                             |
| status      | text                     | 'awaiting'::text | false    |          |                                         | L1 加密:否 awaiting / approved / executing / executed / failed / unknown / void                                                                                |
| created_at  | timestamp with time zone | now()            | false    |          |                                         | L1 加密:否 创建时间                                                                                                                                                |
| updated_at  | timestamp with time zone | now()            | false    |          |                                         | L1 加密:否 最后状态变更时间                                                                                                                                            |
| args_enc    | bytea                    |                  | false    |          |                                         | L3 加密:是 写操作参数 JSON（AES-256-GCM 信封加密，HKDF 派生的会话密钥，会话取自已存储的 approvals.session_id，附加数据绑定租户 / 表 / 列 / 行键，规格 020）                                                |
| result_enc  | bytea                    |                  | true     |          |                                         | L3 加密:是 执行结果文本，只写一次（AES-256-GCM 信封加密，HKDF 派生的会话密钥，附加数据绑定租户 / 表 / 列 / 行键，规格 020）                                                                             |

## Constraints

| Name                                   | Type        | Definition                                                                                                                                             |
| -------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| tool_writes_args_enc_length            | CHECK       | CHECK (((octet_length(args_enc) >= 34) AND (octet_length(args_enc) <= 65586)))                                                                         |
| tool_writes_connector_check            | CHECK       | CHECK ((connector ~ '^[a-z][a-z0-9-]{1,30}$'::text))                                                                                                   |
| tool_writes_result_enc_length          | CHECK       | CHECK (((octet_length(result_enc) >= 34) AND (octet_length(result_enc) <= 8050)))                                                                      |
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
