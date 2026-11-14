# public.approvals

## Description

## Columns

| Name       | Type                     | Default         | Nullable | Children                                    | Parents                                                                                                     | Comment                                                                            |
| ---------- | ------------------------ | --------------- | -------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| id         | uuid                     |                 | false    | [public.tool_writes](public.tool_writes.md) |                                                                                                             | L1 加密:否 待办标识（前 8 位作为展示编号）                                                          |
| tenant_id  | uuid                     |                 | false    | [public.tool_writes](public.tool_writes.md) | [public.members](public.members.md) [public.spaces](public.spaces.md) [public.sessions](public.sessions.md) | L1 加密:否 所属租户                                                                       |
| session_id | uuid                     |                 | false    |                                             | [public.sessions](public.sessions.md)                                                                       | L1 加密:否 产生待办的会话                                                                    |
| space_id   | uuid                     |                 | false    |                                             | [public.spaces](public.spaces.md) [public.sessions](public.sessions.md)                                     | L1 加密:否 会话所在空间                                                                     |
| member_id  | uuid                     |                 | false    |                                             | [public.members](public.members.md) [public.sessions](public.sessions.md)                                   | L1 加密:否 待办所属成员（会话本人）                                                               |
| kind       | text                     |                 | false    |                                             |                                                                                                             | L1 加密:否 question（向用户提问）/ write（写操作审批，步骤 3.1）                                       |
| title      | text                     |                 | false    |                                             |                                                                                                             | L3 加密:否 标题（问题前 40 字；命中敏感规则时为占位标题；列级加密见步骤 4.3，R12）                                  |
| question   | text                     |                 | false    |                                             |                                                                                                             | L3 加密:否 问题原文（可能含业务与个人信息；列级加密见步骤 4.3，R12）                                           |
| options    | jsonb                    | '[]'::jsonb     | false    |                                             |                                                                                                             | L3 加密:否 候选答案（列级加密见步骤 4.3，R12）                                                      |
| status     | text                     | 'pending'::text | false    |                                             |                                                                                                             | L1 加密:否 pending / answered / approved / rejected / expired / cancelled             |
| answer     | text                     |                 | true     |                                             |                                                                                                             | L3 加密:否 用户答复原文（列级加密见步骤 4.3，R12）                                                    |
| decided_by | uuid                     |                 | true     |                                             | [public.members](public.members.md)                                                                         | L1 加密:否 处理人（超时与取消为空）                                                               |
| created_at | timestamp with time zone | now()           | false    |                                             |                                                                                                             | L1 加密:否 创建时间                                                                       |
| expires_at | timestamp with time zone |                 | false    |                                             |                                                                                                             | L1 加密:否 到期时间（按类型超时）                                                                |
| decided_at | timestamp with time zone |                 | true     |                                             |                                                                                                             | L1 加密:否 处理、超时或取消的时间                                                                |

## Constraints

| Name                                                   | Type        | Definition                                                                                                                                |
| ------------------------------------------------------ | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| approvals_answer_check                                 | CHECK       | CHECK ((length(answer) <= 2000))                                                                                                          |
| approvals_check                                        | CHECK       | CHECK (((status <> 'answered'::text) OR ((answer IS NOT NULL) AND (decided_by IS NOT NULL))))                                             |
| approvals_kind_check                                   | CHECK       | CHECK ((kind = ANY (ARRAY['question'::text, 'write'::text])))                                                                             |
| approvals_options_check                                | CHECK       | CHECK (((jsonb_typeof(options) = 'array'::text) AND (jsonb_array_length(options) <= 8)))                                                  |
| approvals_question_check                               | CHECK       | CHECK (((length(question) >= 1) AND (length(question) <= 2000)))                                                                          |
| approvals_status_check                                 | CHECK       | CHECK ((status = ANY (ARRAY['pending'::text, 'answered'::text, 'approved'::text, 'rejected'::text, 'expired'::text, 'cancelled'::text]))) |
| approvals_title_check                                  | CHECK       | CHECK ((length(title) <= 200))                                                                                                            |
| approvals_tenant_id_decided_by_fkey                    | FOREIGN KEY | FOREIGN KEY (tenant_id, decided_by) REFERENCES members(tenant_id, id)                                                                     |
| approvals_tenant_id_member_id_fkey                     | FOREIGN KEY | FOREIGN KEY (tenant_id, member_id) REFERENCES members(tenant_id, id)                                                                      |
| approvals_tenant_id_space_id_fkey                      | FOREIGN KEY | FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id)                                                                        |
| approvals_tenant_id_session_id_space_id_member_id_fkey | FOREIGN KEY | FOREIGN KEY (tenant_id, session_id, space_id, member_id) REFERENCES sessions(tenant_id, id, space_id, member_id)                          |
| approvals_pkey                                         | PRIMARY KEY | PRIMARY KEY (id)                                                                                                                          |
| approvals_tenant_id_id_key                             | UNIQUE      | UNIQUE (tenant_id, id)                                                                                                                    |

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
