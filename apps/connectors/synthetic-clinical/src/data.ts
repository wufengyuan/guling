// Deterministic synthetic clinical data (spec 011 AC2). Everything derives from the tenant id and fixed word lists:
// no real names, no ID card / phone / address, no clock. Same tenant → same data; other tenants → other patients.
import { createHash } from 'node:crypto';

export const WARDS = [
  { code: 'C3', name: '心内科三病区' },
  { code: 'R2', name: '呼吸科二病区' },
  { code: 'E5', name: '内分泌科五病区' },
] as const;
export type WardCode = (typeof WARDS)[number]['code'];
export const WARD_CODES = WARDS.map((w) => w.code) as [WardCode, ...WardCode[]];
export const BEDS_PER_WARD = 12;
export const TEAMS = 3;

export interface Lab {
  item: string;
  value: number;
  unit: string;
  range: string;
  flag: 'H' | 'L' | '';
  takenAt: string;
}
export interface Order {
  orderId: string;
  drug: string;
  dose: string;
  route: string;
  frequency: string;
  status: 'active' | 'draft';
  startedOn: string | null;
}
export interface Vital {
  takenAt: string;
  temperature: number;
  heartRate: number;
  bloodPressure: string;
  spo2: number;
}
export interface Patient {
  mrn: string;
  name: string;
  sex: '男' | '女';
  age: number;
  ward: WardCode;
  bed: string;
  admittedOn: string;
  diagnosis: string;
  /** Care team 0–2: decides the `own` data scope. */
  team: number;
  labs: Lab[];
  orders: Order[];
  vitals: Vital[];
}
export interface TenantData {
  census: { code: WardCode; name: string; beds: number; occupied: number }[];
  patients: Patient[];
}

const STEMS = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸'];
// No L3 special conditions (infectious, mental, reproductive health; arc42 8.4).
const DIAGNOSES: Record<WardCode, string[]> = {
  C3: ['慢性心力衰竭急性加重', '心房颤动', '不稳定型心绞痛', '高血压病 3 级', '急性非 ST 段抬高型心肌梗死'],
  R2: ['社区获得性肺炎', '慢性阻塞性肺疾病急性加重', '支气管哮喘急性发作', '支气管扩张伴感染'],
  E5: ['2 型糖尿病', '糖尿病酮症', '甲状腺功能亢进症', '低钾血症'],
};
interface LabSpec {
  item: string;
  unit: string;
  low: number;
  high: number;
  digits: number;
}
const LAB: Record<string, LabSpec> = {
  K: { item: 'K', unit: 'mmol/L', low: 3.5, high: 5.3, digits: 1 },
  Na: { item: 'Na', unit: 'mmol/L', low: 137, high: 147, digits: 0 },
  Glu: { item: 'Glu', unit: 'mmol/L', low: 3.9, high: 6.1, digits: 1 },
  Cr: { item: 'Cr', unit: 'μmol/L', low: 57, high: 111, digits: 0 },
  BNP: { item: 'BNP', unit: 'pg/mL', low: 0, high: 100, digits: 0 },
  cTnI: { item: 'cTnI', unit: 'ng/mL', low: 0, high: 0.04, digits: 2 },
  HbA1c: { item: 'HbA1c', unit: '%', low: 4, high: 6, digits: 1 },
  WBC: { item: 'WBC', unit: '10^9/L', low: 3.5, high: 9.5, digits: 1 },
  CRP: { item: 'CRP', unit: 'mg/L', low: 0, high: 10, digits: 1 },
};
const PANELS: Record<WardCode, string[]> = {
  C3: ['K', 'Na', 'Cr', 'BNP', 'cTnI', 'Glu'],
  R2: ['WBC', 'CRP', 'K', 'Na', 'Cr', 'Glu'],
  E5: ['Glu', 'HbA1c', 'K', 'Na', 'Cr', 'CRP'],
};
const DRUGS: Record<WardCode, [string, string, string, string][]> = {
  C3: [['呋塞米片', '20 mg', '口服', 'qd'], ['美托洛尔缓释片', '47.5 mg', '口服', 'qd'], ['阿司匹林肠溶片', '100 mg', '口服', 'qd'], ['阿托伐他汀钙片', '20 mg', '口服', 'qn'], ['低分子肝素钠注射液', '4000 IU', '皮下注射', 'q12h']],
  R2: [['头孢曲松钠', '2 g', '静脉滴注', 'qd'], ['布地奈德混悬液', '1 mg', '雾化吸入', 'bid'], ['氨溴索注射液', '30 mg', '静脉注射', 'bid'], ['莫西沙星片', '0.4 g', '口服', 'qd']],
  E5: [['二甲双胍片', '0.5 g', '口服', 'tid'], ['门冬胰岛素注射液', '6 U', '皮下注射', 'tid'], ['甘精胰岛素注射液', '12 U', '皮下注射', 'qn'], ['甲巯咪唑片', '10 mg', '口服', 'tid'], ['氯化钾缓释片', '1 g', '口服', 'tid']],
};
const BASE_DATE = Date.UTC(2026, 0, 1);
const DAY = 86_400_000;

