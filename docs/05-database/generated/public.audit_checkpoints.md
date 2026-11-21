# public.audit_checkpoints

## Description

审计签名检查点（规格 018 / 021）：每租户每个截止时间一条，Ed25519（v ≤ 2）或 SM2（v = 3）签名的规范 JSON，只追加

## Columns

| Name          | Type                     | Default        | Nullable | Children                                                                                                                              | Parents                             | Comment                                                                                    |
| ------------- | ------------------------ | -------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------ |
| tenant_id     | uuid                     |                | false    | [public.audit_checkpoint_leaves](public.audit_checkpoint_leaves.md) [public.audit_archive_receipts](public.audit_archive_receipts.md) | [public.tenants](public.tenants.md) | L1 加密:否 所属租户                                                                               |
| seq           | bigint                   |                | false    | [public.audit_checkpoint_leaves](public.audit_checkpoint_leaves.md) [public.audit_archive_receipts](public.audit_archive_receipts.md) |                                     | L1 加密:否 租户内检查点序号（从 1 连续）                                                                   |
| cutoff        | timestamp with time zone |                | false    |                                                                                                                                       |                                     | L1 加密:否 截止时间（UTC 日结束，或运维即时检查点的数据库时间减 1 分钟）                                                 |
| status        | text                     |                | false    |                                                                                                                                       |                                     | L1 加密:否 ok / broken（有未处置的断点）                                                               |
| audit_seq     | bigint                   |                | false    |                                                                                                                                       |                                     | L1 加密:否 截止前最后一条审计记录的序号（无记录为 0）                                                             |
| audit_head    | text                     |                | false    |                                                                                                                                       |                                     | L1 加密:否 该审计记录的哈希（链头；无记录为 64 个 0）                                                           |
| events_root   | text                     |                | false    |                                                                                                                                       |                                     | L1 加密:否 本期会话事件摘要根                                                                          |
| events_leaves | integer                  |                | false    |                                                                                                                                       |                                     | L1 加密:否 本期叶子数                                                                              |
| events_rows   | bigint                   |                | false    |                                                                                                                                       |                                     | L1 加密:否 本期覆盖的会话事件行数                                                                        |
| anomalies     | integer                  |                | false    |                                                                                                                                       |                                     | L1 加密:否 本期会话异常数                                                                            |
| prev_hash     | text                     |                | false    |                                                                                                                                       |                                     | L1 加密:否 上一检查点的 hash（按上一检查点的 hash_alg；首个为 64 个 0）                                           |
| body          | text                     |                | false    |                                                                                                                                       |                                     | L1 加密:否 规范 JSON 文本（签名对象，≤ 64 KiB，无换行）                                                      |
| hash          | text                     |                | false    |                                                                                                                                       |                                     | L1 加密:否 hash_alg(body)                                                                     |
| kid           | text                     |                | false    |                                                                                                                                       |                                     | L1 加密:否 签名公钥标识（SPKI DER 的 SHA-256（Ed25519）或 SM3（SM2）前 16 个十六进制字符）                          |
| signature     | text                     |                | false    |                                                                                                                                       |                                     | L1 加密:否 Ed25519 签名或 SM2 签名 r ‖ s（base64url，86 字符）                                          |
| created_at    | timestamp with time zone |                | false    |                                                                                                                                       |                                     | L1 加密:否 写入时间（触发器强制为数据库 now()）                                                              |
| hash_alg      | text                     | 'sha256'::text | false    |                                                                                                                                       |                                     | L1 加密:否 检查点自身哈希与会话事件摘要的算法：sha256（v ≤ 2）/ sm3（v = 3，规格 021）                                 |

## Constraints

