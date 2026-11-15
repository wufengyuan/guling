# public.audit_break_acks

## Description

断点确认（规格 018）：数据库所有者以 pnpm audit:ack 登记，只追加；应用与 archiver 只读

## Columns

| Name           | Type                     | Default           | Nullable | Children | Parents                             | Comment                                                                                         |
| -------------- | ------------------------ | ----------------- | -------- | -------- | ----------------------------------- | ----------------------------------------------------------------------------------------------- |
| tenant_id      | uuid                     |                   | false    |          | [public.tenants](public.tenants.md) | L1 加密:否 所属租户                                                                                    |
| id             | uuid                     | gen_random_uuid() | false    |          |                                     | L1 加密:否 确认标识                                                                                    |
| seq            | bigint                   |                   | false    |          |                                     | L1 加密:否 租户内确认序号（触发器分配，从 1 连续；归档重发键 -r<序号>）                                                      |
| kind           | text                     |                   | false    |          |                                     | L1 加密:否 chain（断点）/ session（会话异常）/ archive（归档不一致）/ dek（DEK 基线，规格 020）                            |
| checkpoint_seq | bigint                   |                   | true     |          |                                     | L1 加密:否 chain：被确认的 broken 检查点；archive：不一致的检查点                                                   |
| session_id     | uuid                     |                   | true     |          |                                     | L1 加密:否 session：被确认的会话                                                                          |
| watermark      | bigint                   |                   | true     |          |                                     | L1 加密:否 session：重置后的水位（登记时该会话最大事件序号）                                                            |
| objects        | jsonb                    |                   | true     |          |                                     | L1 加密:否 archive：登记时所见的对象键与版本（≤ 16 KiB）                                                          |
| code           | text                     |                   | false    |          |                                     | L1 加密:否 原因码（受格式约束，不接受自由文本）                                                                      |
| ticket         | text                     |                   | false    |          |                                     | L1 加密:否 工单号（受格式约束）                                                                              |
| rebase_seq     | bigint                   |                   | true     |          |                                     | L1 加密:否 chain：重新锚定的审计序号                                                                         |
| rebase_head    | text                     |                   | true     |          |                                     | L1 加密:否 chain：重新锚定的链头（登记时该序号行的哈希）                                                               |
| body           | text                     |                   | false    |          |                                     | L1 加密:否 规范 JSON 文本                                                                              |
| hash           | text                     |                   | false    |          |                                     | L1 加密:否 sha256(body)                                                                            |
| created_at     | timestamp with time zone | now()             | false    |          |                                     | L1 加密:否 登记时间                                                                                    |
| dek_purpose    | text                     |                   | true     |          |                                     | L1 加密:否 dek：DEK 系列                                                                              |
| dek_version    | integer                  |                   | true     |          |                                     | L1 加密:否 dek：DEK 版本                                                                              |
| dek_alg        | smallint                 |                   | true     |          |                                     | L1 加密:否 dek：登记时该版本的 alg（为空表示不存在）                                                                |
| dek_kcv        | bytea                    |                   | true     |          |                                     | L1 加密:否 dek：登记时该版本的 KCV（为空表示不存在）                                                                |

## Constraints

