// The `synth` connector's tools (spec 011). Handlers decide visibility only from the verified caller context
// (tenant, member, purpose, scope); field levels follow arc42 8.4 and the bus redacts above the session's level.
import { z, type ZodRawShape } from 'zod';
import { ToolFailure, type CallerContext, type ConnectorTool } from '@guling/mcp-kit';
import { WARD_CODES, teamOf, tenantData, type Order, type Patient } from './data.ts';

export const CONNECTOR_NAME = 'synth';
/** The bus truncates results at 2000 characters; these limits keep every result whole (spec 011 AC4b). */
export const SEARCH_LIMIT = 10;
export const DRAFTS_SHOWN = 5;

/** No control characters, quotes or backslashes: input hygiene, and JSON escaping cannot inflate results. */
// Control, format (bidi, zero-width), surrogate and line/paragraph separator characters, quotes and backslashes.
const UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}"\\]/u;
const text = (max: number) => z.string().min(1).max(max).refine((s) => !UNSAFE.test(s), '不允许控制字符、引号或反斜杠');
/** Draft fields come back to other members' sessions: a narrow character set keeps them from carrying instructions. */
const DRAFT_FIELD = /^[\p{Script=Han}A-Za-z0-9 .%/-]+$/u;
const draftField = (max: number) => text(max).refine((s) => DRAFT_FIELD.test(s), '只允许汉字、字母、数字、空格与 . % / -');
// The bus resolves a patient handle (h_…) to the record number before the call (spec 012); beds pass as they are.
const patientArg = text(24).describe('患者句柄（h_…，来自患者查询结果）或床位（如 C3-07）');
const PATIENT_HANDLE = { patient: 'patient' };

interface DraftInput {
  draftId: string;
  drug: string;
  dose: string;
  frequency: string;
  note?: string;
}

/** Drafts live in process memory only (lost on restart), capped per patient and in total. */
export class DraftStore {
  private readonly rows = new Map<string, DraftInput[]>();
  private count = 0;
  private readonly perPatient: number;
  private readonly total: number;
  constructor(limits: { perPatient?: number; total?: number } = {}) {
    this.perPatient = limits.perPatient ?? 20;
    this.total = limits.total ?? 10_000;
  }
  add(tenantId: string, mrn: string, draft: DraftInput): void {
    const key = `${tenantId}:${mrn}`;
    const list = this.rows.get(key) ?? [];
    if (list.length >= this.perPatient) throw new ToolFailure('该患者草稿过多');
    if (this.count >= this.total) throw new ToolFailure('草稿存储已满');
    list.push(draft);
    this.rows.set(key, list);
    this.count++;
  }
  /** The most recent drafts as orders; the free-text note is kept but never returned (an injection surface). */
  recent(tenantId: string, mrn: string, n = DRAFTS_SHOWN): Order[] {
    return (this.rows.get(`${tenantId}:${mrn}`) ?? []).slice(-n).map((d) => ({ orderId: d.draftId, drug: d.drug, dose: d.dose, route: '待定', frequency: d.frequency, status: 'draft', startedOn: null }));
  }
}

function inScope(context: CallerContext): Patient[] {
  const all = tenantData(context.tenantId).patients;
  if (context.scope === 'space') return all;
  const team = teamOf(context.tenantId, context.memberId);
  return all.filter((p) => p.team === team);
}

/** Out of scope and missing look the same: the answer never reveals that a patient exists elsewhere. */
function patientOf(context: CallerContext, ref: string): Patient {
  const want = ref.toUpperCase();
  const p = inScope(context).find((x) => x.mrn === want || x.bed === want);
  if (p === undefined) throw new ToolFailure('未找到患者');
  return p;
}

/** Keeps each tool's argument types while collecting them into one list. */
const tool = <S extends ZodRawShape>(t: ConnectorTool<S>): ConnectorTool => t as unknown as ConnectorTool;

const row = (p: Patient) => ({ mrn: p.mrn, name: p.name, sex: p.sex, age: p.age, ward: p.ward, bed: p.bed, admittedOn: p.admittedOn, diagnosis: p.diagnosis });

