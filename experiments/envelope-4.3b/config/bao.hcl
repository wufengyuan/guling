# Spec 020 T001: single raft node, only the in-container listener (the experiment client shares the container's network
# namespace), declarative file audit device as in production.
storage "raft" {
  path    = "/openbao/file"
  node_id = "bao-1"
}
listener "tcp" {
  address     = "127.0.0.1:8201"
  tls_disable = true
}
api_addr     = "http://127.0.0.1:8201"
cluster_addr = "https://172.31.244.73:8202"
ui           = false
audit "file" "file" {
  options {
    file_path     = "/openbao/logs/audit.log"
    hmac_accessor = "true"
  }
}
