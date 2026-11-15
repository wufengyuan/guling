# public.break_glass

## Description

紧急访问（规格 017）：限时把本会话读操作的数据范围由 own 提升为 space，结束后由审计员审查整个会话

## Columns

| Name            | Type                     | Default         | Nullable | Children | Parents                                                                                                     | Comment                                                                                                                 |
| --------------- | ------------------------ | --------------- | -------- | -------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| id              | uuid                     |                 | false    |          |                                                                                                             | L1 加密:否 紧急访问标识                                                                                                          |
| tenant_id       | uuid                     |                 | false    |          | [public.members](public.members.md) [public.spaces](public.spaces.md) [public.sessions](public.sessions.md) | L1 加密:否 所属租户                                                                                                            |
| session_id      | uuid                     |                 | false    |          | [public.sessions](public.sessions.md)                                                                       | L1 加密:否 会话（只对该会话生效）                                                                                                     |
| space_id        | uuid                     |                 | false    |          | [public.spaces](public.spaces.md) [public.sessions](public.sessions.md)                                     | L1 加密:否 会话所在空间                                                                                                          |
| member_id       | uuid                     |                 | false    |          | [public.members](public.members.md) [public.sessions](public.sessions.md)                                   | L1 加密:否 发起人（会话本人，不持有 auditor 角色）                                                                                        |
| minutes         | integer                  |                 | false    |          |                                                                                                             | L1 加密:否 申请时长（分钟，1–240，不超过空间上限）                                                                                          |
| cap_set_by_self | boolean                  | false           | false    |          |                                                                                                             | L1 加密:否 发起前 24 小时内上限由发起人本人修改（由 space.config 审计事件推导）                                                                     |
| started_at      | timestamp with time zone | now()           | false    |          |                                                                                                             | L1 加密:否 开始时间（数据库时间）                                                                                                     |
| expires_at      | timestamp with time zone |                 | false    |          |                                                                                                             | L1 加密:否 到期时间（开始时间 + 申请时长）                                                                                               |
| ended_at        | timestamp with time zone |                 | true     |          |                                                                                                             | L1 加密:否 结束时间                                                                                                            |
| end_reason      | text                     |                 | true     |          |                                                                                                             | L1 加密:否 结束原因：user / expired / session-closed / disabled / cap-lowered                                                   |
| review_status   | text                     | 'pending'::text | false    |          |                                                                                                             | L1 加密:否 事后审查：pending / appropriate / inappropriate                                                                      |
| reviewed_by     | uuid                     |                 | true     |          | [public.members](public.members.md)                                                                         | L1 加密:否 审查人（审计员，不能是发起人）                                                                                                 |
| reviewed_at     | timestamp with time zone |                 | true     |          |                                                                                                             | L1 加密:否 审查时间                                                                                                            |
| reason_enc      | bytea                    |                 | false    |          |                                                                                                             | L3 加密:是 紧急访问理由（AES-256-GCM 信封加密，HKDF 派生的会话密钥，附加数据绑定租户 / 表 / 列 / 行键，规格 020）                                              |
| review_note_enc | bytea                    |                 | true     |          |                                                                                                             | L3 加密:是 审查说明，只写一次（AES-256-GCM 信封加密，HKDF 派生的会话密钥，附加数据绑定租户 / 表 / 列 / 行键，规格 020）                                           |

## Constraints

| Name                                                     | Type        | Definition                                                                                                                          |
| -------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| break_glass_end_reason_check                             | CHECK       | CHECK ((end_reason = ANY (ARRAY['user'::text, 'expired'::text, 'session-closed'::text, 'disabled'::text, 'cap-lowered'::text])))    |
| break_glass_ended_pair                                   | CHECK       | CHECK (((ended_at IS NULL) = (end_reason IS NULL)))                                                                                 |
| break_glass_minutes_check                                | CHECK       | CHECK (((minutes >= 1) AND (minutes <= 240)))                                                                                       |
| break_glass_not_self_reviewed                            | CHECK       | CHECK (((reviewed_by IS NULL) OR (reviewed_by <> member_id)))                                                                       |
| break_glass_reason_enc_length                            | CHECK       | CHECK (((octet_length(reason_enc) >= 34) AND (octet_length(reason_enc) <= 2050)))                                                   |
| break_glass_review_complete                              | CHECK       | CHECK (((review_status = 'pending'::text) OR ((reviewed_by IS NOT NULL) AND (reviewed_at IS NOT NULL) AND (ended_at IS NOT NULL)))) |
| break_glass_review_note_enc_length                       | CHECK       | CHECK (((octet_length(review_note_enc) >= 34) AND (octet_length(review_note_enc) <= 2050)))                                         |
| break_glass_review_status_check                          | CHECK       | CHECK ((review_status = ANY (ARRAY['pending'::text, 'appropriate'::text, 'inappropriate'::text])))                                  |
| break_glass_window                                       | CHECK       | CHECK (((expires_at > started_at) AND (expires_at = (started_at + make_interval(mins => minutes)))))                                |
| break_glass_tenant_id_member_id_fkey                     | FOREIGN KEY | FOREIGN KEY (tenant_id, member_id) REFERENCES members(tenant_id, id)                                                                |
| break_glass_tenant_id_reviewed_by_fkey                   | FOREIGN KEY | FOREIGN KEY (tenant_id, reviewed_by) REFERENCES members(tenant_id, id)                                                              |
| break_glass_tenant_id_space_id_fkey                      | FOREIGN KEY | FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id)                                                                  |
| break_glass_tenant_id_session_id_space_id_member_id_fkey | FOREIGN KEY | FOREIGN KEY (tenant_id, session_id, space_id, member_id) REFERENCES sessions(tenant_id, id, space_id, member_id)                    |
| break_glass_pkey                                         | PRIMARY KEY | PRIMARY KEY (id)                                                                                                                    |
| break_glass_tenant_id_id_key                             | UNIQUE      | UNIQUE (tenant_id, id)                                                                                                              |

## Indexes

| Name                         | Definition                                                                                                              |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| break_glass_pkey             | CREATE UNIQUE INDEX break_glass_pkey ON public.break_glass USING btree (id)                                             |
| break_glass_tenant_id_id_key | CREATE UNIQUE INDEX break_glass_tenant_id_id_key ON public.break_glass USING btree (tenant_id, id)                      |
| break_glass_open             | CREATE UNIQUE INDEX break_glass_open ON public.break_glass USING btree (tenant_id, session_id) WHERE (ended_at IS NULL) |
| break_glass_member           | CREATE INDEX break_glass_member ON public.break_glass USING btree (tenant_id, member_id, space_id, started_at DESC)     |
| break_glass_review           | CREATE INDEX break_glass_review ON public.break_glass USING btree (tenant_id, review_status, started_at DESC)           |
| break_glass_space            | CREATE INDEX break_glass_space ON public.break_glass USING btree (tenant_id, space_id, started_at DESC)                 |
| break_glass_expiry           | CREATE INDEX break_glass_expiry ON public.break_glass USING btree (expires_at) WHERE (ended_at IS NULL)                 |

## Triggers

| Name                              | Definition                                                                                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| break_glass_initiator_not_auditor | CREATE TRIGGER break_glass_initiator_not_auditor BEFORE INSERT ON public.break_glass FOR EACH ROW EXECUTE FUNCTION break_glass_initiator_not_auditor() |

## Relations

![er](public.break_glass.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