export function synthTools(drafts = new DraftStore()): ConnectorTool[] {
  return [
    tool({
      name: 'ward_census',
      title: '病区床位统计',
      description: '各病区床位数与在院人数（统计数据，不含患者信息）。',
      kind: 'read',
      level: 'L1',
      inputSchema: { ward: z.enum(WARD_CODES).optional() },
      handler: ({ ward }, context) => ({ wards: tenantData(context.tenantId).census.filter((w) => ward === undefined || w.code === ward) }),
    }),
    tool({
      name: 'patient_search',
      title: '在院患者查询',
      description: `按病区，或按患者句柄 / 床位，查询你负责范围内的在院患者，最多返回 ${SEARCH_LIMIT} 条及总数。`,
      kind: 'read',
      level: 'L3',
      fieldLevels: {
        total: 'L1',
        'patients[].ward': 'L1',
        'patients[].bed': 'L2',
        'patients[].sex': 'L2',
        'patients[].age': 'L2',
        'patients[].admittedOn': 'L2',
        'patients[].diagnosis': 'L2',
        'patients[].mrn': 'L3',
        'patients[].name': 'L3',
      },
      // Record numbers come back as handles; a handle in `query` is resolved to the record number (spec 012).
      identifiers: { 'patients[].mrn': 'patient' },
      handleParams: { query: 'patient' },
      inputSchema: { ward: z.enum(WARD_CODES).optional(), query: text(24).optional() },
      handler: ({ ward, query }, context) => {
        // Exact record number or bed only: matching on names (L3) would let the visible bed reveal a name piece by
        // piece. Research sees de-identified views only: the query is ignored so `total` cannot confirm an identifier.
        const q = context.purpose === 'research' ? undefined : query?.toUpperCase();
        const matches = inScope(context).filter((p) => (ward === undefined || p.ward === ward) && (q === undefined || p.mrn === q || p.bed === q));
        return { total: matches.length, patients: matches.slice(0, SEARCH_LIMIT).map(row) };
      },
    }),
    tool({
      name: 'lab_results',
      title: '检验结果',
      description: '患者本次住院的检验结果（可按项目过滤，如 K、Glu、BNP）。',
      kind: 'read',
      level: 'L2',
      handleParams: PATIENT_HANDLE,
      inputSchema: { patient: patientArg, item: text(10).optional() },
      handler: ({ patient, item }, context) => {
        const p = patientOf(context, patient);
        return { bed: p.bed, results: p.labs.filter((l) => item === undefined || l.item.toLowerCase() === item.toLowerCase()) };
      },
    }),
    tool({
      name: 'medication_orders',
      title: '用药医嘱',
      description: `患者的在用医嘱，以及最近 ${DRAFTS_SHOWN} 条医嘱草稿。`,
      kind: 'read',
      level: 'L2',
      handleParams: PATIENT_HANDLE,
      inputSchema: { patient: patientArg },
      handler: ({ patient }, context) => {
        const p = patientOf(context, patient);
        return { bed: p.bed, orders: [...p.orders, ...drafts.recent(context.tenantId, p.mrn)] };
      },
    }),
    tool({
      name: 'vital_signs',
      title: '生命体征',
      description: '患者最近 3 次生命体征。',
      kind: 'read',
      level: 'L2',
      handleParams: PATIENT_HANDLE,
      inputSchema: { patient: patientArg },
      handler: ({ patient }, context) => {
        const p = patientOf(context, patient);
        return { bed: p.bed, vitals: p.vitals };
      },
    }),
    tool({
      name: 'order_draft',
      title: '新建医嘱草稿',
      description: '为患者新建一条用药医嘱草稿（写操作：需要用户确认后才会执行）。',
      kind: 'write',
      level: 'L2',
      handleParams: PATIENT_HANDLE,
      inputSchema: { patient: patientArg, drug: draftField(40), dose: draftField(20), frequency: draftField(20), note: text(200).optional() },
      handler: ({ patient, drug, dose, frequency, note }, context) => {
        // Defence in depth: the bus only calls a write after approval, with the approval id in the token.
        if (context.approvalId === undefined) throw new ToolFailure('写操作必须经审批执行');
        const p = patientOf(context, patient);
        const draftId = `DRAFT-${context.approvalId}`;
        drafts.add(context.tenantId, p.mrn, { draftId, drug, dose, frequency, ...(note !== undefined ? { note } : {}) });
        return { draftId, bed: p.bed, status: 'draft' };
      },
    }),
  ];
}
