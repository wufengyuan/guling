# public.approvals

## Description

## Columns

| Name                | Type                     | Default         | Nullable | Children                                    | Parents                                                                                                     | Comment                                                                                                                     |
| ------------------- | ------------------------ | --------------- | -------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| id                  | uuid                     |                 | false    | [public.tool_writes](public.tool_writes.md) |                                                                                                             | L1 加密:否 待办标识（前 8 位作为展示编号）                                                                                                   |
| tenant_id           | uuid                     |                 | false    | [public.tool_writes](public.tool_writes.md) | [public.members](public.members.md) [public.spaces](public.spaces.md) [public.sessions](public.sessions.md) | L1 加密:否 所属租户                                                                                                                |
| session_id          | uuid                     |                 | false    |                                             | [public.sessions](public.sessions.md)                                                                       | L1 加密:否 产生待办的会话                                                                                                             |
| space_id            | uuid                     |                 | false    |                                             | [public.spaces](public.spaces.md) [public.sessions](public.sessions.md)                                     | L1 加密:否 会话所在空间                                                                                                              |
| member_id           | uuid                     |                 | false    |                                             | [public.members](public.members.md) [public.sessions](public.sessions.md)                                   | L1 加密:否 待办所属成员（会话本人）                                                                                                        |
| kind                | text                     |                 | false    |                                             |                                                                                                             | L1 加密:否 question（向用户提问）/ write（写操作审批，步骤 3.1）/ kernel-permission（DSH 原生权限请求，规格 040）                                          |
| status              | text                     | 'pending'::text | false    |                                             |                                                                                                             | L1 加密:否 pending / answered / approved / rejected / expired / cancelled                                                      |
| decided_by          | uuid                     |                 | true     |                                             | [public.members](public.members.md)                                                                         | L1 加密:否 处理人（超时与取消为空）                                                                                                        |
| created_at          | timestamp with time zone | now()           | false    |                                             |                                                                                                             | L1 加密:否 创建时间                                                                                                                |
| expires_at          | timestamp with time zone |                 | false    |                                             |                                                                                                             | L1 加密:否 到期时间（按类型超时）                                                                                                         |
| decided_at          | timestamp with time zone |                 | true     |                                             |                                                                                                             | L1 加密:否 处理、超时或取消的时间                                                                                                         |
| title_enc           | bytea                    |                 | false    |                                             |                                                                                                             | L3 加密:是 待办标题（AES-256-GCM 信封加密，HKDF 派生的会话密钥，附加数据绑定租户 / 表 / 列 / 行键，规格 020）                                                    |
| question_enc        | bytea                    |                 | false    |                                             |                                                                                                             | L3 加密:是 问题原文（AES-256-GCM 信封加密，HKDF 派生的会话密钥，附加数据绑定租户 / 表 / 列 / 行键，规格 020）                                                    |
| options_enc         | bytea                    |                 | false    |                                             |                                                                                                             | L3 加密:是 候选答案 JSON 数组（AES-256-GCM 信封加密，HKDF 派生的会话密钥，附加数据绑定租户 / 表 / 列 / 行键，规格 020）                                            |
| answer_enc          | bytea                    |                 | true     |                                             |                                                                                                             | L3 加密:是 用户答复原文，只写一次（AES-256-GCM 信封加密，HKDF 派生的会话密钥，附加数据绑定租户 / 表 / 列 / 行键，规格 020）                                             |
| kernel_tool_call_id | text                     |                 | true     |                                             |                                                                                                             | L1 加密:否 内核权限请求的 toolCallId（可打印 ASCII，≤ 128；只有 kernel-permission）                                                            |
| kernel_input_sha256 | bytea                    |                 | true     |                                             |                                                                                                             | L1 加密:否 请求时冻结的工具参数（规范化 JSON）的 SHA-256；与 kernel_tool_call_id 同为空或同非空                                                         |

## Constraints

| Name                                                   | Type        | Definition                                                                                                                                             |
| ------------------------------------------------------ | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| approvals_answer_enc_length                            | CHECK       | CHECK (((octet_length(answer_enc) >= 34) AND (octet_length(answer_enc) <= 8050)))                                                                      |
| approvals_answered                                     | CHECK       | CHECK (((status <> 'answered'::text) OR ((answer_enc IS NOT NULL) AND (decided_by IS NOT NULL))))                                                      |
| approvals_kernel_input_sha256_check                    | CHECK       | CHECK ((octet_length(kernel_input_sha256) = 32))                                                                                                       |
| approvals_kernel_permission_fields                     | CHECK       | CHECK ((((kind = 'kernel-permission'::text) = (kernel_tool_call_id IS NOT NULL)) AND ((kernel_tool_call_id IS NULL) = (kernel_input_sha256 IS NULL)))) |
| approvals_kernel_tool_call_id_check                    | CHECK       | CHECK ((kernel_tool_call_id ~ '^[\x20-\x7e]{1,128}$'::text))                                                                                           |
| approvals_kind_check                                   | CHECK       | CHECK ((kind = ANY (ARRAY['question'::text, 'write'::text, 'kernel-permission'::text])))                                                               |
| approvals_options_enc_length                           | CHECK       | CHECK (((octet_length(options_enc) >= 34) AND (octet_length(options_enc) <= 4914)))                                                                    |
| approvals_question_enc_length                          | CHECK       | CHECK (((octet_length(question_enc) >= 34) AND (octet_length(question_enc) <= 8050)))                                                                  |
| approvals_status_check                                 | CHECK       | CHECK ((status = ANY (ARRAY['pending'::text, 'answered'::text, 'approved'::text, 'rejected'::text, 'expired'::text, 'cancelled'::text])))              |
| approvals_title_enc_length                             | CHECK       | CHECK (((octet_length(title_enc) >= 34) AND (octet_length(title_enc) <= 850)))                                                                         |
| approvals_tenant_id_decided_by_fkey                    | FOREIGN KEY | FOREIGN KEY (tenant_id, decided_by) REFERENCES members(tenant_id, id)                                                                                  |
| approvals_tenant_id_member_id_fkey                     | FOREIGN KEY | FOREIGN KEY (tenant_id, member_id) REFERENCES members(tenant_id, id)                                                                                   |
| approvals_tenant_id_space_id_fkey                      | FOREIGN KEY | FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id)                                                                                     |
| approvals_tenant_id_session_id_space_id_member_id_fkey | FOREIGN KEY | FOREIGN KEY (tenant_id, session_id, space_id, member_id) REFERENCES sessions(tenant_id, id, space_id, member_id)                                       |
| approvals_pkey                                         | PRIMARY KEY | PRIMARY KEY (id)                                                                                                                                       |
| approvals_tenant_id_id_key                             | UNIQUE      | UNIQUE (tenant_id, id)                                                                                                                                 |

## Indexes

| Name                       | Definition                                                                                                              |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| approvals_pkey             | CREATE UNIQUE INDEX approvals_pkey ON public.approvals USING btree (id)                                                 |
| approvals_tenant_id_id_key | CREATE UNIQUE INDEX approvals_tenant_id_id_key ON public.approvals USING btree (tenant_id, id)                          |
| approvals_member           | CREATE INDEX approvals_member ON public.approvals USING btree (tenant_id, member_id, status, created_at DESC)           |
| approvals_session          | CREATE INDEX approvals_session ON public.approvals USING btree (tenant_id, session_id) WHERE (status = 'pending'::text) |
| approvals_pending_expiry   | CREATE INDEX approvals_pending_expiry ON public.approvals USING btree (expires_at) WHERE (status = 'pending'::text)     |

## Relations

![er](public.approvals.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
