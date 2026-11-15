# public.sessions

## Description

## Columns

| Name              | Type                     | Default                      | Nullable | Children                                                                                                                                                                                        | Parents                                                                                                                     | Comment                                                                                                       |
| ----------------- | ------------------------ | ---------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| id                | uuid                     |                              | false    | [public.kernel_credentials](public.kernel_credentials.md) [public.session_events](public.session_events.md) [public.approvals](public.approvals.md) [public.break_glass](public.break_glass.md) |                                                                                                                             | L1 加密:否 古灵会话标识                                                                                                |
| tenant_id         | uuid                     |                              | false    | [public.kernel_credentials](public.kernel_credentials.md) [public.session_events](public.session_events.md) [public.approvals](public.approvals.md) [public.break_glass](public.break_glass.md) | [public.members](public.members.md) [public.spaces](public.spaces.md) [public.kernel_instances](public.kernel_instances.md) | L1 加密:否 所属租户                                                                                                  |
| space_id          | uuid                     |                              | false    | [public.approvals](public.approvals.md) [public.break_glass](public.break_glass.md)                                                                                                             | [public.spaces](public.spaces.md)                                                                                           | L1 加密:否 所在空间                                                                                                  |
| member_id         | uuid                     |                              | false    | [public.approvals](public.approvals.md) [public.break_glass](public.break_glass.md)                                                                                                             | [public.members](public.members.md)                                                                                         | L1 加密:否 会话所属成员                                                                                                |
| instance_id       | text                     |                              | false    |                                                                                                                                                                                                 | [public.kernel_instances](public.kernel_instances.md)                                                                       | L1 加密:否 会话固定的内核实例                                                                                             |
| kernel_session_id | text                     |                              | true     |                                                                                                                                                                                                 |                                                                                                                             | L1 加密:否 内核会话标识（只在服务端使用，不出现在接口响应中）                                                                             |
| purpose           | text                     |                              | false    |                                                                                                                                                                                                 |                                                                                                                             | L1 加密:否 用途：clinical / qc_audit / research                                                                     |
| preset            | text                     |                              | true     |                                                                                                                                                                                                 |                                                                                                                             | L1 加密:否 选用的 agent preset                                                                                      |
| status            | text                     | 'starting'::text             | false    |                                                                                                                                                                                                 |                                                                                                                             | L1 加密:否 starting / active / interrupted / closed                                                              |
| created_at        | timestamp with time zone | now()                        | false    |                                                                                                                                                                                                 |                                                                                                                             | L1 加密:否 创建时间                                                                                                  |
| updated_at        | timestamp with time zone | now()                        | false    |                                                                                                                                                                                                 |                                                                                                                             | L1 加密:否 最近更新时间                                                                                                |
| expires_at        | timestamp with time zone | (now() + '7 days'::interval) | false    |                                                                                                                                                                                                 |                                                                                                                             | L1 加密:否 最长有效期（与会话凭据一致，默认 7 天）                                                                                 |
| closed_at         | timestamp with time zone |                              | true     |                                                                                                                                                                                                 |                                                                                                                             | L1 加密:否 结束时间：状态首次进入 closed 或 interrupted 时由触发器写入，此后不变（规格 018；保留期起算点）                                          |
| title_enc         | bytea                    |                              | true     |                                                                                                                                                                                                 |                                                                                                                             | L3 加密:是 会话标题（AES-256-GCM 信封加密，HKDF 派生的会话密钥，附加数据绑定租户 / 表 / 列 / 行键，规格 020）                                      |

## Constraints

| Name                                | Type        | Definition                                                                                            |
| ----------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------- |
| sessions_purpose_check              | CHECK       | CHECK ((purpose = ANY (ARRAY['clinical'::text, 'qc_audit'::text, 'research'::text])))                 |
| sessions_status_check               | CHECK       | CHECK ((status = ANY (ARRAY['starting'::text, 'active'::text, 'interrupted'::text, 'closed'::text]))) |
| sessions_title_enc_length           | CHECK       | CHECK (((octet_length(title_enc) >= 34) AND (octet_length(title_enc) <= 850)))                        |
| sessions_tenant_id_member_id_fkey   | FOREIGN KEY | FOREIGN KEY (tenant_id, member_id) REFERENCES members(tenant_id, id)                                  |
| sessions_tenant_id_space_id_fkey    | FOREIGN KEY | FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id)                                    |
| sessions_tenant_id_instance_id_fkey | FOREIGN KEY | FOREIGN KEY (tenant_id, instance_id) REFERENCES kernel_instances(tenant_id, id)                       |
| sessions_pkey                       | PRIMARY KEY | PRIMARY KEY (id)                                                                                      |
| sessions_tenant_id_id_key           | UNIQUE      | UNIQUE (tenant_id, id)                                                                                |
| sessions_owner_unique               | UNIQUE      | UNIQUE (tenant_id, id, space_id, member_id)                                                           |

## Indexes

| Name                      | Definition                                                                                                      |
| ------------------------- | --------------------------------------------------------------------------------------------------------------- |
| sessions_pkey             | CREATE UNIQUE INDEX sessions_pkey ON public.sessions USING btree (id)                                           |
| sessions_tenant_id_id_key | CREATE UNIQUE INDEX sessions_tenant_id_id_key ON public.sessions USING btree (tenant_id, id)                    |
| sessions_member           | CREATE INDEX sessions_member ON public.sessions USING btree (tenant_id, member_id, created_at DESC)             |
| sessions_instance         | CREATE INDEX sessions_instance ON public.sessions USING btree (tenant_id, instance_id, status)                  |
| sessions_active_expiry    | CREATE INDEX sessions_active_expiry ON public.sessions USING btree (expires_at) WHERE (status = 'active'::text) |
| sessions_owner_unique     | CREATE UNIQUE INDEX sessions_owner_unique ON public.sessions USING btree (tenant_id, id, space_id, member_id)   |

## Triggers

| Name               | Definition                                                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| sessions_closed_at | CREATE TRIGGER sessions_closed_at BEFORE INSERT OR UPDATE ON public.sessions FOR EACH ROW EXECUTE FUNCTION sessions_closed_at() |

## Relations

![er](public.sessions.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
