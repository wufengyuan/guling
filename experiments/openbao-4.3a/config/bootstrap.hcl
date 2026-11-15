# Spec 019 T001: first stage — only the in-container listener (the external TLS certificate does not exist yet).
storage "raft" {
  path    = "/openbao/file"
  node_id = "bao-1"
}
listener "tcp" {
  address     = "127.0.0.1:8201"
  tls_disable = true
}
api_addr     = "http://127.0.0.1:8201"
cluster_addr = "https://172.31.243.73:8202"
ui           = false
# Audit devices are declarative in OpenBao 2.4 (the API refuses `audit enable`): active from the first start.
audit "file" "file" {
  options {
    file_path     = "/openbao/logs/audit.log"
    hmac_accessor = "true"
  }
}
