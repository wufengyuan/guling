-- 0008：规格 007 安全审查修复（M1/M2）——密钥引用改为正向固定结构，并绑定到本租户。
-- 只允许 openbao:kv/guling/<本行 tenant_id>/models/<名称>；黑名单式前缀检查不再需要。

alter table model_catalog drop constraint key_ref_is_path;
alter table model_catalog add constraint key_ref_is_tenant_path check (key_ref ~ ('^openbao:kv/guling/' || tenant_id::text || '/models/[a-z0-9-]{1,64}$'));
comment on column model_catalog.key_ref is 'L1 加密:否 密钥引用：openbao:kv/guling/<tenant_id>/models/<名称>（路径，不是密钥本身）';
