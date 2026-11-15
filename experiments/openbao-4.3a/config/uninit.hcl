storage "raft" {
  path    = "/openbao/file"
  node_id = "bao-u"
}
listener "tcp" {
  address     = "127.0.0.1:8201"
  tls_disable = true
}
api_addr     = "http://127.0.0.1:8201"
cluster_addr = "https://172.31.243.74:8202"
