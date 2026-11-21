// The four synthetic tools of the HTTP sample (spec 046 AC12; the same tools as `synth-data`, spec 044 AC16). Connection
// settings and credentials come from the environment (PGHOST / PGPORT / PGUSER / PGDATABASE / PGPASSWORD, FHIR_BASE_URL /
// FHIR_TOKEN). Parameters are checked against strict patterns before they are inlined (read-only queries). Synthetic only.
import { fhirGet } from './fhir.mjs';
import { pgConnect } from './pg.mjs';

const WARD = /^[A-Za-z0-9-]{1,16}$/;
const PATIENT = /^P\d{4}$/;

export const TOOLS = [
  { name: 'count_by_ward', description: '按病区统计合成患者人数。', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'list_ward_patients', description: '列出某个病区的合成患者（编号、诊断、备注）。', inputSchema: { type: 'object', properties: { ward: { type: 'string', description: '病区代码，如 W1' } }, required: ['ward'], additionalProperties: false } },
  { name: 'get_observations', description: '查询某名合成患者的观察记录（FHIR 形态）。', inputSchema: { type: 'object', properties: { patient: { type: 'string', description: '患者' } }, required: ['patient'], additionalProperties: false } },
  { name: 'export_cohort', description: '导出某个病区的合成队列（研究用途）。', inputSchema: { type: 'object', properties: { ward: { type: 'string' } }, required: ['ward'], additionalProperties: false } },
];

export class InvalidParams extends Error {}

async function withPg(fn) {
  const env = process.env;
  const db = await pgConnect({ host: env.PGHOST ?? '127.0.0.1', port: Number(env.PGPORT ?? 5432), user: env.PGUSER ?? 'synth_ro', database: env.PGDATABASE ?? 'synth', password: env.PGPASSWORD ?? '' });
  try {
    return await fn(db);
  } finally {
    db.close();
  }
}

const json = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });

/** A tool call's MCP result; throws InvalidParams for a bad tool name or argument. */
export async function callTool(name, args) {
  if (name === 'count_by_ward') {
    const { rows } = await withPg((db) => db.query('select ward, count(*)::int as count from patients group by ward order by ward'));
    return json({ wards: rows.map((r) => ({ ward: r.ward, count: Number(r.count) })) });
  }
  if (name === 'list_ward_patients' || name === 'export_cohort') {
    if (typeof args.ward !== 'string' || !WARD.test(args.ward)) throw new InvalidParams('bad ward');
    const cols = name === 'export_cohort' ? 'patient_id, ward, diagnosis, birth_year, note' : 'patient_id, diagnosis, note';
    const { rows } = await withPg((db) => db.query(`select ${cols} from patients where ward = '${args.ward}' order by patient_id`));
    return { content: [], structuredContent: { ward: args.ward, rows } };
  }
  if (name === 'get_observations') {
    if (typeof args.patient !== 'string' || !PATIENT.test(args.patient)) throw new InvalidParams('bad patient');
    const bundle = await fhirGet(process.env.FHIR_BASE_URL ?? 'https://127.0.0.1/fhir', `Observation?subject=Patient/${args.patient}`, { token: process.env.FHIR_TOKEN });
    return { content: [], structuredContent: bundle };
  }
  throw new InvalidParams('unknown tool');
}
