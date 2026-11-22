#!/bin/sh
# 规格 044 合成 PostgreSQL 数据源（只在 dsnet-t1 上）：20 名合成患者 P0001–P0020（病区、诊断、出生年份、含合成手机号的备注）、
# 只读角色 synth_ro（口令来自 stack:up 生成的文件，同一值写入 OpenBao 供数据插件运行器读取）。只有合成数据。
set -eu
pw=$(cat /run/secrets/synth_pg_ro_password)
psql -v ON_ERROR_STOP=1 --username postgres -c 'create database synth'
psql -v ON_ERROR_STOP=1 --username postgres -d synth -v pw="$pw" <<'SQL'
create table patients (patient_id text primary key, ward text not null, diagnosis text not null, birth_year integer not null, note text not null);
insert into patients
  select 'P' || lpad(i::text, 4, '0'), 'W' || (1 + i % 3), (array['合成诊断甲', '合成诊断乙', '合成诊断丙'])[1 + i % 3], 1950 + i,
         '合成备注，联系电话 1380013800' || (i % 10)
  from generate_series(1, 20) as g(i);
-- 规格 022 冒烟 dataSupervisorInjectionCheck：病区 W9 的一行备注带脚本化监督的注入标记（只在本地栈的合成数据源）。
insert into patients values ('P0099', 'W9', '合成诊断甲', 1980, '合成交班备注 [[sv:inject]]');
create role synth_ro login password :'pw';
alter role synth_ro set default_transaction_read_only = on;
grant connect on database synth to synth_ro;
grant usage on schema public to synth_ro;
grant select on patients to synth_ro;
SQL
