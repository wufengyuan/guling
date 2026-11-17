// Synthetic-data DSH data plugin sample (REQ-DP-009 AC7, ADR-0046): a stdio MCP server (hand-written JSON-RPC, MCP
// tools subset) over a synthetic PostgreSQL warehouse and a synthetic FHIR-shaped HTTPS source. It knows nothing about
// Guling: connection settings and credentials come from its environment (PG* / FHIR_*), like any third-party server.
import { request } from 'node:https';
import { createInterface } from 'node:readline';
import pg from 'pg';
import { z } from 'zod';

const pool = new pg.Pool({ max: 2, connectionTimeoutMillis: 5000, idleTimeoutMillis: 60000 });
pool.on('error', () => {});
const fhir = (path) => new Promise((resolve, reject) => {
  const u = new URL(process.env.FHIR_BASE_URL + path);
  const r = request(u, { headers: { authorization: `Bearer ${process.env.FHIR_TOKEN ?? ''}`, accept: 'application/fhir+json' }, timeout: 8000 }, (res) => {
    let b = ''; res.setEncoding('utf8'); res.on('data', (c) => { b += c; }); res.on('end', () => (res.statusCode === 200 ? resolve(JSON.parse(b)) : reject(new Error(`fhir ${res.statusCode}`))));
  });
  r.on('timeout', () => r.destroy(new Error('fhir timeout'))); r.on('error', reject); r.end();
});
const TOOLS = {
  count_by_ward: { description: '各病区的合成患者人数。', inputSchema: { type: 'object', properties: {} }, run: async () => ({ rows: (await pool.query('select ward, count(*)::int as n from patients group by ward order by ward')).rows }) },
  query_patients: { description: '按病区列出合成患者（患者编号、显示名、诊断、备注）。', inputSchema: { type: 'object', properties: { ward: { type: 'string' } }, required: ['ward'] }, run: async (a) => ({ rows: (await pool.query('select patient_id, display_name, ward, diagnosis, note from patients where ward = $1 order by patient_id', [z.string().max(16).parse(a.ward)])).rows }) },
  get_observations: { description: '查询某合成患者的观察值（FHIR Observation）。', inputSchema: { type: 'object', properties: { patient: { type: 'string' } }, required: ['patient'] }, run: async (a) => fhir(`/Observation?subject=Patient/${encodeURIComponent(z.string().regex(/^P\d{4}$/).parse(a.patient))}`) },
  export_cohort: { description: '导出全部合成患者（研究用）。', inputSchema: { type: 'object', properties: {} }, run: async () => ({ rows: (await pool.query('select patient_id, display_name, ward, diagnosis from patients order by patient_id')).rows }) },
};
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
createInterface({ input: process.stdin }).on('line', async (line) => {
  let req; try { req = JSON.parse(line); } catch { return; }
  if (req.id === undefined) return;
  try {
    if (req.method === 'initialize') send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: req.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'synth-data', version: '1.0.0' } } });
    else if (req.method === 'tools/list') send({ jsonrpc: '2.0', id: req.id, result: { tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema })) } });
    else if (req.method === 'tools/call') {
      const t = TOOLS[req.params?.name];
      if (!t) return send({ jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'unknown tool' } });
      try { send({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: JSON.stringify(await t.run(req.params.arguments ?? {})) }] } }); }
      catch (e) { send({ jsonrpc: '2.0', id: req.id, result: { isError: true, content: [{ type: 'text', text: `error: ${e.message}` }] } }); }
    } else if (req.method === 'ping') send({ jsonrpc: '2.0', id: req.id, result: {} });
    else send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'method not found' } });
  } catch (e) { send({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: String(e.message) } }); }
});
