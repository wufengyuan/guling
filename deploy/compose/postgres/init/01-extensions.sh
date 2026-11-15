#!/bin/sh
# 新数据卷初始化（只运行一次）：扩展，以及无口令、不可登录的 guling_app 占位——迁移 0001 起的授权需要该角色存在。
# 角色属性、其余服务角色与 guling_bao 由迁移 0018 幂等创建与校正；口令只由 OpenBao 静态角色设置与轮换（规格 019）。
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<SQL
CREATE ROLE guling_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
SQL
