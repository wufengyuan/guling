storage "inmem" {}
listener "tcp" {
  address     = "127.0.0.1:8201"
  tls_disable = true
}
seal "pkcs11" {
  lib         = "/nonexistent/libsofthsm2.so"
  slot        = "0"
  pin         = "synthetic"
  key_label   = "guling"
}
