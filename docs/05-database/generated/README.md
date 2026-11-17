# guling

## Tables

| Name                                                                    | Columns | Comment                                                                                                                                   | Type       |
| ----------------------------------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| [public.tenants](public.tenants.md)                                     | 9       |                                                                                                                                           | BASE TABLE |
| [public.members](public.members.md)                                     | 14      |                                                                                                                                           | BASE TABLE |
| [public.spaces](public.spaces.md)                                       | 7       |                                                                                                                                           | BASE TABLE |
| [public.space_members](public.space_members.md)                         | 4       |                                                                                                                                           | BASE TABLE |
| [public.web_sessions](public.web_sessions.md)                           | 8       |                                                                                                                                           | BASE TABLE |
| [public.kernel_credentials](public.kernel_credentials.md)               | 10      |                                                                                                                                           | BASE TABLE |
| [public.kernel_instances](public.kernel_instances.md)                   | 13      |                                                                                                                                           | BASE TABLE |
| [public.sessions](public.sessions.md)                                   | 21      |                                                                                                                                           | BASE TABLE |
| [public.session_events](public.session_events.md)                       | 6       |                                                                                                                                           | BASE TABLE |
| [public.instruction_texts](public.instruction_texts.md)                 | 6       |                                                                                                                                           | BASE TABLE |
| [public.approvals](public.approvals.md)                                 | 15      |                                                                                                                                           | BASE TABLE |
| [public.audit_events](public.audit_events.md)                           | 10      |                                                                                                                                           | BASE TABLE |
| [public.model_catalog](public.model_catalog.md)                         | 8       |                                                                                                                                           | BASE TABLE |
| [public.tool_writes](public.tool_writes.md)                             | 9       |                                                                                                                                           | BASE TABLE |
| [public.entity_handles](public.entity_handles.md)                       | 6       |                                                                                                                                           | BASE TABLE |
| [public.handle_key_fingerprints](public.handle_key_fingerprints.md)     | 3       |                                                                                                                                           | BASE TABLE |
| [public.model_usage](public.model_usage.md)                             | 10      |                                                                                                                                           | BASE TABLE |
| [public.space_grants](public.space_grants.md)                           | 17      | 跨空间临时授权（规格 017）：申请 → 目标空间负责人审批 → 限时生效 → 到期失效                                                                                              | BASE TABLE |
| [public.break_glass](public.break_glass.md)                             | 16      | 紧急访问（规格 017）：限时把本会话读操作的数据范围由 own 提升为 space，结束后由审计员审查整个会话                                                                                  | BASE TABLE |
| [public.audit_checkpoints](public.audit_checkpoints.md)                 | 16      | 审计签名检查点（规格 018）：每租户每个截止时间一条，Ed25519 签名的规范 JSON，只追加                                                                                        | BASE TABLE |
| [public.audit_checkpoint_leaves](public.audit_checkpoint_leaves.md)     | 8       | 检查点叶子（规格 018）：每个会话在一期内新增的一段 (from, to]；会话被清理后保留，只追加                                                                                       | BASE TABLE |
| [public.audit_break_acks](public.audit_break_acks.md)                   | 19      | 断点确认（规格 018）：数据库所有者以 pnpm audit:ack 登记，只追加；应用与 archiver 只读                                                                                | BASE TABLE |
| [public.audit_archive_receipts](public.audit_archive_receipts.md)       | 11      | 归档回执（规格 018）：每个检查点每部分一条（归档类确认后的重发另起 attempt），只追加                                                                                          | BASE TABLE |
| [public.tenant_data_keys](public.tenant_data_keys.md)                   | 12      | 租户数据密钥（规格 020，ADR-0025）：columns 系列以 guling-tenant-<id> 包装，handles 系列以 guling-handles-<id> 包装；只经 dek_insert 创建                             | BASE TABLE |
| [public.tenant_data_key_wraps](public.tenant_data_key_wraps.md)         | 6       | 重新包装的历史（规格 020 M10）：退役旧 KEK 版本之前可据此恢复；只由 ops_dek_rewrap 写入，只追加                                                                            | BASE TABLE |
| [public.presets](public.presets.md)                                     | 12      |                                                                                                                                           | BASE TABLE |
| [public.preset_revisions](public.preset_revisions.md)                   | 18      |                                                                                                                                           | BASE TABLE |
| [public.preset_drafts](public.preset_drafts.md)                         | 22      |                                                                                                                                           | BASE TABLE |
| [public.plugins](public.plugins.md)                                     | 12      |                                                                                                                                           | BASE TABLE |
| [public.plugin_versions](public.plugin_versions.md)                     | 13      |                                                                                                                                           | BASE TABLE |
| [public.plugin_drafts](public.plugin_drafts.md)                         | 18      |                                                                                                                                           | BASE TABLE |
| [public.plugin_runner_assignments](public.plugin_runner_assignments.md) | 14      |                                                                                                                                           | BASE TABLE |

