// Minimal ACP client around a real DSH process for kernel experiments.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';

const require = createRequire(import.meta.url);
export const DSH_BIN = require.resolve('@deepseek-ai/dsh/lib/bin.js');

export type PermissionHandler = (request: acp.RequestPermissionRequest) => Promise<acp.RequestPermissionResponse> | acp.RequestPermissionResponse;

export interface DshProcess {
  connection: acp.ClientSideConnection;
  child: ChildProcess;
  updates: acp.SessionNotification[];
  permissions: acp.RequestPermissionRequest[];
  stderr: string[];
  onPermission: PermissionHandler;
  close(): Promise<void>;
}

export interface StartOptions {
  dshHome: string;
  /** YAML patch overlays, written to files and passed with --patch. */
  patches?: string[];
  env?: Record<string, string>;
  profile?: string;
  /** Launch directory. DSH reads `.env` from here, so production uses an empty directory. */
  cwd?: string;
}

export const rejectAll: PermissionHandler = (request) => {
  const reject = request.options.find((o) => o.kind.startsWith('reject'));
  return reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : { outcome: { outcome: 'cancelled' } };
};

export const allowOnce: PermissionHandler = (request) => {
  const allow = request.options.find((o) => o.kind === 'allow_once') ?? request.options.find((o) => o.kind.startsWith('allow'));
  return allow ? { outcome: { outcome: 'selected', optionId: allow.optionId } } : { outcome: { outcome: 'cancelled' } };
};

export async function startDsh(options: StartOptions): Promise<DshProcess> {
  mkdirSync(options.dshHome, { recursive: true });
  const patchArgs = (options.patches ?? []).flatMap((yaml, i) => {
    const file = join(options.dshHome, `guling-patch-${i}.yml`);
    writeFileSync(file, yaml);
    return ['--patch', file];
  });
  const child = spawn(process.execPath, [DSH_BIN, '--profile', options.profile ?? 'acp', ...patchArgs], {
    env: { ...process.env, DSH_HOME: options.dshHome, ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: options.cwd,
  });
  const stderr: string[] = [];
  child.stderr!.on('data', (d: Buffer) => stderr.push(d.toString()));

  const updates: acp.SessionNotification[] = [];
  const permissions: acp.RequestPermissionRequest[] = [];
  const proc: DshProcess = {
    child,
    updates,
    permissions,
    stderr,
    onPermission: rejectAll,
    connection: undefined as unknown as acp.ClientSideConnection,
    async close() {
      child.stdin!.end();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 8000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };

  const client: acp.Client = {
    async sessionUpdate(params) {
      updates.push(params);
    },
    async requestPermission(params) {
      permissions.push(params);
      return proc.onPermission(params);
    },
  };
  const stream = acp.ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>);
  proc.connection = new acp.ClientSideConnection(() => client, stream);
  await proc.connection.initialize({ protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} });
  return proc;
}

/** Text of agent message chunks for one session. */
export function agentText(updates: acp.SessionNotification[], sessionId: string): string {
  return updates
    .filter((u) => u.sessionId === sessionId && u.update.sessionUpdate === 'agent_message_chunk')
    .map((u) => {
      const content = (u.update as { content: { type: string; text?: string } }).content;
      return content.type === 'text' ? (content.text ?? '') : '';
    })
    .join('');
}
