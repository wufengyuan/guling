# sm 策略集（规格 021 AC12）：crypto:switch-sm 的 OpenBao 阶段与 GULING_CRYPTO=sm 的新数据卷应用。相对 intl 策略集只做删减：
# 收回 transit/sign/guling-model-token 与租户 KEK 的 datakey、hmac；保留 Transit 公钥读取与 decrypt（alg = 1 的 DEK 仍须解包）。
# 由 tools/stack 的测试核对"只做删减"（openbao-policies.test.ts）。
# guling-server（规格 019 AC3）
# Common to the four service policies only (never guling-ops): token self-service, and explicit denials.
path "auth/token/renew-self" { capabilities = ["update"] }
path "auth/token/lookup-self" { capabilities = ["read"] }
path "sys/*" { capabilities = ["deny"] }
path "auth/approle/*" { capabilities = ["deny"] }
path "auth/token/create*" { capabilities = ["deny"] }
path "auth/token/revoke*" { capabilities = ["deny"] }
path "auth/token/roles/*" { capabilities = ["deny"] }
path "auth/token/accessors*" { capabilities = ["deny"] }
path "auth/token/lookup" { capabilities = ["deny"] }
path "auth/token/lookup-accessor" { capabilities = ["deny"] }
path "platform/destroy/*" { capabilities = ["deny"] }
path "platform/delete/*" { capabilities = ["deny"] }
path "platform/metadata/*" { capabilities = ["deny"] }
path "platform/undelete/*" { capabilities = ["deny"] }
path "platform/config" { capabilities = ["deny"] }
path "kv/destroy/*" { capabilities = ["deny"] }
path "kv/delete/*" { capabilities = ["deny"] }
path "kv/metadata/*" { capabilities = ["deny"] }
path "kv/undelete/*" { capabilities = ["deny"] }
path "kv/config" { capabilities = ["deny"] }
path "transit/keys/+/config" { capabilities = ["deny"] }
path "transit/keys/+/trim" { capabilities = ["deny"] }
path "transit/keys/+/rotate" { capabilities = ["deny"] }
path "transit/keys/+/import" { capabilities = ["deny"] }
path "transit/keys/+/import_version" { capabilities = ["deny"] }
path "transit/backup/*" { capabilities = ["deny"] }
path "transit/restore/*" { capabilities = ["deny"] }
path "transit/restore" { capabilities = ["deny"] }
path "transit/export/*" { capabilities = ["deny"] }
path "transit/wrapping_key" { capabilities = ["deny"] }
path "database/rotate-*" { capabilities = ["deny"] }
path "database/config/*" { capabilities = ["deny"] }
path "database/static-roles/*" { capabilities = ["deny"] }
path "database/roles/*" { capabilities = ["deny"] }
path "database/creds/*" { capabilities = ["deny"] }

path "platform/data/server/*" { capabilities = ["read"] }
# Spec 044 AC4: data source credential references — metadata only (exists or not); never kv/data/guling/data-sources.
path "kv/metadata/guling/data-sources/*" { capabilities = ["read"] }
# 原型期 P0-2（规格 044 修订 2026-11-23）：租户管理员在控制台只写写入数据源凭据——只能新建 / 更新版本（不能读、删、列值），
# 引用名只经元数据 LIST（不含值）。server 以调用者所在租户拼接路径。
path "kv/data/guling/data-sources/+/+" { capabilities = ["create", "update"] }
path "kv/metadata/guling/data-sources/+" { capabilities = ["list"] }
# 规格 054（原型期）：租户管理员在"设置 › 模型"中添加的提供商密钥——只写（新建 / 更新版本）与删除整条（元数据），不能读；
# 只限 tp- 前缀（不能改写运维以 secrets:model-key 写入的其他模型密钥）。server 以调用者所在租户拼接路径。
path "kv/data/guling/+/models/tp-*" { capabilities = ["create", "update"] }
path "kv/metadata/guling/+/models/tp-*" { capabilities = ["delete"] }
path "platform/data/archiver/legacy-audit-keys" { capabilities = ["read"] }
path "transit/keys/guling-model-token" { capabilities = ["read"] }
path "transit/keys/guling-audit-checkpoint" { capabilities = ["read"] }
path "database/static-creds/guling-app" { capabilities = ["read"] }

# Tenant KEKs (spec 020, T001 O7/O8): creation of guling-tenant-<id> and guling-handles-<id> and metadata reads stay on
# "+" — a single segment never reaches /rotate, /config or /trim. A "transit/keys/guling-*-*" glob must never appear here:
# with update it outranks the common /rotate deny (measured: rotation allowed), with read only it shadows "+" creation.
path "transit/keys/+" {
  capabilities       = ["update", "read"]
  allowed_parameters = { "type" = ["aes256-gcm96"] }
  denied_parameters  = { "exportable" = [], "allow_plaintext_backup" = [], "deletion_allowed" = [] }
}
# Columns DEKs: create (datakey/plaintext), unwrap (decrypt) and the instruction-audit HMAC. Nothing on guling-handles-*
# (H1: the server can never unwrap a handle DEK); never encrypt, rewrap or datakey/wrapped.
path "transit/decrypt/guling-tenant-*" { capabilities = ["update"] }
# Spec 021 (sm suite, software provider): the columns KEK and the instruction HMAC key, one KV path per version, state in
# the entry data. Measured (spec 019 T001): the more specific pattern wins and capabilities do not merge, so each pattern
# names every capability the server needs. Only create + read: an existing version path is never overwritten (T001).
path "platform/data/server/kek-sm/columns/+/+" { capabilities = ["create", "read"] }
path "platform/data/server/hmac-sm/instructions/+/+" { capabilities = ["create", "read"] }
