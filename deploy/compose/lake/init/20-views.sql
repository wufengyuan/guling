-- 服务视图（规格 027 设计"合成目录"）：每个数据集一个 schema svc_<数据集>，从标准区按 dataset 过滤建立；列名与
-- apps/connectors/data-lake/catalog/synthetic.json 一致。视图属主为所有者，分级角色只得到列级 SELECT（30-roles.sh）。
do $$
declare
  ds text;
begin
  foreach ds in array array['demo1', 'demo2'] loop
    execute format('create schema %I', 'svc_' || ds);
    execute format('revoke all on schema %I from public', 'svc_' || ds);
    execute format('create view %I.icd_dictionary as select code, title, chapter from ref.icd', 'svc_' || ds);
    execute format($v$create view %I.deid_encounters as
      select p.pid, e.ward, date_trunc('month', e.admitted_on)::date as adm_month,
             case when 2026 - p.birth_year < 40 then '18-39' when 2026 - p.birth_year < 60 then '40-59' when 2026 - p.birth_year < 80 then '60-79' else '80+' end as age_band,
             p.sex, e.dx_group, (e.discharged_on - e.admitted_on) as los_days
        from std.encounter e join std.patient p on p.patient_key = e.patient_key
       where e.dataset = %L$v$, 'svc_' || ds, ds);
    execute format($v$create view %I.encounters as
      select p.patient_key, e.encounter_key, p.name, p.sex,
             case when 2026 - p.birth_year < 40 then '18-39' when 2026 - p.birth_year < 60 then '40-59' when 2026 - p.birth_year < 80 then '60-79' else '80+' end as age_band,
             e.ward, e.admitted_on, (e.discharged_on - e.admitted_on) as los_days, e.dx_code, e.dx_group, p.special_flag, p.care_team
        from std.encounter e join std.patient p on p.patient_key = e.patient_key
       where e.dataset = %L$v$, 'svc_' || ds, ds);
    execute format($v$create view %I.discharge_notes as
      select n.patient_key, n.encounter_key, n.discharged_on, n.note, p.care_team
        from std.discharge_note n join std.patient p on p.patient_key = n.patient_key
       where n.dataset = %L$v$, 'svc_' || ds, ds);
  end loop;
end
$$;
