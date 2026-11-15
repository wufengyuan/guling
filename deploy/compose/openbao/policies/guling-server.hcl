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
path "platform/data/archiver/legacy-audit-keys" { capabilities = ["read"] }
path "transit/keys/guling-model-token" { capabilities = ["read"] }
path "transit/keys/guling-audit-checkpoint" { capabilities = ["read"] }
path "transit/sign/guling-model-token" { capabilities = ["update"] }
path "database/static-creds/guling-app" { capabilities = ["read"] }

# Tenant KEK (step 4.3b): T001 — keys/:name has no existence check, so creation needs update; on an existing key the
# write is a no-op. Only type=aes256-gcm96, nothing else; "+" never reaches /config, /rotate or /trim, and the two exact
# read paths above win over "+" for the platform keys.
path "transit/keys/+" {
  capabilities       = ["update"]
  allowed_parameters = { "type" = ["aes256-gcm96"] }
  denied_parameters  = { "exportable" = [], "allow_plaintext_backup" = [], "deletion_allowed" = [] }
}
