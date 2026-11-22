-- 合成数据湖的分区（规格 027 AC1，只含合成数据）：贴源区 ods → 标准区 std → 服务视图 svc_<数据集>（20-views.sql）。
-- 撤销 PUBLIC 的一切 schema 权限与库级 TEMP / CREATE；分级角色只经 30-roles.sh 获得本数据集服务视图的列级 SELECT。
create schema ods;
create schema std;
create schema ref;

create table ods.raw_encounter (dataset text not null, payload jsonb not null);

create table std.patient (
  dataset text not null check (dataset in ('demo1', 'demo2')),
  patient_key text primary key check (patient_key ~ '^SYN[0-9]{8}$'),
  pid integer not null,              -- 数据湖侧的假名：种子化排列中的序号（不用杂凑；规格 021 非密码用途）
  name text not null check (name like '测试%'),
  sex text not null check (sex in ('男', '女')),
  birth_year integer not null,
  care_team integer not null check (care_team between 0 and 2),
  special_flag boolean not null,
  unique (dataset, pid)
);

create table std.encounter (
  dataset text not null,
  encounter_key text primary key check (encounter_key ~ '^SYE[0-9]{8}$'),
  patient_key text not null references std.patient (patient_key),
  ward text not null check (ward in ('C3', 'R2', 'E5')),
  admitted_on date not null,
  discharged_on date not null,
  dx_code text not null,
  dx_group text not null
);

create table std.discharge_note (
  dataset text not null,
  encounter_key text primary key references std.encounter (encounter_key),
  patient_key text not null,
  discharged_on date not null,
  note text not null
);

create table ref.icd (code text primary key, title text not null, chapter text not null);

revoke all on schema public, ods, std, ref from public;
revoke temp, create on database lake from public;
