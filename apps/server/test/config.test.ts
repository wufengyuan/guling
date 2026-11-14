import { describe, expect, it } from 'vitest';
import { validateConfig } from '../src/config.ts';

const secret = { runtimeHostSecret: 'x'.repeat(16) };

const keys = { serverSigningKey: 'pem-s', dataPlanePublicKey: 'pem-d', modelTokenKey: 'ab'.repeat(32) };
const bus = { TOOL_BUS_URL: 'http://172.30.20.30:8091/mcp', DATA_PLANE_INTERNAL_URL: 'http://172.30.10.30:8092' };

describe('REQ-APR-003 / NFR-SEC-002 启动配置守卫（规格 004 AC8、规格 010 AC7）', () => {
  it('accepts the local compose configuration', () => {
    const r = validateConfig({ NODE_ENV: 'production', COOKIE_SECURE: 'false', GULING_ALLOW_INSECURE_COOKIE: '1', GULING_ALLOW_SIM_MODEL: '1', RUNTIME_HOSTS: '0.2.2-rc.1=http://runtime-dsh:7070', ...bus }, { ...secret, ...keys });
    expect(r).toMatchObject({ ok: true, config: { toolBusUrl: bus.TOOL_BUS_URL, dataPlaneInternalUrl: bus.DATA_PLANE_INTERNAL_URL, hosts: { '0.2.2-rc.1': 'http://runtime-dsh:7070' }, approvalTimeouts: { question: 1800, write: 86400 } } });
  });

  it('requires TOOL_BUS_URL ending in /mcp, the internal URL and both keys; HITL_URL is refused', () => {
    for (const bad of ['ftp://bus/mcp', 'http://u:p@bus/mcp', 'http://bus/x', 'http://bus/mcp?a=1', 'not a url', 'http://bus']) {
      expect(validateConfig({ ...bus, TOOL_BUS_URL: bad }, keys)).toMatchObject({ ok: false });
    }
    expect(validateConfig({ DATA_PLANE_INTERNAL_URL: bus.DATA_PLANE_INTERNAL_URL }, keys)).toMatchObject({ ok: false, error: expect.stringContaining('TOOL_BUS_URL') });
    expect(validateConfig({ ...bus, DATA_PLANE_INTERNAL_URL: 'http://dp:8092/x' }, keys)).toMatchObject({ ok: false });
    expect(validateConfig(bus, {})).toMatchObject({ ok: false, error: expect.stringContaining('SERVER_SIGNING_KEY') });
    expect(validateConfig({ ...bus, HITL_URL: 'http://server:8080' }, keys)).toMatchObject({ ok: false, error: expect.stringContaining('HITL_URL') });
    expect(validateConfig({ ...bus, MODEL_GATEWAY_URL: '::' }, keys)).toMatchObject({ ok: false });
    expect(validateConfig(bus, keys)).toMatchObject({ ok: true });
    // Spec 013 AC2: the instance credential key is required and must be 32 bytes of lowercase hex.
    for (const modelTokenKey of [undefined, 'short', 'AB'.repeat(32)]) expect(validateConfig(bus, { ...keys, modelTokenKey })).toMatchObject({ ok: false, error: expect.stringContaining('MODEL_TOKEN_KEY') });
  });

  it('refuses approval timeouts outside 60 s – 7 days', () => {
    expect(validateConfig({ ...bus, APPROVAL_TIMEOUT_QUESTION: '59' }, keys)).toMatchObject({ ok: false });
    expect(validateConfig({ ...bus, APPROVAL_TIMEOUT_WRITE: '604801' }, keys)).toMatchObject({ ok: false });
    expect(validateConfig({ ...bus, APPROVAL_TIMEOUT_QUESTION: 'abc' }, keys)).toMatchObject({ ok: false });
    expect(validateConfig({ ...bus, APPROVAL_TIMEOUT_QUESTION: '600' }, keys)).toMatchObject({ ok: true, config: { approvalTimeouts: { question: 600 } } });
  });

  it('keeps the production guards: sim-model, insecure cookies, short host secret', () => {
    expect(validateConfig({ NODE_ENV: 'production', ...bus }, keys)).toMatchObject({ ok: false, error: expect.stringContaining('sim-model') });
    expect(validateConfig({ NODE_ENV: 'production', MODEL_GATEWAY_URL: 'http://gw/v1', COOKIE_SECURE: 'false', ...bus }, keys)).toMatchObject({ ok: false });
    expect(validateConfig({ RUNTIME_HOSTS: 'v=http://h', ...bus }, { runtimeHostSecret: 'short', ...keys })).toMatchObject({ ok: false });
    expect(validateConfig({ NODE_ENV: 'production', MODEL_GATEWAY_URL: 'http://gw/v1', ...bus }, keys)).toMatchObject({ ok: true });
  });
});
