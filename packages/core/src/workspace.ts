// Per-user workspace directories and the three-level AGENTS.md chain (spec 003 AC5, ADR-0014).
import { authorize, type Principal } from './authz.ts';
import { DomainError } from './errors.ts';
import { cryptoUnavailable, type TenantHmac } from './envelope/ports.ts';
import { directTransactor, type AuditSink, type Transactor } from './audit.ts';

export type InstructionScope = 'tenant' | 'space' | 'member';

export interface InstructionStore {
  get(tenantId: string, scope: InstructionScope, scopeId: string): Promise<string | undefined>;
  put(tenantId: string, scope: InstructionScope, scopeId: string, content: string, updatedBy: string): Promise<void>;
}

/** Filesystem port (implemented by the server against the shared /data/ws volume). */
export interface WorkspaceFs {
  ensureDir(path: string): Promise<void>;
  writeFile(path: string, content: string): Promise<void>;
  removeFile(path: string): Promise<void>;
}

/**
 * Rules that keep sensitive identifiers out of text that reaches cloud model context (instruction files now,
 * egress rules in step 3.4 reuse the same patterns).
 */
export const SENSITIVE_PATTERNS: { name: string; re: RegExp }[] = [
  { name: '身份证号', re: /(?<!\d)\d{17}[\dXx](?!\d)/ },
  { name: '手机号', re: /(?<!\d)1[3-9]\d{9}(?!\d)/ },
  { name: '病历号', re: /(?:病历号|住院号|MRN)[:：\s-]*[A-Za-z0-9]{5,}/i },
];

/** Full-width digits become ASCII and separators inside digit runs disappear, so `138 1234-5678` still matches. */
export function normalizeForRules(text: string): string {
  return text.normalize('NFKC').replace(/(?<=\d)[\s\-‐-―－.·]+(?=[\dXx])/gu, '');
}

export function sensitiveFindings(text: string): string[] {
  const normalized = normalizeForRules(text);
  return SENSITIVE_PATTERNS.filter((p) => p.re.test(text) || p.re.test(normalized)).map((p) => p.name);
}

