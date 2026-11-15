storage "inmem" {}
listener "tcp" {
  address     = "127.0.0.1:8201"
  tls_disable = true
}
disable_mlock = false
