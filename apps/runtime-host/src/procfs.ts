// Read-only process information for per-instance limits (spec 038 design 8): children of a process, resident memory of
// a process tree (`/proc/<pid>/status` VmRSS) and the host's own `oom_score_adj`. Never reads another process's memory,
// environment or command line.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class ProcFs {
  private readonly root: string;
  constructor(root = '/proc') {
    this.root = root;
  }

  /** Parent pid from `/proc/<pid>/stat` (the field after the parenthesised command, which may itself contain ')'). */
  private parentOf(pid: number): number | undefined {
    try {
      const stat = readFileSync(join(this.root, String(pid), 'stat'), 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ppid = Number(fields[1]);
      return Number.isInteger(ppid) ? ppid : undefined;
    } catch {
      return undefined; // exited meanwhile
    }
  }

  private pids(): number[] {
    let names: string[];
    try {
      names = readdirSync(this.root);
    } catch {
      return [];
    }
    return names.filter((n) => /^\d+$/.test(n)).map(Number);
  }

  childrenOf(pid: number): number[] {
    return this.pids().filter((p) => this.parentOf(p) === pid);
  }

  /** VmRSS of the process and all its descendants, in bytes (processes that exited meanwhile count 0). */
  treeRssBytes(pid: number): number {
    const all = this.pids();
    const parents = new Map(all.map((p) => [p, this.parentOf(p)]));
    const tree = new Set([pid]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const [p, parent] of parents) {
        if (!tree.has(p) && parent !== undefined && tree.has(parent)) {
          tree.add(p);
          grew = true;
        }
      }
    }
    let total = 0;
    for (const p of tree) {
      try {
        const m = /^VmRSS:\s+(\d+)\s+kB$/m.exec(readFileSync(join(this.root, String(p), 'status'), 'utf8'));
        if (m !== null) total += Number(m[1]) * 1024;
      } catch {
        // exited
      }
    }
    return total;
  }

  readSelf(name: 'oom_score_adj'): string {
    return readFileSync(join(this.root, 'self', name), 'utf8');
  }

  writeSelf(name: 'oom_score_adj', value: string): void {
    writeFileSync(join(this.root, 'self', name), value);
  }
}
