# OpenBao 首次启动（规格 019 设计"OpenBao 配置"）：外部 TLS 监听的证书尚不存在时只开容器内监听，供引导初始化与签发证书。
# 存储与审计与完整配置相同（T001：审计设备只能声明式配置，从第一次启动起生效）。
storage "raft" {
  path    = "/openbao/file"
  node_id = "bao-1"
}

listener "tcp" {
  address     = "127.0.0.1:8201"
  tls_disable = true
}

api_addr     = "http://127.0.0.1:8201"
cluster_addr = "https://172.30.10.73:8202"
ui           = false

audit "file" "file" {
  options {
    file_path     = "/openbao/logs/audit.log"
    hmac_accessor = "true"
  }
}
