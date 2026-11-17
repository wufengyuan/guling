// `WorkspaceFs` of personal instances (spec 039 design 3.4): the shared `workspaces` volume is not mounted on personal
// hosts, so WorkspaceService's writes are collected as `{ path, content }` (relative to the instruction root, starting
// with the tenant id) and handed to the host with `create` or `PUT /instances/{id}/instructions`. The launcher enforces
// the path rules again. An empty `AGENTS.md` means "remove". Nothing is ever read back (a preset file is re-rendered).
import type { InstructionFile } from './personal-instances.ts';
import type { WorkspaceFs } from './workspace.ts';

export const PERSONAL_WORKSPACE_ROOT = '/data/ws';

export class HostInstructionFs implements WorkspaceFs {
  private readonly root: string;
  private readonly collected = new Map<string, string>();
  constructor(root = PERSONAL_WORKSPACE_ROOT) {
    this.root = root;
  }
  private rel(path: string): string {
    if (!path.startsWith(`${this.root}/`) || path.includes('/../') || path.endsWith('/..')) throw new Error('instruction path outside the workspace root');
    return path.slice(this.root.length + 1);
  }
  /** The collected files, last write per path. */
  files(): InstructionFile[] {
    return [...this.collected.entries()].map(([path, content]) => ({ path, content }));
  }
  async ensureDir(): Promise<void> {}
  async writeFile(path: string, content: string): Promise<void> {
    this.collected.set(this.rel(path), content);
  }
  async writeFileAtomic(path: string, content: string): Promise<void> {
    this.collected.set(this.rel(path), content);
  }
  async removeFile(path: string): Promise<void> {
    if (path.endsWith('/AGENTS.md')) this.collected.set(this.rel(path), '');
  }
  async readFile(): Promise<string | undefined> {
    return undefined;
  }
  async listDirs(): Promise<{ name: string; mtimeMs: number }[]> {
    return [];
  }
  async removeDir(): Promise<void> {}
}
