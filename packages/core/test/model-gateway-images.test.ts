// Spec 052: inline images through the model gateway — in-domain always, egress only when the deployment allows it; rules,
// review and aliases see the request without its images; audits carry counts and sizes only.
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { modelTokenMessage } from '@guling/crypto';
import { ModelGatewayService, compileFormats, mediaParts, parseEgressImages, parseModelBackends, withoutImages, type AuditEvent, type InstanceFacts, type ModelRoute } from '../src/index.ts';
import { scriptedSupervisor } from './supervisor-fixture.ts';

const T = '11111111-1111-4111-8111-111111111111';
const KEY = generateKeyPairSync('ed25519');
const INSTANCE = 'g11111111-abcdef01-a1b2c3';
const MODELS = ['guling-default', 'claude', 'cloud-text', 'local-vision', 'local-text'];
function mint(priv: KeyObject, id: string, models: string[]): string {
  const { list, message } = modelTokenMessage(id, models);
  return `glm3_${id}.${Buffer.from(list).toString('base64url')}.1.${sign(null, message, priv).toString('base64url')}`;
}
// A 1×1 PNG (synthetic).
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const PNG_BYTES = Buffer.from(PNG, 'base64').length;
const image = (b64 = PNG, type = 'png') => ({ type: 'image_url', image_url: { url: `data:image/${type};base64,${b64}` } });
const body = (text: string, ...parts: unknown[]) => ({ model: 'x', messages: [{ role: 'system', content: '你是助手' }, { role: 'user', content: [{ type: 'text', text }, ...parts] }] });

function setup(over: { egressImages?: boolean; facts?: Partial<InstanceFacts>; auditFails?: boolean } = {}) {
  const audits: AuditEvent[] = [];
  const routes: Record<string, ModelRoute> = {
    claude: { backend: 'claude-gate', backendModel: 'claude-sonnet', egress: true, keyRef: null },
    'cloud-text': { backend: 'openai-compatible', backendModel: 'gpt-x', egress: true, keyRef: null },
    'local-vision': { backend: 'vision', backendModel: 'qwen-vl', egress: false, keyRef: null },
    'local-text': { backend: 'ollama', backendModel: 'qwen', egress: false, keyRef: null },
  };
  const scripted = scriptedSupervisor();
  const svc = new ModelGatewayService({
    tokenKeys: () => KEY.publicKey,
    instances: { lookup: async (id) => (id === INSTANCE ? { tenantId: T, egressAllowed: true, ...over.facts } : undefined) },
    routes: { get: async (_t, name) => routes[name], list: async () => Object.keys(routes) },
    usage: { add: async () => undefined },
    audit: {
      record: (e) => {
        if (over.auditFails) throw new Error('audit down');
        audits.push(e);
      },
    },
    formats: compileFormats([{ name: 'synth-mrn', pattern: 'SYN\\d{8}' }]),
    backends: new Map<string, { egress: boolean; imageInput?: boolean }>([
      ['sim', { egress: false }],
      ['ollama', { egress: false }],
      ['vision', { egress: false, imageInput: true }],
      ['openai-compatible', { egress: true }],
      ['claude-gate', { egress: true, imageInput: true }],
    ]),
    ...(over.egressImages === undefined ? {} : { egressImages: over.egressImages }),
    defaultLocal: { backend: 'sim', model: 'sim-orchestrator' },
    supervisor: scripted.supervisor,
  });
  const auth = () => svc.authorize(`Bearer ${mint(KEY.privateKey, INSTANCE, MODELS)}`);
  return { svc, audits, auth, reviewed: scripted };
}