/** Default only: the marker DSH stops at comes from the profile (`instructionRootMarker`). */
export const ROOT_MARKER = '.guling-root';
const SCOPE_NAMES: Record<InstructionScope, string> = { tenant: '租户', space: '空间', member: '个人' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BYTES = 16384;

export class InstructionService {
  private readonly store: InstructionStore;
  private readonly audit: AuditSink;
  private readonly tx: Transactor;
  private readonly spaceInTenant: ((tenantId: string, spaceId: string) => Promise<boolean>) | undefined;
  private readonly hmac: TenantHmac;
  /** `hmac` (spec 020 AC13): the tenant columns KEK's Transit HMAC for the audit digest — never a keyless SHA-256. */
  constructor(store: InstructionStore, options: { audit: AuditSink; hmac: TenantHmac; tx?: Transactor; spaceInTenant?: (tenantId: string, spaceId: string) => Promise<boolean> }) {
    this.store = store;
    this.audit = options.audit;
    this.hmac = options.hmac;
    this.tx = options.tx ?? directTransactor;
    this.spaceInTenant = options.spaceInTenant;
  }

  /** A space id from another tenant is "not found", never a fresh row in the caller's tenant. */
  private async assertScopeExists(p: Principal, scope: InstructionScope, scopeId: string): Promise<void> {
    if (scope === 'space' && this.spaceInTenant !== undefined && !(await this.spaceInTenant(p.tenantId, scopeId))) throw new DomainError('not-found', '对象不存在');
  }

  private authorizeWrite(p: Principal, scope: InstructionScope, scopeId: string): void {
    if (scope === 'tenant') {
      if (scopeId !== p.tenantId) throw new DomainError('not-found', '对象不存在');
      authorize(p, 'instructions.tenant.write');
    } else if (scope === 'space') authorize(p, 'instructions.space.write', { spaceId: scopeId });
    else if (scopeId !== p.memberId) throw new DomainError('forbidden', '只能修改自己的偏好');
  }

  private authorizeRead(p: Principal, scope: InstructionScope, scopeId: string): void {
    if (scope === 'tenant' && scopeId !== p.tenantId) throw new DomainError('not-found', '对象不存在');
    if (scope === 'space' && !p.spaceRoles.has(scopeId)) authorize(p, 'instructions.space.write', { spaceId: scopeId });
    if (scope === 'member' && scopeId !== p.memberId) throw new DomainError('forbidden', '只能查看自己的偏好');
  }

  async get(p: Principal, scope: InstructionScope, scopeId: string): Promise<string> {
    this.authorizeRead(p, scope, scopeId);
    await this.assertScopeExists(p, scope, scopeId);
    return (await this.store.get(p.tenantId, scope, scopeId)) ?? '';
  }

  async put(p: Principal, scope: InstructionScope, scopeId: string, content: string): Promise<void> {
    this.authorizeWrite(p, scope, scopeId);
    await this.assertScopeExists(p, scope, scopeId);
    if (Buffer.byteLength(content, 'utf8') > MAX_BYTES) throw new DomainError('invalid', '内容超过 16 KB');
    const findings = sensitiveFindings(content);
    if (findings.length > 0) throw new DomainError('invalid', `内容疑似包含敏感信息（${findings.join('、')}），偏好与约定不能包含个人信息`);
    // Tenant and space texts reach every member's model context: changes are audited (content by a keyed MAC only),
    // in the same transaction as the change (spec 005 AC4). The MAC is computed before the transaction (spec 020 AC13):
    // a Transit failure is 503 crypto-unavailable with neither content nor audit changed.
    let mac: { mac: Buffer; kekVersion: number };
    try {
      mac = await this.hmac.hmac(p.tenantId, Buffer.from(content, 'utf8'));
    } catch (error) {
      throw cryptoUnavailable(error);
    }
    await this.tx.inTenant(p.tenantId, async () => {
      await this.store.put(p.tenantId, scope, scopeId, content, p.memberId);
      await this.audit.record({ type: 'instructions.updated', tenantId: p.tenantId, actor: p.memberId, target: `${scope}:${scopeId}`, after: { hmacSha256: mac.mac.toString('base64'), kekVersion: mac.kekVersion, bytes: Buffer.byteLength(content, 'utf8') } });
    });
  }
}

export class WorkspaceService {
  private readonly root: string;
  private readonly fs: WorkspaceFs;
  private readonly store: InstructionStore;

  constructor(root: string, fs: WorkspaceFs, store: InstructionStore) {
    this.root = root.replace(/\/+$/, '');
    this.fs = fs;
    this.store = store;
  }

  /** Prepares /root/<tenant>/<space>/<member> with the AGENTS.md chain; returns the absolute working directory. */
  async prepare(tenantId: string, spaceId: string, memberId: string, rootMarker: string = ROOT_MARKER): Promise<string> {
    if (!/^\.[A-Za-z0-9._-]{1,64}$/.test(rootMarker)) throw new DomainError('invalid', '根标记格式不正确');
    for (const id of [tenantId, spaceId, memberId]) if (!UUID.test(id)) throw new DomainError('invalid', '标识格式不正确');
    const levels: [InstructionScope, string, string][] = [
      ['tenant', tenantId, `${this.root}/${tenantId}`],
      ['space', spaceId, `${this.root}/${tenantId}/${spaceId}`],
      ['member', memberId, `${this.root}/${tenantId}/${spaceId}/${memberId}`],
    ];
    const rendered: { dir: string; content: string }[] = [];
    for (const [scope, scopeId, dir] of levels) {
      const content = (await this.store.get(tenantId, scope, scopeId)) ?? '';
      // Re-check at render time: rules may have tightened since the text was saved (spec 003 AC5: refuse).
      const findings = sensitiveFindings(content);
      if (findings.length > 0) {
        const who = scope === 'member' ? '请先修改' : `请联系${scope === 'tenant' ? '租户' : '空间'}管理员修改`;
        throw new DomainError('invalid', `${SCOPE_NAMES[scope]}的偏好与约定疑似包含敏感信息（${findings.join('、')}），${who}后再新建会话`);
      }
      rendered.push({ dir, content });
    }
    await this.fs.ensureDir(levels[2]![2]);
    await this.fs.writeFile(`${levels[0]![2]}/${rootMarker}`, '');
    for (const { dir, content } of rendered) {
      if (content.trim() === '') await this.fs.removeFile(`${dir}/AGENTS.md`);
      else await this.fs.writeFile(`${dir}/AGENTS.md`, content);
    }
    return levels[2]![2];
  }
}
