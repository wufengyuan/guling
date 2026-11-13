// Per-user workspace directories and the three-level AGENTS.md chain (spec 003 AC5, ADR-0014).
import { authorize, type Principal } from './authz.ts';
import { DomainError } from './errors.ts';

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

export function sensitiveFindings(text: string): string[] {
  return SENSITIVE_PATTERNS.filter((p) => p.re.test(text)).map((p) => p.name);
}

export const ROOT_MARKER = '.guling-root';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BYTES = 16384;

export class InstructionService {
  private readonly store: InstructionStore;
  constructor(store: InstructionStore) {
    this.store = store;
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
    return (await this.store.get(p.tenantId, scope, scopeId)) ?? '';
  }

  async put(p: Principal, scope: InstructionScope, scopeId: string, content: string): Promise<void> {
    this.authorizeWrite(p, scope, scopeId);
    if (Buffer.byteLength(content, 'utf8') > MAX_BYTES) throw new DomainError('invalid', '内容超过 16 KB');
    const findings = sensitiveFindings(content);
    if (findings.length > 0) throw new DomainError('invalid', `内容疑似包含敏感信息（${findings.join('、')}），偏好与约定不能包含个人信息`);
    await this.store.put(p.tenantId, scope, scopeId, content, p.memberId);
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
  async prepare(tenantId: string, spaceId: string, memberId: string): Promise<string> {
    for (const id of [tenantId, spaceId, memberId]) if (!UUID.test(id)) throw new DomainError('invalid', '标识格式不正确');
    const levels: [InstructionScope, string, string][] = [
      ['tenant', tenantId, `${this.root}/${tenantId}`],
      ['space', spaceId, `${this.root}/${tenantId}/${spaceId}`],
      ['member', memberId, `${this.root}/${tenantId}/${spaceId}/${memberId}`],
    ];
    await this.fs.ensureDir(levels[2]![2]);
    await this.fs.writeFile(`${levels[0]![2]}/${ROOT_MARKER}`, '');
    for (const [scope, scopeId, dir] of levels) {
      const content = (await this.store.get(tenantId, scope, scopeId)) ?? '';
      // Re-check at render time: rules may have tightened since the text was saved.
      if (content.trim() === '' || sensitiveFindings(content).length > 0) await this.fs.removeFile(`${dir}/AGENTS.md`);
      else await this.fs.writeFile(`${dir}/AGENTS.md`, content);
    }
    return levels[2]![2];
  }
}