describe('规格 052 出域图片规则', () => {
  it('counts inline images and their decoded sizes; remote URLs and other parts are "other"', () => {
    const m = mediaParts(body('看图', image(), image(PNG, 'jpeg'), { type: 'image_url', image_url: { url: 'https://example.invalid/a.png' } }, { type: 'input_audio', input_audio: {} }));
    expect(m).toEqual({ images: [PNG_BYTES, PNG_BYTES], other: 2 });
    expect(mediaParts(body('看图', image('AAAA', 'svg+xml'))).other).toBe(1);
    // Security review L1: extra fields make a part "other" (denied on egress), never an image that skips the scan.
    expect(mediaParts(body('看图', { ...image(), note: 'SYN12345678' })).other).toBe(1);
    expect(mediaParts(body('看图', { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}`, alt: 'SYN12345678' } })).other).toBe(1);
    expect(mediaParts(body('看图', { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}`, detail: 'high' } })).images).toHaveLength(1);
  });

  it('without images, restore puts the parts back at their positions; a changed shape fails closed', () => {
    const b = body('看图', image(), { type: 'text', text: '第二段' });
    const w = withoutImages(b);
    expect(JSON.stringify(w.body)).not.toContain('base64');
    expect(w.restore(w.body)).toEqual(b);
    expect(() => w.restore({ messages: [] })).toThrow(/shape/);
  });

  it('egress images are refused by default (audited non-text-content), allowed when the deployment allows them', async () => {
    const off = setup();
    const a = await off.auth();
    await expect(off.svc.checkEgress(a, await off.svc.route(a, 'claude'), body('这张截图里是什么', image()))).rejects.toMatchObject({ status: 403, code: 'egress_denied', rules: ['non-text-content'] });
    expect(off.audits.at(-1)).toMatchObject({ type: 'egress.denied', after: { rules: [{ rule: 'non-text-content', count: 1 }], images: { count: 1, bytes: [PNG_BYTES] } } });

    const on = setup({ egressImages: true });
    const b = await on.auth();
    const d = await on.svc.checkEgress(b, await on.svc.route(b, 'claude'), body('这张截图里是什么', image()));
    expect(d.forward).toEqual(body('这张截图里是什么', image()));
    expect(on.audits.at(-1)).toMatchObject({ type: 'egress.allowed', after: { model: 'claude', images: { count: 1, bytes: [PNG_BYTES] } } });
    // Never the content or a digest of it.
    expect(JSON.stringify(on.audits)).not.toContain(PNG.slice(0, 16));
  });

  it('allowed egress images still go through the text rules; remote image URLs and audio stay refused', async () => {
    const { svc, auth, audits } = setup({ egressImages: true });
    const a = await auth();
    const route = await svc.route(a, 'claude');
    await expect(svc.checkEgress(a, route, body('病历号 SYN12345678', image()))).rejects.toMatchObject({ code: 'egress_denied', rules: ['synth-mrn'] });
    await expect(svc.checkEgress(a, route, body('看图', { type: 'image_url', image_url: { url: 'https://example.invalid/x.png' } }))).rejects.toMatchObject({ rules: ['non-text-content'] });
    expect(audits.filter((x) => x.type === 'egress.denied')).toHaveLength(2);
  });

  it('images to a backend that does not declare image input are refused (400), egress or not', async () => {
    const { svc, auth } = setup({ egressImages: true });
    const a = await auth();
    await expect(svc.checkEgress(a, await svc.route(a, 'cloud-text'), body('看图', image()))).rejects.toMatchObject({ status: 400, code: 'images_unsupported' });
    await expect(svc.checkEgress(a, await svc.route(a, 'local-text'), body('看图', image()))).rejects.toMatchObject({ status: 400, code: 'images_unsupported' });
    await expect(svc.checkEgress(a, await svc.route(a, 'guling-default'), body('看图', image()))).rejects.toMatchObject({ status: 400, code: 'images_unsupported' });
  });

  it('in-domain images are always allowed and audited as model.images (counts only); an audit failure refuses', async () => {
    const { svc, auth, audits } = setup();
    const a = await auth();
    const d = await svc.checkEgress(a, await svc.route(a, 'local-vision'), body('看图', image(), image()));
    expect(d.forward).toEqual(body('看图', image(), image()));
    expect(audits).toEqual([expect.objectContaining({ type: 'model.images', after: { instanceId: INSTANCE, model: 'local-vision', backend: 'vision', route: 'domain', images: { count: 2, bytes: [PNG_BYTES, PNG_BYTES] } } })]);
    const failing = setup({ auditFails: true });
    const f = await failing.auth();
    await expect(failing.svc.checkEgress(f, await failing.svc.route(f, 'local-vision'), body('看图', image()))).rejects.toMatchObject({ status: 503, code: 'audit_unavailable' });
  });

  it('personal-instance requests record image counts in model.requested, and rules never scan the image data', async () => {
    const { svc, auth, audits } = setup({ facts: { instanceClass: 'personal', domainOnly: false, memberId: '22222222-2222-4222-8222-222222222222' } });
    const a = await auth();
    const route = await svc.route(a, 'local-vision');
    // Base64 that happens to contain the identifier pattern is not text: no finding.
    const tricky = Buffer.concat([Buffer.from(PNG, 'base64'), Buffer.from('xxSYN12345678')]).toString('base64');
    const b = body('看图', image(tricky));
    await svc.checkEgress(a, route, b);
    await svc.recordModelRequest(a, route, b, 'ab'.repeat(32));
    expect(audits.at(-1)).toMatchObject({ type: 'model.requested', after: { route: 'domain', findings: [], images: { count: 1 } } });
  });
});

describe('规格 052 部署设置', () => {
  it('GULING_EGRESS_IMAGES: allow / deny; unset allows only on compose-dev; anything else refuses to start', () => {
    expect(parseEgressImages({})).toBe(false);
    expect(parseEgressImages({ GULING_DEPLOYMENT: 'production' })).toBe(false);
    expect(parseEgressImages({ GULING_DEPLOYMENT: 'compose-dev' })).toBe(true);
    expect(parseEgressImages({ GULING_DEPLOYMENT: 'compose-dev', GULING_EGRESS_IMAGES: 'deny' })).toBe(false);
    expect(parseEgressImages({ GULING_DEPLOYMENT: 'compose-dev', GULING_EGRESS_IMAGES: 'allow' })).toBe(true);
    // Security review M1: no production opt-in until images can be checked.
    expect(() => parseEgressImages({ GULING_EGRESS_IMAGES: 'allow' })).toThrow(/compose-dev/);
    expect(() => parseEgressImages({ GULING_DEPLOYMENT: 'production', GULING_EGRESS_IMAGES: 'allow' })).toThrow(/compose-dev/);
    expect(() => parseEgressImages({ GULING_EGRESS_IMAGES: '1' })).toThrow(/allow, deny/);
  });

  it('backends declare imageInput as a boolean', () => {
    const env = { production: false, allowSim: true, deployment: 'compose-dev' };
    expect(parseModelBackends({ vv: { kind: 'openai-compatible', url: 'https://x.invalid/v1', egress: true, auth: 'tenant', imageInput: true } }, env).get('vv')?.imageInput).toBe(true);
    expect(parseModelBackends({ vv: { kind: 'ollama', url: 'http://h:1/v1', egress: false, auth: 'none' } }, env).get('vv')?.imageInput).toBeUndefined();
    expect(() => parseModelBackends({ vv: { kind: 'ollama', url: 'http://h:1/v1', egress: false, auth: 'none', imageInput: 'yes' } }, env)).toThrow(/imageInput/);
  });
});
