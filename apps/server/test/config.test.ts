import { describe, expect, it } from 'vitest';
import { validateConfig } from '../src/config.ts';

const secret = { runtimeHostSecret: 'x'.repeat(16) };

describe('REQ-APR-003 / NFR-SEC-002 启动配置守卫（规格 004 AC8）', () => {
  it('accepts the local compose configuration', () => {
    const r = validateConfig({ NODE_ENV: 'production', COOKIE_SECURE: 'false', GULING_ALLOW_INSECURE_COOKIE: '1', GULING_ALLOW_SIM_MODEL: '1', RUNTIME_HOSTS: '0.2.2-rc.1=http://runtime-dsh:7070', HITL_URL: 'http://server:8080' }, secret);
    expect(r).toMatchObject({ ok: true, config: { hitlUrl: 'http://server:8080', hosts: { '0.2.2-rc.1': 'http://runtime-dsh:7070' }, approvalTimeouts: { question: 1800, write: 86400 } } });
  });

  it('refuses a HITL_URL or model URL that is not a plain http(s) base URL', () => {
    for (const bad of ['ftp://server', 'http://u:p@server:8080', 'http://server:8080/x', 'http://server:8080?a=1', 'not a url']) {
      expect(validateConfig({ HITL_URL: bad })).toMatchObject({ ok: false });
    }
    expect(validateConfig({ MODEL_GATEWAY_URL: '::' })).toMatchObject({ ok: false });
    expect(validateConfig({ HITL_URL: 'http://server:8080' })).toMatchObject({ ok: true });
  });

  it('refuses both tool mounts at once', () => {
    expect(validateConfig({ TOOL_BUS_URL: 'http://bus/mcp', HITL_URL: 'http://server:8080' })).toMatchObject({ ok: false, error: expect.stringContaining('only one') });
  });

  it('refuses approval timeouts outside 60 s – 7 days', () => {
    expect(validateConfig({ APPROVAL_TIMEOUT_QUESTION: '59' })).toMatchObject({ ok: false });
    expect(validateConfig({ APPROVAL_TIMEOUT_WRITE: '604801' })).toMatchObject({ ok: false });
    expect(validateConfig({ APPROVAL_TIMEOUT_QUESTION: 'abc' })).toMatchObject({ ok: false });
    expect(validateConfig({ APPROVAL_TIMEOUT_QUESTION: '600' })).toMatchObject({ ok: true, config: { approvalTimeouts: { question: 600 } } });
  });

  it('keeps the production guards: sim-model, TOOL_BUS_URL, insecure cookies, short host secret', () => {
    expect(validateConfig({ NODE_ENV: 'production' })).toMatchObject({ ok: false, error: expect.stringContaining('sim-model') });
    expect(validateConfig({ NODE_ENV: 'production', MODEL_GATEWAY_URL: 'http://gw/v1', TOOL_BUS_URL: 'http://bus' })).toMatchObject({ ok: false, error: expect.stringContaining('TOOL_BUS_URL') });
    expect(validateConfig({ NODE_ENV: 'production', MODEL_GATEWAY_URL: 'http://gw/v1', COOKIE_SECURE: 'false' })).toMatchObject({ ok: false });
    expect(validateConfig({ RUNTIME_HOSTS: 'v=http://h' }, { runtimeHostSecret: 'short' })).toMatchObject({ ok: false });
    expect(validateConfig({ NODE_ENV: 'production', MODEL_GATEWAY_URL: 'http://gw/v1', HITL_URL: 'http://server:8080' })).toMatchObject({ ok: true });
  });
});