| Name                                   | Type        | Definition                                                                                                                                                                          |
| -------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| audit_checkpoints_anomalies_check      | CHECK       | CHECK ((anomalies >= 0))                                                                                                                                                            |
| audit_checkpoints_audit_head_check     | CHECK       | CHECK ((audit_head ~ '^[0-9a-f]{64}$'::text))                                                                                                                                       |
| audit_checkpoints_audit_seq_check      | CHECK       | CHECK ((audit_seq >= 0))                                                                                                                                                            |
| audit_checkpoints_body_check           | CHECK       | CHECK ((((octet_length(body) >= 2) AND (octet_length(body) <= 65536)) AND (POSITION(('<br>'::text) IN (body)) = 0) AND (POSITION(('<br>'::text) IN (body)) = 0)))                   |
| audit_checkpoints_events_leaves_check  | CHECK       | CHECK ((events_leaves >= 0))                                                                                                                                                        |
| audit_checkpoints_events_root_check    | CHECK       | CHECK ((events_root ~ '^[0-9a-f]{64}$'::text))                                                                                                                                      |
| audit_checkpoints_events_rows_check    | CHECK       | CHECK ((events_rows >= 0))                                                                                                                                                          |
| audit_checkpoints_hash_alg_check       | CHECK       | CHECK ((hash_alg = ANY (ARRAY['sha256'::text, 'sm3'::text])))                                                                                                                       |
| audit_checkpoints_hash_check           | CHECK       | CHECK ((hash ~ '^[0-9a-f]{64}$'::text))                                                                                                                                             |
| audit_checkpoints_kid_check            | CHECK       | CHECK ((kid ~ '^[0-9a-f]{16}$'::text))                                                                                                                                              |
| audit_checkpoints_prev_hash_check      | CHECK       | CHECK ((prev_hash ~ '^[0-9a-f]{64}$'::text))                                                                                                                                        |
| audit_checkpoints_root                 | TRIGGER     | CREATE CONSTRAINT TRIGGER audit_checkpoints_root AFTER INSERT ON public.audit_checkpoints DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION audit_checkpoint_root_check() |
| audit_checkpoints_seq_check            | CHECK       | CHECK ((seq > 0))                                                                                                                                                                   |
| audit_checkpoints_signature_check      | CHECK       | CHECK ((signature ~ '^[A-Za-z0-9_-]{86}$'::text))                                                                                                                                   |
| audit_checkpoints_status_check         | CHECK       | CHECK ((status = ANY (ARRAY['ok'::text, 'broken'::text])))                                                                                                                          |
| audit_checkpoints_tenant_id_fkey       | FOREIGN KEY | FOREIGN KEY (tenant_id) REFERENCES tenants(id)                                                                                                                                      |
| audit_checkpoints_pkey                 | PRIMARY KEY | PRIMARY KEY (tenant_id, seq)                                                                                                                                                        |
| audit_checkpoints_tenant_id_cutoff_key | UNIQUE      | UNIQUE (tenant_id, cutoff)                                                                                                                                                          |

## Indexes

| Name                                   | Definition                                                                                                             |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| audit_checkpoints_pkey                 | CREATE UNIQUE INDEX audit_checkpoints_pkey ON public.audit_checkpoints USING btree (tenant_id, seq)                    |
| audit_checkpoints_tenant_id_cutoff_key | CREATE UNIQUE INDEX audit_checkpoints_tenant_id_cutoff_key ON public.audit_checkpoints USING btree (tenant_id, cutoff) |

## Triggers

| Name                          | Definition                                                                                                                                                                          |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| audit_checkpoints_chain       | CREATE TRIGGER audit_checkpoints_chain BEFORE INSERT ON public.audit_checkpoints FOR EACH ROW EXECUTE FUNCTION audit_checkpoints_chain()                                            |
| audit_checkpoints_no_truncate | CREATE TRIGGER audit_checkpoints_no_truncate BEFORE TRUNCATE ON public.audit_checkpoints FOR EACH STATEMENT EXECUTE FUNCTION append_only_guard()                                    |
| audit_checkpoints_no_update   | CREATE TRIGGER audit_checkpoints_no_update BEFORE DELETE OR UPDATE ON public.audit_checkpoints FOR EACH ROW EXECUTE FUNCTION append_only_guard()                                    |
| audit_checkpoints_root        | CREATE CONSTRAINT TRIGGER audit_checkpoints_root AFTER INSERT ON public.audit_checkpoints DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION audit_checkpoint_root_check() |
| audit_checkpoints_v_monotonic | CREATE TRIGGER audit_checkpoints_v_monotonic BEFORE INSERT ON public.audit_checkpoints FOR EACH ROW EXECUTE FUNCTION audit_checkpoints_v_monotonic()                                |

## Relations

![er](public.audit_checkpoints.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
