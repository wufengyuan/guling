-- 合成数据（规格 027 设计"数据湖替身"）：demo1、demo2 各约 2000 名患者、5000 次就诊（2026-01 至 2026-06），每次出院一份小结。
-- 固定种子（setseed），pnpm stack:reset 后内容相同。姓名"测试" + 天干 + 两位序号；病历号 SYN + 8 位（demo1 SYN1…，demo2 SYN2…）；
-- 就诊号 SYE + 8 位；无证件号、手机号、住址。假名 pid 为种子化随机排列中的序号（不用杂凑）。
insert into ref.icd (code, title, chapter) values
  ('I50.0', '充血性心力衰竭', '循环系统'), ('I50.1', '左心衰竭', '循环系统'), ('I50.9', '心力衰竭', '循环系统'),
  ('I20.0', '不稳定型心绞痛', '循环系统'), ('I21.9', '急性心肌梗死', '循环系统'), ('I25.1', '动脉硬化性心脏病', '循环系统'),
  ('J18.9', '肺炎', '呼吸系统'), ('J44.1', '慢性阻塞性肺病伴急性加重', '呼吸系统'), ('J44.9', '慢性阻塞性肺病', '呼吸系统'),
  ('E11.9', '2 型糖尿病', '内分泌'), ('E11.6', '2 型糖尿病伴并发症', '内分泌'),
  ('I63.9', '脑梗死', '循环系统'), ('I61.9', '脑出血', '循环系统');

do $$
declare
  ds text;
  base integer;
  groups text[] := array['心衰', '冠心病', '肺炎', '慢阻肺', '糖尿病', '脑卒中'];
  codes text[][] := array[array['I50.0', 'I50.9'], array['I20.0', 'I25.1'], array['J18.9', 'J18.9'], array['J44.1', 'J44.9'], array['E11.9', 'E11.6'], array['I63.9', 'I61.9']];
  stems text[] := array['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸'];
begin
  foreach ds in array array['demo1', 'demo2'] loop
    base := case ds when 'demo1' then 10000000 else 20000000 end;
    perform setseed(case ds when 'demo1' then 0.27 else 0.72 end);
    insert into std.patient (dataset, patient_key, pid, name, sex, birth_year, care_team, special_flag)
    select ds, 'SYN' || (base + i)::text, -i, '测试' || stems[1 + (i % 10)] || lpad((i % 100)::text, 2, '0'),
           case when random() < 0.5 then '男' else '女' end, 1940 + floor(random() * 66)::integer, i % 3, random() < 0.03
      from generate_series(1, 2000) i;
    -- The pseudonym: the rank in a seeded random permutation (never derived from the record number). The insert above
    -- holds distinct negative placeholders (unique (dataset, pid) is checked per row), replaced here by ranks 1..2000.
    update std.patient p set pid = s.rn
      from (select patient_key, row_number() over (order by random()) as rn from std.patient where dataset = ds) s
     where p.patient_key = s.patient_key;
    insert into std.encounter (dataset, encounter_key, patient_key, ward, admitted_on, discharged_on, dx_code, dx_group)
    select ds, 'SYE' || (base + j)::text, 'SYN' || (base + 1 + floor(random() * 2000)::integer)::text,
           (array['C3', 'R2', 'E5'])[1 + floor(random() * 3)::integer], adm, adm + los, codes[g][1 + floor(random() * 2)::integer], groups[g]
      from (select j, date '2026-01-01' + floor(random() * 181)::integer as adm,
                   case when random() < 0.04 then 30 + floor(random() * 60)::integer else 1 + floor(random() * 20)::integer end as los,
                   1 + floor(random() * 6)::integer as g
              from generate_series(1, 5000) j) e;
    insert into std.discharge_note (dataset, encounter_key, patient_key, discharged_on, note)
    select e.dataset, e.encounter_key, e.patient_key, e.discharged_on,
           p.name || '，' || p.sex || '，因' || e.dx_group || '于 ' || e.admitted_on || ' 入住 ' || e.ward || ' 病区，经规范治疗后病情好转，于 '
             || e.discharged_on || ' 出院。出院诊断：' || e.dx_code || '。嘱定期门诊随访（合成数据）。'
      from std.encounter e join std.patient p on p.patient_key = e.patient_key
     where e.dataset = ds;
  end loop;
end
$$;

insert into ods.raw_encounter (dataset, payload) select dataset, to_jsonb(e) from std.encounter e limit 100;
