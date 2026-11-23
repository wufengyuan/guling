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

# 规格 044：数据插件运行器只在 data-run-t1 与 dsnet-t1 上，经此监听以自己的 AppRole 读取本租户的数据源凭据（同一 TLS 证书含两个 IP SAN）。
listener "tcp" {
  address         = "172.30.140.73:8200"
  tls_cert_file   = "/openbao/file/tls/server.pem"
  tls_key_file    = "/openbao/file/tls/server-key.pem"
  tls_min_version = "tls13"
}

# 原型期 P0-2：第二个演示租户的数据插件运行器（data-run-t2），用途同上。
listener "tcp" {
  address         = "172.30.150.73:8200"
  tls_cert_file   = "/openbao/file/tls/server.pem"
  tls_key_file    = "/openbao/file/tls/server-key.pem"
  tls_min_version = "tls13"
}

# 规格 027：connector-lake 只在 connsecrets 上经此监听以自己的 AppRole 读取数据湖口令（同一 TLS 证书含此 IP SAN）。OpenBao 2.4 的
# tcp 监听没有按路径限制的选项（T008 核实项，见规格 027 设计 R50）：未认证端点（sys/unseal、sys/init、sys/generate-root 等）
# 在此监听同样可达，以审计设备监控。
listener "tcp" {
  address         = "172.30.71.73:8200"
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
