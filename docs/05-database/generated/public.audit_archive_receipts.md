# public.audit_archive_receipts

## Description

归档回执（规格 018）：每个检查点每部分一条（归档类确认后的重发另起 attempt），只追加

## Columns

| Name            | Type                     | Default | Nullable | Children | Parents                                                 | Comment                                           |
| --------------- | ------------------------ | ------- | -------- | -------- | ------------------------------------------------------- | ------------------------------------------------- |
| tenant_id       | uuid                     |         | false    |          | [public.audit_checkpoints](public.audit_checkpoints.md) | L1 加密:否 所属租户                                      |
| checkpoint_seq  | bigint                   |         | false    |          | [public.audit_checkpoints](public.audit_checkpoints.md) | L1 加密:否 检查点序号                                     |
| part            | smallint                 |         | false    |          |                                                         | L1 加密:否 部分号（从 0 起）                                |
| parts           | smallint                 |         | false    |          |                                                         | L1 加密:否 该检查点的总部分数                                 |
| attempt         | bigint                   | 0       | false    |          |                                                         | L1 加密:否 0 为首次归档；重发时为归档类确认的序号                      |
| object_key      | text                     |         | false    |          |                                                         | L1 加密:否 对象键                                       |
| version_id      | text                     |         | false    |          |                                                         | L1 加密:否 对象版本号                                     |
| etag            | text                     |         | false    |          |                                                         | L1 加密:否 ETag                                      |
| checksum_sha256 | text                     |         | false    |          |                                                         | L1 加密:否 该部分内容的 SHA-256（base64）                    |
| retain_until    | timestamp with time zone |         | false    |          |                                                         | L1 加密:否 对象锁保留截止时间                                 |
| archived_at     | timestamp with time zone |         | false    |          |                                                         | L1 加密:否 写入时间（触发器强制为数据库 now()）                     |

## Constraints

| Name                                                 | Type        | Definition                                                                           |
| ---------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------ |
| audit_archive_receipts_attempt_check                 | CHECK       | CHECK ((attempt >= 0))                                                               |
| audit_archive_receipts_check                         | CHECK       | CHECK ((part < parts))                                                               |
| audit_archive_receipts_checksum_sha256_check         | CHECK       | CHECK ((checksum_sha256 ~ '^[A-Za-z0-9+/]{43}=$'::text))                             |
| audit_archive_receipts_etag_check                    | CHECK       | CHECK ((length(etag) <= 200))                                                        |
| audit_archive_receipts_object_key_check              | CHECK       | CHECK (((length(object_key) >= 1) AND (length(object_key) <= 200)))                  |
| audit_archive_receipts_part_check                    | CHECK       | CHECK (((part >= 0) AND (part <= 999)))                                              |
| audit_archive_receipts_parts_check                   | CHECK       | CHECK (((parts >= 1) AND (parts <= 1000)))                                           |
| audit_archive_receipts_version_id_check              | CHECK       | CHECK (((length(version_id) >= 1) AND (length(version_id) <= 1024)))                 |
| audit_archive_receipts_tenant_id_checkpoint_seq_fkey | FOREIGN KEY | FOREIGN KEY (tenant_id, checkpoint_seq) REFERENCES audit_checkpoints(tenant_id, seq) |
| audit_archive_receipts_pkey                          | PRIMARY KEY | PRIMARY KEY (tenant_id, checkpoint_seq, part, attempt)                               |

## Indexes

| Name                        | Definition                                                                                                                              |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| audit_archive_receipts_pkey | CREATE UNIQUE INDEX audit_archive_receipts_pkey ON public.audit_archive_receipts USING btree (tenant_id, checkpoint_seq, part, attempt) |

## Triggers

| Name                               | Definition                                                                                                                                                 |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| audit_archive_receipts_guard       | CREATE TRIGGER audit_archive_receipts_guard BEFORE INSERT ON public.audit_archive_receipts FOR EACH ROW EXECUTE FUNCTION audit_archive_receipts_guard()    |
| audit_archive_receipts_no_truncate | CREATE TRIGGER audit_archive_receipts_no_truncate BEFORE TRUNCATE ON public.audit_archive_receipts FOR EACH STATEMENT EXECUTE FUNCTION append_only_guard() |
| audit_archive_receipts_no_update   | CREATE TRIGGER audit_archive_receipts_no_update BEFORE DELETE OR UPDATE ON public.audit_archive_receipts FOR EACH ROW EXECUTE FUNCTION append_only_guard() |

## Relations

![er](public.audit_archive_receipts.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