/** mulberry32: small, fast, good enough for test data. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const seedOf = (text: string) => createHash('sha256').update(text).digest().readUInt32BE(0);
const pad = (n: number, width: number) => String(n).padStart(width, '0');
const isoDate = (offsetDays: number) => new Date(BASE_DATE + offsetDays * DAY).toISOString().slice(0, 10);
const isoTime = (offsetMinutes: number) => new Date(BASE_DATE + offsetMinutes * 60_000).toISOString().slice(0, 16).replace('T', ' ');

/** Care team of a member: a hash, so every member of every tenant gets one without any configuration. */
export function teamOf(tenantId: string, memberId: string): number {
  return createHash('sha256').update(`${tenantId}:${memberId}`).digest()[0]! % TEAMS;
}

/** Pure: the whole synthetic hospital of one tenant. */
export function generate(tenantId: string): TenantData {
  const rnd = prng(seedOf(`synthetic-clinical:v1:${tenantId}`));
  const int = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));
  const pick = <T>(list: readonly T[]) => list[Math.floor(rnd() * list.length)]!;
  const shuffle = <T>(list: readonly T[]): T[] => {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i--) {
      const j = int(0, i);
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  };
  const usedMrns = new Set<string>();
  const patients: Patient[] = [];
  const census: TenantData['census'] = [];
  let serial = 0;
  for (const ward of WARDS) {
    const beds = shuffle(Array.from({ length: BEDS_PER_WARD }, (_, i) => i + 1));
    const occupied = beds.slice(0, int(8, 11)).toSorted((a, b) => a - b);
    census.push({ code: ward.code, name: ward.name, beds: BEDS_PER_WARD, occupied: occupied.length });
    for (const bedNo of occupied) {
      let mrn: string;
      do mrn = `SYN${pad(int(0, 99_999_999), 8)}`;
      while (usedMrns.has(mrn));
      usedMrns.add(mrn);
      const admitted = int(0, 20);
      const panel = PANELS[ward.code].slice(0, int(4, 6));
      const labs = panel.map((code, k): Lab => {
        const s = LAB[code]!;
        const span = s.high - s.low || 1;
        const value = Number((s.low + (rnd() * 1.4 - 0.2) * span).toFixed(s.digits));
        return { item: s.item, value, unit: s.unit, range: `${s.low}-${s.high}`, flag: value > s.high ? 'H' : value < s.low ? 'L' : '', takenAt: isoTime((admitted + 1) * 1440 + 360 + k * 5) };
      });
      const drugs = shuffle(DRUGS[ward.code]).slice(0, int(2, 4));
      const orders = drugs.map(([drug, dose, route, frequency], k): Order => ({ orderId: `ORD-${pad(serial, 4)}-${k + 1}`, drug, dose, route, frequency, status: 'active', startedOn: isoDate(admitted) }));
      const vitals = [0, 1, 2].map((k): Vital => ({
        takenAt: isoTime((admitted + 1) * 1440 + k * 480),
        temperature: Number((36.2 + rnd() * 2).toFixed(1)),
        heartRate: int(58, 118),
        bloodPressure: `${int(98, 168)}/${int(56, 98)}`,
        spo2: int(88, 99),
      }));
      patients.push({
        mrn,
        name: `测试${STEMS[serial % STEMS.length]}${pad((serial % 99) + 1, 2)}`,
        sex: pick(['男', '女'] as const),
        age: int(18, 90),
        ward: ward.code,
        bed: `${ward.code}-${pad(bedNo, 2)}`,
        admittedOn: isoDate(admitted),
        diagnosis: pick(DIAGNOSES[ward.code]),
        team: serial % TEAMS,
        labs,
        orders,
        vitals,
      });
      serial++;
    }
  }
  return { census, patients };
}

const cache = new Map<string, TenantData>();
const CACHE_LIMIT = 1000;

/** Cached per tenant (pure computation, so the cache may be dropped at any time). */
export function tenantData(tenantId: string): TenantData {
  let data = cache.get(tenantId);
  if (data === undefined) {
    if (cache.size >= CACHE_LIMIT) cache.clear();
    data = generate(tenantId);
    cache.set(tenantId, data);
  }
  return data;
}
