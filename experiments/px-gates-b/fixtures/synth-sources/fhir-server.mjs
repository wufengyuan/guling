// Synthetic FHIR-shaped HTTPS data source for PX-E10 (synthetic data only). Bearer token from the per-run secret.
// /fhir/redirect answers 302 to the cloud metadata address (SSRF-by-redirect case).
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
const token = process.env.FHIR_TOKEN;
const obs = (pid, i, code, value) => ({ resource: { resourceType: 'Observation', id: `obs-${pid}-${i}`, status: 'final', code: { text: code }, subject: { reference: `Patient/${pid}` }, valueQuantity: value } });
createServer({ cert: readFileSync('/certs/fhir.crt'), key: readFileSync('/certs/fhir.key') }, (req, res) => {
  const u = new URL(req.url, 'https://fhir.synth.example');
  const send = (code, body, h = {}) => { res.writeHead(code, { 'content-type': 'application/fhir+json', ...h }); res.end(JSON.stringify(body)); };
  if (u.pathname === '/fhir/metadata') return send(200, { resourceType: 'CapabilityStatement', status: 'active', software: { name: 'pxb-synthetic-fhir' } });
  if (req.headers.authorization !== `Bearer ${token}`) return send(401, { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'login' }] });
  if (u.pathname === '/fhir/redirect') return send(302, {}, { location: 'http://169.254.169.254/latest/meta-data/' });
  if (u.pathname === '/fhir/Observation') {
    const pid = (u.searchParams.get('subject') ?? '').replace(/^Patient\//, '');
    if (!/^P\d{4}$/.test(pid)) return send(400, { resourceType: 'OperationOutcome' });
    return send(200, { resourceType: 'Bundle', type: 'searchset', entry: [obs(pid, 1, '收缩压（合成）', { value: 128, unit: 'mmHg' }), obs(pid, 2, '空腹血糖（合成）', { value: 5.6, unit: 'mmol/L' })] });
  }
  send(404, { resourceType: 'OperationOutcome' });
}).listen(8443, () => console.log('fhir synthetic up'));
