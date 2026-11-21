# public.audit_checkpoint_leaves

## Description

检查点叶子（规格 018）：每个会话在一期内新增的一段 (from, to]；会话被清理后保留，只追加

## Columns

| Name           | Type                     | Default | Nullable | Children | Parents                                                 | Comment                                                   |
| -------------- | ------------------------ | ------- | -------- | -------- | ------------------------------------------------------- | --------------------------------------------------------- |
| tenant_id      | uuid                     |         | false    |          | [public.audit_checkpoints](public.audit_checkpoints.md) | L1 加密:否 所属租户                                              |
| checkpoint_seq | bigint                   |         | false    |          | [public.audit_checkpoints](public.audit_checkpoints.md) | L1 加密:否 所属检查点序号                                           |
| session_id     | uuid                     |         | false    |          |                                                         | L1 加密:否 会话标识（无外键：会话可被清理，叶子保留）                             |
| from_seq       | bigint                   |         | false    |          |                                                         | L1 加密:否 段起点（不含），等于该会话上一叶子的 to_seq                         |
| to_seq         | bigint                   |         | false    |          |                                                         | L1 加密:否 段终点（含）                                            |
| segment_hash   | text                     |         | false    |          |                                                         | L1 加密:否 段哈希（各行哈希按序号以换行连接后的 SHA-256）                       |
| leaf           | text                     |         | false    |          |                                                         | L1 加密:否 叶子哈希                                              |
| created_at     | timestamp with time zone |         | false    |          |                                                         | L1 加密:否 写入时间（触发器强制为数据库 now()）                             |

## Constraints

| Name                                                  | Type        | Definition                                                                                                                                                                                      |
| ----------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| audit_checkpoint_leaves_check                         | CHECK       | CHECK ((to_seq > from_seq))                                                                                                                                                                     |
| audit_checkpoint_leaves_from_seq_check                | CHECK       | CHECK ((from_seq >= 0))                                                                                                                                                                         |
| audit_checkpoint_leaves_leaf_check                    | CHECK       | CHECK ((leaf ~ '^[0-9a-f]{64}$'::text))                                                                                                                                                         |
| audit_checkpoint_leaves_root                          | TRIGGER     | CREATE CONSTRAINT TRIGGER audit_checkpoint_leaves_root AFTER INSERT ON public.audit_checkpoint_leaves DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION audit_checkpoint_root_check() |
| audit_checkpoint_leaves_segment_hash_check            | CHECK       | CHECK ((segment_hash ~ '^[0-9a-f]{64}$'::text))                                                                                                                                                 |
| audit_checkpoint_leaves_tenant_id_checkpoint_seq_fkey | FOREIGN KEY | FOREIGN KEY (tenant_id, checkpoint_seq) REFERENCES audit_checkpoints(tenant_id, seq)                                                                                                            |
| audit_checkpoint_leaves_pkey                          | PRIMARY KEY | PRIMARY KEY (tenant_id, checkpoint_seq, session_id)                                                                                                                                             |

## Indexes

| Name                            | Definition                                                                                                                             |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| audit_checkpoint_leaves_pkey    | CREATE UNIQUE INDEX audit_checkpoint_leaves_pkey ON public.audit_checkpoint_leaves USING btree (tenant_id, checkpoint_seq, session_id) |
| audit_checkpoint_leaves_session | CREATE INDEX audit_checkpoint_leaves_session ON public.audit_checkpoint_leaves USING btree (tenant_id, session_id, to_seq DESC)        |

## Triggers

| Name                                | Definition                                                                                                                                                                                      |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| audit_checkpoint_leaves_guard       | CREATE TRIGGER audit_checkpoint_leaves_guard BEFORE INSERT ON public.audit_checkpoint_leaves FOR EACH ROW EXECUTE FUNCTION audit_checkpoint_leaves_guard()                                      |
| audit_checkpoint_leaves_no_truncate | CREATE TRIGGER audit_checkpoint_leaves_no_truncate BEFORE TRUNCATE ON public.audit_checkpoint_leaves FOR EACH STATEMENT EXECUTE FUNCTION append_only_guard()                                    |
| audit_checkpoint_leaves_no_update   | CREATE TRIGGER audit_checkpoint_leaves_no_update BEFORE DELETE OR UPDATE ON public.audit_checkpoint_leaves FOR EACH ROW EXECUTE FUNCTION append_only_guard()                                    |
| audit_checkpoint_leaves_root        | CREATE CONSTRAINT TRIGGER audit_checkpoint_leaves_root AFTER INSERT ON public.audit_checkpoint_leaves DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION audit_checkpoint_root_check() |

## Relations

![er](public.audit_checkpoint_leaves.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
