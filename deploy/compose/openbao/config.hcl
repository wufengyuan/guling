# OpenBao 生产形态（规格 019，ADR-0024）：集成存储 raft（卷 baodata）、外部 TLS 1.3 监听（证书由 OpenBao 自身 PKI 签发，SAN 只有
# 172.30.10.73）与只在容器内可达的引导 / 健康检查监听；无 UI。不写 disable_mlock：OpenBao 2.4 已移除 mlock（T001），宿主应关闭
# 或加密交换分区。审计设备声明式配置（卷 baoaudit，值以 HMAC 记录；不可写时请求被拒）。
storage "raft" {
  path    = "/openbao/file"
  node_id = "bao-1"
}

listener "tcp" {
  address         = "172.30.10.73:8200"
  cluster_address = "172.30.10.73:8202"
  tls_cert_file   = "/openbao/file/tls/server.pem"
  tls_key_file    = "/openbao/file/tls/server-key.pem"
  tls_min_version = "tls13"
}

listener "tcp" {
  address     = "127.0.0.1:8201"
  tls_disable = true
}

api_addr     = "https://172.30.10.73:8200"
cluster_addr = "https://172.30.10.73:8202"
ui           = false

audit "file" "file" {
  options {
    file_path     = "/openbao/logs/audit.log"
    hmac_accessor = "true"
  }
}