| Name                               | Type        | Definition                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| audit_break_acks_archive           | CHECK       | CHECK (((kind <> 'archive'::text) OR ((checkpoint_seq IS NOT NULL) AND (objects IS NOT NULL) AND (session_id IS NULL) AND (rebase_seq IS NULL) AND (watermark IS NULL))))                                                                                                                                                                                                    |
| audit_break_acks_body_check        | CHECK       | CHECK (((octet_length(body) <= 32768) AND (POSITION(('<br>'::text) IN (body)) = 0)))                                                                                                                                                                                                                                                                                         |
| audit_break_acks_chain             | CHECK       | CHECK (((kind <> 'chain'::text) OR ((checkpoint_seq IS NOT NULL) AND (rebase_seq IS NOT NULL) AND (rebase_head IS NOT NULL) AND (session_id IS NULL) AND (watermark IS NULL) AND (objects IS NULL))))                                                                                                                                                                        |
| audit_break_acks_code_check        | CHECK       | CHECK ((code ~ '^[a-z][a-z0-9-]{2,40}$'::text))                                                                                                                                                                                                                                                                                                                              |
| audit_break_acks_dek               | CHECK       | CHECK ((((kind = 'dek'::text) = ((dek_purpose IS NOT NULL) AND (dek_version IS NOT NULL))) AND ((dek_alg IS NULL) = (dek_kcv IS NULL)) AND ((kind = 'dek'::text) OR (dek_alg IS NULL)) AND ((kind <> 'dek'::text) OR ((checkpoint_seq IS NULL) AND (session_id IS NULL) AND (watermark IS NULL) AND (objects IS NULL) AND (rebase_seq IS NULL) AND (rebase_head IS NULL))))) |
| audit_break_acks_dek_alg_check     | CHECK       | CHECK ((dek_alg = ANY (ARRAY[1, 2])))                                                                                                                                                                                                                                                                                                                                        |
| audit_break_acks_dek_kcv_check     | CHECK       | CHECK ((octet_length(dek_kcv) = 32))                                                                                                                                                                                                                                                                                                                                         |
| audit_break_acks_dek_purpose_check | CHECK       | CHECK ((dek_purpose = ANY (ARRAY['columns'::text, 'handles'::text])))                                                                                                                                                                                                                                                                                                        |
| audit_break_acks_dek_version_check | CHECK       | CHECK ((dek_version > 0))                                                                                                                                                                                                                                                                                                                                                    |
| audit_break_acks_hash_check        | CHECK       | CHECK ((hash ~ '^[0-9a-f]{64}$'::text))                                                                                                                                                                                                                                                                                                                                      |
| audit_break_acks_kind_check        | CHECK       | CHECK ((kind = ANY (ARRAY['chain'::text, 'session'::text, 'archive'::text, 'dek'::text])))                                                                                                                                                                                                                                                                                   |
| audit_break_acks_objects_check     | CHECK       | CHECK (((objects IS NULL) OR ((jsonb_typeof(objects) = 'array'::text) AND (octet_length((objects)::text) <= 16384))))                                                                                                                                                                                                                                                        |
| audit_break_acks_rebase_head_check | CHECK       | CHECK ((rebase_head ~ '^[0-9a-f]{64}$'::text))                                                                                                                                                                                                                                                                                                                               |
| audit_break_acks_session           | CHECK       | CHECK (((kind <> 'session'::text) OR ((session_id IS NOT NULL) AND (watermark IS NOT NULL) AND (checkpoint_seq IS NULL) AND (rebase_seq IS NULL) AND (objects IS NULL))))                                                                                                                                                                                                    |
| audit_break_acks_ticket_check      | CHECK       | CHECK ((ticket ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$'::text))                                                                                                                                                                                                                                                                                                                |
| audit_break_acks_tenant_id_fkey    | FOREIGN KEY | FOREIGN KEY (tenant_id) REFERENCES tenants(id)                                                                                                                                                                                                                                                                                                                               |
| audit_break_acks_pkey              | PRIMARY KEY | PRIMARY KEY (tenant_id, id)                                                                                                                                                                                                                                                                                                                                                  |
| audit_break_acks_tenant_id_seq_key | UNIQUE      | UNIQUE (tenant_id, seq)                                                                                                                                                                                                                                                                                                                                                      |

## Indexes

| Name                               | Definition                                                                                                     |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| audit_break_acks_pkey              | CREATE UNIQUE INDEX audit_break_acks_pkey ON public.audit_break_acks USING btree (tenant_id, id)               |
| audit_break_acks_tenant_id_seq_key | CREATE UNIQUE INDEX audit_break_acks_tenant_id_seq_key ON public.audit_break_acks USING btree (tenant_id, seq) |

## Triggers

| Name                         | Definition                                                                                                                                     |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| audit_break_acks_guard       | CREATE TRIGGER audit_break_acks_guard BEFORE INSERT ON public.audit_break_acks FOR EACH ROW EXECUTE FUNCTION audit_break_acks_guard()          |
| audit_break_acks_no_update   | CREATE TRIGGER audit_break_acks_no_update BEFORE DELETE OR UPDATE ON public.audit_break_acks FOR EACH ROW EXECUTE FUNCTION append_only_guard() |
| audit_break_acks_no_truncate | CREATE TRIGGER audit_break_acks_no_truncate BEFORE TRUNCATE ON public.audit_break_acks FOR EACH STATEMENT EXECUTE FUNCTION append_only_guard() |

## Relations

![er](public.audit_break_acks.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
