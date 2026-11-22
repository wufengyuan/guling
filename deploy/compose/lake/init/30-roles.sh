#!/bin/sh
# 合成数据湖的分级只读角色（规格 027 AC1 / AC4）：每个数据集独立三个登录角色 lake_<数据集>_r{1,2,3}，口令从 /run/secrets 读取
# （仅本地 compose 的例外，只含合成数据；tools/stack/test/compose-secrets.test.ts 登记）。不授予任何角色成员关系、不安装
# dblink / postgres_fdw / file_fdw；只对本数据集 schema 授予 USAGE；列级 SELECT 与目录的期望授权逐列一致
# （apps/connectors/data-lake/test/synthetic-grants.test.ts 比对本文件与 expectedGrants）。
set -eu

psql_owner() { psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" "$@"; }

for ds in demo1 demo2; do
  for n in 1 2 3; do
    role="lake_${ds}_r${n}"
    # The password is read by psql itself (\set with a backtick command): never on a command line or in the environment.
    psql_owner -v role="$role" <<SQL
\\set pw \`cat /run/secrets/${role}\`
create role :"role" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit noreplication password :'pw';
SQL
  done
done

# Grants (explicit, per catalog revision syn-1). L1: columns ≤ L1; L2: ≤ L2 plus identifiers; L3: everything.
psql_owner <<'SQL'
do $$
declare
  ds text;
begin
  foreach ds in array array['demo1', 'demo2'] loop
    execute format('grant connect on database lake to %I, %I, %I', 'lake_' || ds || '_r1', 'lake_' || ds || '_r2', 'lake_' || ds || '_r3');
    execute format('grant usage on schema %I to %I, %I, %I', 'svc_' || ds, 'lake_' || ds || '_r1', 'lake_' || ds || '_r2', 'lake_' || ds || '_r3');
    -- icd_dictionary (reference, L0)
    execute format('grant select (code, title, chapter) on %I.icd_dictionary to %I, %I, %I', 'svc_' || ds, 'lake_' || ds || '_r1', 'lake_' || ds || '_r2', 'lake_' || ds || '_r3');
    -- deid_encounters (deidentified, L1)
    execute format('grant select (pid, ward, adm_month, age_band, sex, dx_group, los_days) on %I.deid_encounters to %I, %I, %I', 'svc_' || ds, 'lake_' || ds || '_r1', 'lake_' || ds || '_r2', 'lake_' || ds || '_r3');
    -- encounters (person): L2 columns and identifiers to r2; every column to r3; nothing to r1
    execute format('grant select (patient_key, encounter_key, sex, age_band, ward, admitted_on, los_days, dx_code, dx_group, care_team) on %I.encounters to %I', 'svc_' || ds, 'lake_' || ds || '_r2');
    execute format('grant select (patient_key, encounter_key, name, sex, age_band, ward, admitted_on, los_days, dx_code, dx_group, special_flag, care_team) on %I.encounters to %I', 'svc_' || ds, 'lake_' || ds || '_r3');
    -- discharge_notes (person)
    execute format('grant select (patient_key, encounter_key, discharged_on, care_team) on %I.discharge_notes to %I', 'svc_' || ds, 'lake_' || ds || '_r2');
    execute format('grant select (patient_key, encounter_key, discharged_on, note, care_team) on %I.discharge_notes to %I', 'svc_' || ds, 'lake_' || ds || '_r3');
  end loop;
end
$$;
SQL
