# Spec 019 T001: full configuration — external TLS 1.3 listener plus the in-container listener.
storage "raft" {
  path    = "/openbao/file"
  node_id = "bao-1"
}
listener "tcp" {
  address         = "172.31.243.73:8200"
  cluster_address = "172.31.243.73:8202"
  tls_cert_file   = "/openbao/file/tls/server.pem"
  tls_key_file    = "/openbao/file/tls/server-key.pem"
  tls_min_version = "tls13"
}
listener "tcp" {
  address     = "127.0.0.1:8201"
  tls_disable = true
}
api_addr     = "https://172.31.243.73:8200"
cluster_addr = "https://172.31.243.73:8202"
ui           = false
# Audit devices are declarative in OpenBao 2.4 (the API refuses `audit enable`): active from the first start.
audit "file" "file" {
  options {
    file_path     = "/openbao/logs/audit.log"
    hmac_accessor = "true"
  }
}
