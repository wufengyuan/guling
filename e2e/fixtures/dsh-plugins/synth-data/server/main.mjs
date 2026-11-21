// Synthetic data plugin sample (spec 044 AC16): a stdio MCP server (newline-delimited JSON-RPC). Connection settings and
// credentials come from the environment (PGHOST / PGPORT / PGUSER / PGDATABASE / PGPASSWORD, FHIR_BASE_URL / FHIR_TOKEN),
// so the same package runs in a standalone DSH and in Guling's data runner. Parameters are checked against strict
// patterns before they are inlined (read-only queries). Synthetic data only.
import { createInterface } from 'node:readline';
import { fhirGet } from './fhir.mjs';
import { pgConnect } from './pg.mjs';

const WARD = /^[A-Za-z0-9-]{1,16}$/;
const PATIENT = /^P\d{4}$/;
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);

const TOOLS = [
  { name: 'count_by_ward', description: '按病区统计合成患者人数。', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'list_ward_patients', description: '列出某个病区的合成患者（编号、诊断、备注）。', inputSchema: { type: 'object', properties: { ward: { type: 'string', description: '病区代码，如 W1' } }, required: ['ward'], additionalProperties: false } },
  { name: 'get_observations', description: '查询某名合成患者的观察记录（FHIR 形态）。', inputSchema: { type: 'object', properties: { patient: { type: 'string', description: '患者' } }, required: ['patient'], additionalProperties: false } },
  { name: 'export_cohort', description: '导出某个病区的合成队列（研究用途）。', inputSchema: { type: 'object', properties: { ward: { type: 'string' } }, required: ['ward'], additionalProperties: false } },
];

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

async function call(name, args) {
  if (name === 'count_by_ward') {
    const { rows } = await withPg((db) => db.query('select ward, count(*)::int as count from patients group by ward order by ward'));
    return json({ wards: rows.map((r) => ({ ward: r.ward, count: Number(r.count) })) });
  }
  if (name === 'list_ward_patients' || name === 'export_cohort') {
    if (typeof args.ward !== 'string' || !WARD.test(args.ward)) throw Object.assign(new Error('bad ward'), { rpc: -32602 });
    const cols = name === 'export_cohort' ? 'patient_id, ward, diagnosis, birth_year, note' : 'patient_id, diagnosis, note';
    const { rows } = await withPg((db) => db.query(`select ${cols} from patients where ward = '${args.ward}' order by patient_id`));
    return { content: [], structuredContent: { ward: args.ward, rows } };
  }
  if (name === 'get_observations') {
    if (typeof args.patient !== 'string' || !PATIENT.test(args.patient)) throw Object.assign(new Error('bad patient'), { rpc: -32602 });
    const bundle = await fhirGet(process.env.FHIR_BASE_URL ?? 'https://127.0.0.1/fhir', `Observation?subject=Patient/${args.patient}`, { token: process.env.FHIR_TOKEN });
    return { content: [], structuredContent: bundle };
  }
  throw Object.assign(new Error('unknown tool'), { rpc: -32602 });
}

for await (const line of createInterface({ input: process.stdin })) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    continue;
  }
  if (msg.id === undefined) continue;
  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'guling-sample-synth-data', version: '1.0.0' } } });
  else if (msg.method === 'tools/list') send({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
  else if (msg.method === 'ping') send({ jsonrpc: '2.0', id: msg.id, result: {} });
  else if (msg.method === 'tools/call') {
    const id = msg.id;
    call(String(msg.params?.name ?? ''), msg.params?.arguments ?? {}).then(
      (result) => send({ jsonrpc: '2.0', id, result }),
      (error) => (error.rpc ? send({ jsonrpc: '2.0', id, error: { code: error.rpc, message: 'invalid params' } }) : send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'data source unavailable' }] } })),
    );
  } else send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
}