## Stored procedures and functions

| Name                                     | ReturnType       | Arguments                                                                                                                      | Type     |
| ---------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------- |
| public.vector_in                         | vector           | cstring, oid, integer                                                                                                          | FUNCTION |
| public.vector_out                        | cstring          | vector                                                                                                                         | FUNCTION |
| public.vector_typmod_in                  | int4             | cstring[]                                                                                                                      | FUNCTION |
| public.vector_recv                       | vector           | internal, oid, integer                                                                                                         | FUNCTION |
| public.vector_send                       | bytea            | vector                                                                                                                         | FUNCTION |
| public.l2_distance                       | float8           | vector, vector                                                                                                                 | FUNCTION |
| public.inner_product                     | float8           | vector, vector                                                                                                                 | FUNCTION |
| public.cosine_distance                   | float8           | vector, vector                                                                                                                 | FUNCTION |
| public.l1_distance                       | float8           | vector, vector                                                                                                                 | FUNCTION |
| public.vector_dims                       | int4             | vector                                                                                                                         | FUNCTION |
| public.vector_norm                       | float8           | vector                                                                                                                         | FUNCTION |
| public.l2_normalize                      | vector           | vector                                                                                                                         | FUNCTION |
| public.binary_quantize                   | bit              | vector                                                                                                                         | FUNCTION |
| public.subvector                         | vector           | vector, integer, integer                                                                                                       | FUNCTION |
| public.vector_add                        | vector           | vector, vector                                                                                                                 | FUNCTION |
| public.vector_sub                        | vector           | vector, vector                                                                                                                 | FUNCTION |
| public.vector_mul                        | vector           | vector, vector                                                                                                                 | FUNCTION |
| public.vector_concat                     | vector           | vector, vector                                                                                                                 | FUNCTION |
| public.vector_lt                         | bool             | vector, vector                                                                                                                 | FUNCTION |
| public.vector_le                         | bool             | vector, vector                                                                                                                 | FUNCTION |
| public.vector_eq                         | bool             | vector, vector                                                                                                                 | FUNCTION |
| public.vector_ne                         | bool             | vector, vector                                                                                                                 | FUNCTION |
| public.vector_ge                         | bool             | vector, vector                                                                                                                 | FUNCTION |
| public.vector_gt                         | bool             | vector, vector                                                                                                                 | FUNCTION |
| public.vector_cmp                        | int4             | vector, vector                                                                                                                 | FUNCTION |
| public.vector_l2_squared_distance        | float8           | vector, vector                                                                                                                 | FUNCTION |
| public.vector_negative_inner_product     | float8           | vector, vector                                                                                                                 | FUNCTION |
| public.vector_spherical_distance         | float8           | vector, vector                                                                                                                 | FUNCTION |
| public.vector_accum                      | _float8          | double precision[], vector                                                                                                     | FUNCTION |
| public.vector_avg                        | vector           | double precision[]                                                                                                             | FUNCTION |
| public.vector_combine                    | _float8          | double precision[], double precision[]                                                                                         | FUNCTION |
| public.avg                               | vector           | vector                                                                                                                         | a        |
| public.sum                               | vector           | vector                                                                                                                         | a        |
| public.vector                            | vector           | vector, integer, boolean                                                                                                       | FUNCTION |
| public.array_to_vector                   | vector           | integer[], integer, boolean                                                                                                    | FUNCTION |
| public.array_to_vector                   | vector           | real[], integer, boolean                                                                                                       | FUNCTION |
| public.array_to_vector                   | vector           | double precision[], integer, boolean                                                                                           | FUNCTION |
| public.array_to_vector                   | vector           | numeric[], integer, boolean                                                                                                    | FUNCTION |
| public.vector_to_float4                  | _float4          | vector, integer, boolean                                                                                                       | FUNCTION |
| public.ivfflathandler                    | index_am_handler | internal                                                                                                                       | FUNCTION |
| public.hnswhandler                       | index_am_handler | internal                                                                                                                       | FUNCTION |
| public.ivfflat_halfvec_support           | internal         | internal                                                                                                                       | FUNCTION |
| public.ivfflat_bit_support               | internal         | internal                                                                                                                       | FUNCTION |
| public.hnsw_halfvec_support              | internal         | internal                                                                                                                       | FUNCTION |
| public.hnsw_bit_support                  | internal         | internal                                                                                                                       | FUNCTION |
| public.hnsw_sparsevec_support            | internal         | internal                                                                                                                       | FUNCTION |
| public.halfvec_in                        | halfvec          | cstring, oid, integer                                                                                                          | FUNCTION |
| public.halfvec_out                       | cstring          | halfvec                                                                                                                        | FUNCTION |
| public.halfvec_typmod_in                 | int4             | cstring[]                                                                                                                      | FUNCTION |
| public.halfvec_recv                      | halfvec          | internal, oid, integer                                                                                                         | FUNCTION |
| public.halfvec_send                      | bytea            | halfvec                                                                                                                        | FUNCTION |
| public.l2_distance                       | float8           | halfvec, halfvec                                                                                                               | FUNCTION |
| public.inner_product                     | float8           | halfvec, halfvec                                                                                                               | FUNCTION |
| public.cosine_distance                   | float8           | halfvec, halfvec                                                                                                               | FUNCTION |
| public.l1_distance                       | float8           | halfvec, halfvec                                                                                                               | FUNCTION |
| public.vector_dims                       | int4             | halfvec                                                                                                                        | FUNCTION |
| public.l2_norm                           | float8           | halfvec                                                                                                                        | FUNCTION |
| public.l2_normalize                      | halfvec          | halfvec                                                                                                                        | FUNCTION |
| public.binary_quantize                   | bit              | halfvec                                                                                                                        | FUNCTION |
| public.subvector                         | halfvec          | halfvec, integer, integer                                                                                                      | FUNCTION |
| public.halfvec_add                       | halfvec          | halfvec, halfvec                                                                                                               | FUNCTION |
| public.halfvec_sub                       | halfvec          | halfvec, halfvec                                                                                                               | FUNCTION |
| public.halfvec_mul                       | halfvec          | halfvec, halfvec                                                                                                               | FUNCTION |
| public.halfvec_concat                    | halfvec          | halfvec, halfvec                                                                                                               | FUNCTION |
| public.halfvec_lt                        | bool             | halfvec, halfvec                                                                                                               | FUNCTION |
| public.halfvec_le                        | bool             | halfvec, halfvec                                                                                                               | FUNCTION |
| public.halfvec_eq                        | bool             | halfvec, halfvec                                                                                                               | FUNCTION |
| public.halfvec_ne                        | bool             | halfvec, halfvec                                                                                                               | FUNCTION |
| public.halfvec_ge                        | bool             | halfvec, halfvec                                                                                                               | FUNCTION |
| public.halfvec_gt                        | bool             | halfvec, halfvec                                                                                                               | FUNCTION |
| public.halfvec_cmp                       | int4             | halfvec, halfvec                                                                                                               | FUNCTION |
| public.halfvec_l2_squared_distance       | float8           | halfvec, halfvec                                                                                                               | FUNCTION |
| public.halfvec_negative_inner_product    | float8           | halfvec, halfvec                                                                                                               | FUNCTION |
| public.halfvec_spherical_distance        | float8           | halfvec, halfvec                                                                                                               | FUNCTION |
| public.halfvec_accum                     | _float8          | double precision[], halfvec                                                                                                    | FUNCTION |
| public.halfvec_avg                       | halfvec          | double precision[]                                                                                                             | FUNCTION |
| public.halfvec_combine                   | _float8          | double precision[], double precision[]                                                                                         | FUNCTION |
| public.avg                               | halfvec          | halfvec                                                                                                                        | a        |
| public.sum                               | halfvec          | halfvec                                                                                                                        | a        |
| public.halfvec                           | halfvec          | halfvec, integer, boolean                                                                                                      | FUNCTION |
| public.halfvec_to_vector                 | vector           | halfvec, integer, boolean                                                                                                      | FUNCTION |
| public.vector_to_halfvec                 | halfvec          | vector, integer, boolean                                                                                                       | FUNCTION |
| public.array_to_halfvec                  | halfvec          | integer[], integer, boolean                                                                                                    | FUNCTION |
| public.array_to_halfvec                  | halfvec          | real[], integer, boolean                                                                                                       | FUNCTION |
| public.array_to_halfvec                  | halfvec          | double precision[], integer, boolean                                                                                           | FUNCTION |
| public.array_to_halfvec                  | halfvec          | numeric[], integer, boolean                                                                                                    | FUNCTION |
| public.halfvec_to_float4                 | _float4          | halfvec, integer, boolean                                                                                                      | FUNCTION |
| public.hamming_distance                  | float8           | bit, bit                                                                                                                       | FUNCTION |
| public.jaccard_distance                  | float8           | bit, bit                                                                                                                       | FUNCTION |
| public.sparsevec_in                      | sparsevec        | cstring, oid, integer                                                                                                          | FUNCTION |
| public.sparsevec_out                     | cstring          | sparsevec                                                                                                                      | FUNCTION |
| public.sparsevec_typmod_in               | int4             | cstring[]                                                                                                                      | FUNCTION |
| public.sparsevec_recv                    | sparsevec        | internal, oid, integer                                                                                                         | FUNCTION |
| public.sparsevec_send                    | bytea            | sparsevec                                                                                                                      | FUNCTION |
| public.l2_distance                       | float8           | sparsevec, sparsevec                                                                                                           | FUNCTION |
| public.inner_product                     | float8           | sparsevec, sparsevec                                                                                                           | FUNCTION |
| public.cosine_distance                   | float8           | sparsevec, sparsevec                                                                                                           | FUNCTION |
| public.l1_distance                       | float8           | sparsevec, sparsevec                                                                                                           | FUNCTION |
| public.l2_norm                           | float8           | sparsevec                                                                                                                      | FUNCTION |
| public.l2_normalize                      | sparsevec        | sparsevec                                                                                                                      | FUNCTION |
| public.sparsevec_lt                      | bool             | sparsevec, sparsevec                                                                                                           | FUNCTION |
| public.sparsevec_le                      | bool             | sparsevec, sparsevec                                                                                                           | FUNCTION |
| public.sparsevec_eq                      | bool             | sparsevec, sparsevec                                                                                                           | FUNCTION |
| public.sparsevec_ne                      | bool             | sparsevec, sparsevec                                                                                                           | FUNCTION |
| public.sparsevec_ge                      | bool             | sparsevec, sparsevec                                                                                                           | FUNCTION |
| public.sparsevec_gt                      | bool             | sparsevec, sparsevec                                                                                                           | FUNCTION |
| public.sparsevec_cmp                     | int4             | sparsevec, sparsevec                                                                                                           | FUNCTION |
| public.sparsevec_l2_squared_distance     | float8           | sparsevec, sparsevec                                                                                                           | FUNCTION |
| public.sparsevec_negative_inner_product  | float8           | sparsevec, sparsevec                                                                                                           | FUNCTION |
| public.sparsevec                         | sparsevec        | sparsevec, integer, boolean                                                                                                    | FUNCTION |
| public.vector_to_sparsevec               | sparsevec        | vector, integer, boolean                                                                                                       | FUNCTION |
| public.sparsevec_to_vector               | vector           | sparsevec, integer, boolean                                                                                                    | FUNCTION |
| public.halfvec_to_sparsevec              | sparsevec        | halfvec, integer, boolean                                                                                                      | FUNCTION |
| public.sparsevec_to_halfvec              | halfvec          | sparsevec, integer, boolean                                                                                                    | FUNCTION |
| public.array_to_sparsevec                | sparsevec        | integer[], integer, boolean                                                                                                    | FUNCTION |
| public.array_to_sparsevec                | sparsevec        | real[], integer, boolean                                                                                                       | FUNCTION |
| public.array_to_sparsevec                | sparsevec        | double precision[], integer, boolean                                                                                           | FUNCTION |
| public.array_to_sparsevec                | sparsevec        | numeric[], integer, boolean                                                                                                    | FUNCTION |
| public.digest                            | bytea            | text, text                                                                                                                     | FUNCTION |
| public.digest                            | bytea            | bytea, text                                                                                                                    | FUNCTION |
| public.hmac                              | bytea            | text, text, text                                                                                                               | FUNCTION |
| public.hmac                              | bytea            | bytea, bytea, text                                                                                                             | FUNCTION |
| public.crypt                             | text             | text, text                                                                                                                     | FUNCTION |
| public.gen_salt                          | text             | text                                                                                                                           | FUNCTION |
| public.gen_salt                          | text             | text, integer                                                                                                                  | FUNCTION |
| public.encrypt                           | bytea            | bytea, bytea, text                                                                                                             | FUNCTION |
| public.decrypt                           | bytea            | bytea, bytea, text                                                                                                             | FUNCTION |
| public.encrypt_iv                        | bytea            | bytea, bytea, bytea, text                                                                                                      | FUNCTION |
| public.decrypt_iv                        | bytea            | bytea, bytea, bytea, text                                                                                                      | FUNCTION |
| public.gen_random_bytes                  | bytea            | integer                                                                                                                        | FUNCTION |
| public.gen_random_uuid                   | uuid             |                                                                                                                                | FUNCTION |
| public.pgp_sym_encrypt                   | bytea            | text, text                                                                                                                     | FUNCTION |
| public.pgp_sym_encrypt_bytea             | bytea            | bytea, text                                                                                                                    | FUNCTION |
| public.pgp_sym_encrypt                   | bytea            | text, text, text                                                                                                               | FUNCTION |
| public.pgp_sym_encrypt_bytea             | bytea            | bytea, text, text                                                                                                              | FUNCTION |
| public.pgp_sym_decrypt                   | text             | bytea, text                                                                                                                    | FUNCTION |
| public.pgp_sym_decrypt_bytea             | bytea            | bytea, text                                                                                                                    | FUNCTION |
| public.pgp_sym_decrypt                   | text             | bytea, text, text                                                                                                              | FUNCTION |
| public.pgp_sym_decrypt_bytea             | bytea            | bytea, text, text                                                                                                              | FUNCTION |
| public.pgp_pub_encrypt                   | bytea            | text, bytea                                                                                                                    | FUNCTION |
| public.pgp_pub_encrypt_bytea             | bytea            | bytea, bytea                                                                                                                   | FUNCTION |
| public.pgp_pub_encrypt                   | bytea            | text, bytea, text                                                                                                              | FUNCTION |
| public.pgp_pub_encrypt_bytea             | bytea            | bytea, bytea, text                                                                                                             | FUNCTION |
| public.pgp_pub_decrypt                   | text             | bytea, bytea                                                                                                                   | FUNCTION |
| public.pgp_pub_decrypt_bytea             | bytea            | bytea, bytea                                                                                                                   | FUNCTION |
| public.pgp_pub_decrypt                   | text             | bytea, bytea, text                                                                                                             | FUNCTION |
| public.pgp_pub_decrypt_bytea             | bytea            | bytea, bytea, text                                                                                                             | FUNCTION |
| public.pgp_pub_decrypt                   | text             | bytea, bytea, text, text                                                                                                       | FUNCTION |
| public.pgp_pub_decrypt_bytea             | bytea            | bytea, bytea, text, text                                                                                                       | FUNCTION |
| public.pgp_key_id                        | text             | bytea                                                                                                                          | FUNCTION |
| public.armor                             | text             | bytea                                                                                                                          | FUNCTION |
| public.armor                             | text             | bytea, text[], text[]                                                                                                          | FUNCTION |
| public.dearmor                           | bytea            | text                                                                                                                           | FUNCTION |
| public.pgp_armor_headers                 | record           | text, OUT key text, OUT value text                                                                                             | FUNCTION |
| public.auth_login_lookup                 | record           | p_tenant_code text, p_login text                                                                                               | FUNCTION |
| public.auth_web_session                  | record           | p_token_hash text                                                                                                              | FUNCTION |
| public.auth_kernel_credential            | record           | p_credential_hash text                                                                                                         | FUNCTION |
| public.ops_live_instances                | record           |                                                                                                                                | FUNCTION |
| public.ops_sessions_to_close             | record           | p_limit integer                                                                                                                | FUNCTION |
| public.ops_approvals_to_expire           | record           | p_limit integer                                                                                                                | FUNCTION |
| public.audit_events_chain                | trigger          |                                                                                                                                | FUNCTION |
| public.audit_events_append_only          | trigger          |                                                                                                                                | FUNCTION |
| public.ops_stale_tool_writes             | record           | p_status text, p_older_than_seconds integer, p_limit integer                                                                   | FUNCTION |
| public.register_handle_key               | bool             | p_scheme smallint, p_fingerprint text                                                                                          | FUNCTION |
| public.set_tenant_egress                 | bool             | p_allowed boolean                                                                                                              | FUNCTION |
| public.members_privileged_no_sso         | trigger          |                                                                                                                                | FUNCTION |
| public.bind_member_idp                   | bool             | p_member uuid, p_issuer text, p_subject_hmac text                                                                              | FUNCTION |
| public.set_member_sso                    | record           | p_member uuid, p_enabled boolean                                                                                               | FUNCTION |
| public.valid_grant_roles                 | bool             | p_roles text[]                                                                                                                 | FUNCTION |
| public.break_glass_initiator_not_auditor | trigger          |                                                                                                                                | FUNCTION |
| public.ops_space_grants_to_expire        | record           | p_limit integer                                                                                                                | FUNCTION |
| public.break_glass_cap                   | int4             | p_config jsonb                                                                                                                 | FUNCTION |
| public.ops_break_glass_to_end            | record           | p_limit integer                                                                                                                | FUNCTION |
| public.append_only_guard                 | trigger          |                                                                                                                                | FUNCTION |
| public.audit_checkpoints_chain           | trigger          |                                                                                                                                | FUNCTION |
| public.audit_checkpoint_leaves_guard     | trigger          |                                                                                                                                | FUNCTION |
| public.audit_checkpoint_root_check       | trigger          |                                                                                                                                | FUNCTION |
| public.audit_break_acks_guard            | trigger          |                                                                                                                                | FUNCTION |
| public.audit_archive_receipts_guard      | trigger          |                                                                                                                                | FUNCTION |
| public.tenant_effective_retention        | int4             | p_days integer, p_pending integer, p_not_before timestamp with time zone                                                       | FUNCTION |
| public.audit_payload_session             | text             | p text                                                                                                                         | FUNCTION |
| public.sessions_closed_at                | trigger          |                                                                                                                                | FUNCTION |
| public.session_events_stamp              | trigger          |                                                                                                                                | FUNCTION |
| public.session_events_guard              | trigger          |                                                                                                                                | FUNCTION |
| public.audit_iso                         | text             | p timestamp with time zone                                                                                                     | FUNCTION |
| public.set_tenant_session_retention      | record           | p_days integer, p_actor uuid                                                                                                   | FUNCTION |
| public.sessions_to_purge                 | uuid             | p_limit integer                                                                                                                | FUNCTION |
| public.purge_session                     | record           | p_session uuid, p_max_lag_days integer                                                                                         | FUNCTION |
| public.ops_model_key_versions            | int4             |                                                                                                                                | FUNCTION |
| public.guling_caller                     | text             |                                                                                                                                | FUNCTION |
| public.guling_tenant                     | uuid             |                                                                                                                                | FUNCTION |
| public.tenant_data_keys_before_insert    | trigger          |                                                                                                                                | FUNCTION |
| public.tenant_data_keys_after_insert     | trigger          |                                                                                                                                | FUNCTION |
| public.tenant_data_keys_guard            | trigger          |                                                                                                                                | FUNCTION |
| public.audit_events_reserved_types       | trigger          |                                                                                                                                | FUNCTION |
| public.audit_checkpoints_v_monotonic     | trigger          |                                                                                                                                | FUNCTION |
| public.dek_insert                        | bool             | p_purpose text, p_version integer, p_alg smallint, p_wrapped text, p_kek_version integer, p_kcv bytea                          | FUNCTION |
| public.dek_reserve                       | int8             | p_purpose text, p_version integer, p_count integer                                                                             | FUNCTION |
| public.dek_mark_verified                 | bool             | p_purpose text, p_version integer, p_kek_version integer                                                                       | FUNCTION |
| public.ops_dek_rewrap                    | bool             | p_tenant uuid, p_purpose text, p_version integer, p_old text, p_new text, p_new_kek_version integer                            | FUNCTION |
| public.ops_dek_retire_current            | int4             | p_tenant uuid, p_purpose text                                                                                                  | FUNCTION |
| public.backfill_identity_state           | record           |                                                                                                                                | FUNCTION |
| public.preset_revisions_immutable        | trigger          |                                                                                                                                | FUNCTION |
| public.presets_guard                     | trigger          |                                                                                                                                | FUNCTION |
| public.preset_drafts_guard               | trigger          |                                                                                                                                | FUNCTION |
| public.sessions_preset_snapshot          | trigger          |                                                                                                                                | FUNCTION |
| public.preset_sweep_tenants              | uuid             |                                                                                                                                | FUNCTION |
| public.plugin_versions_immutable         | trigger          |                                                                                                                                | FUNCTION |
| public.plugins_guard                     | trigger          |                                                                                                                                | FUNCTION |
| public.plugin_drafts_guard               | trigger          |                                                                                                                                | FUNCTION |
| public.plugin_runner_assignments_guard   | trigger          |                                                                                                                                | FUNCTION |
| public.plugin_runner_claim               | text             | p_class text, p_candidates text[], p_plugin_id uuid, p_draft_id uuid, p_version_id uuid, p_author_id uuid, p_bundle_hash bytea | FUNCTION |
| public.plugin_sweep_tenants              | uuid             |                                                                                                                                | FUNCTION |
| public.plugin_catalog_assignments        | record           |                                                                                                                                | FUNCTION |
| public.auth_tool_context                 | record           | p_credential_hash text                                                                                                         | FUNCTION |
| public.auth_model_instance               | record           | p_instance_id text                                                                                                             | FUNCTION |
| public.plugin_runner_mark_anomalous      | bool             | p_runner_id text, p_runner_instance text                                                                                       | FUNCTION |

## Relations

![er](schema.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
