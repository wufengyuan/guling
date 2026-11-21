# sm 策略集（规格 021 AC12）：crypto:switch-sm 的 OpenBao 阶段与 GULING_CRYPTO=sm 的新数据卷应用。相对 intl 策略集只做删减：
# 与 intl 相同。
# 由 tools/stack 的测试核对"只做删减"（openbao-policies.test.ts）。
# guling-ops（规格 019 AC3）：只给运维的短期令牌（15 分钟）。不含服务策略的公共拒绝片段；没有 sys/policies、sys/mounts、
# auth/approle/role/+（角色定义）的写权限——这些只在仪式中以根令牌修改。
path "auth/token/renew-self" { capabilities = ["update"] }
path "auth/token/lookup-self" { capabilities = ["read"] }

path "transit/keys/+/rotate" { capabilities = ["update"] }
path "transit/keys/+/config" {
  capabilities       = ["update"]
  allowed_parameters = { "min_decryption_version" = [], "min_encryption_version" = [] }
  denied_parameters  = { "exportable" = [], "allow_plaintext_backup" = [], "deletion_allowed" = [] }
}
# The checkpoint key (security review L2): old checkpoints must stay verifiable forever, so only the signing floor
# (min_encryption_version) may move; min_decryption_version would hide old public keys.
path "transit/keys/guling-audit-checkpoint/config" {
  capabilities       = ["update"]
  allowed_parameters = { "min_encryption_version" = [] }
  denied_parameters  = { "min_decryption_version" = [], "exportable" = [], "allow_plaintext_backup" = [], "deletion_allowed" = [] }
}
path "transit/keys/+" { capabilities = ["read"] }
# pnpm crypto:rewrap (spec 020 M10): re-wrap DEKs under the latest KEK version; nobody else may rewrap.
path "transit/rewrap/guling-tenant-*" { capabilities = ["update"] }
path "transit/rewrap/guling-handles-*" { capabilities = ["update"] }

path "kv/data/guling/+/models/+" { capabilities = ["create", "update", "read"] }
path "kv/destroy/guling/+/models/+" { capabilities = ["update"] }
path "kv/metadata/guling/+/models/+" { capabilities = ["delete", "read"] }
# Spec 044 AC4: `pnpm secrets:data-source put | list` — data source credentials are written and listed, never read back.
path "kv/data/guling/data-sources/+/+" { capabilities = ["create", "update"] }
path "kv/metadata/guling/data-sources/+" { capabilities = ["list"] }
path "platform/data/*" { capabilities = ["create", "update", "read"] }
path "platform/destroy/*" { capabilities = ["update"] }
# The legacy audit keys and their cutover are pinned once by the root-token ceremony (security review L1): never ops.
path "platform/data/archiver/legacy-audit-keys" { capabilities = ["read"] }
path "platform/destroy/archiver/legacy-audit-keys" { capabilities = ["deny"] }
path "platform/delete/archiver/legacy-audit-keys" { capabilities = ["deny"] }
path "platform/metadata/archiver/legacy-audit-keys" { capabilities = ["deny"] }
path "platform/metadata/*" { capabilities = ["read"] }

path "database/rotate-role/*" { capabilities = ["update"] }
path "database/static-creds/*" { capabilities = ["read"] }

path "auth/approle/role/+/secret-id" { capabilities = ["update"] }
path "auth/approle/role/+/role-id" { capabilities = ["read"] }
path "auth/approle/role/+/secret-id-accessor/destroy" { capabilities = ["update"] }
path "auth/approle/role/+/secret-id-accessor/lookup" { capabilities = ["update"] }
path "auth/approle/role/+/secret-id/lookup" { capabilities = ["update"] }
path "auth/token/accessors" { capabilities = ["list", "sudo"] }
path "auth/token/lookup-accessor" { capabilities = ["update"] }
path "auth/token/revoke-accessor" { capabilities = ["update"] }

path "sys/storage/raft/snapshot" { capabilities = ["read"] }
path "pki/issue/openbao-server" { capabilities = ["update"] }
path "pki-seaweed/issue/seaweedfs" { capabilities = ["update"] }
