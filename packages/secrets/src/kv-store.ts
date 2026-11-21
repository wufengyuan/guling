// KV v2 entries of the software SM provider (spec 021 "软件提供方"): one path per key version, written once; the version
// state in the `state` entry's data (services never read metadata). `create` is create-only — on OpenBao a principal with
// only `create` cannot overwrite an existing path (T001: 403), and the write carries `cas = 0` as defence in depth.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type KvData = Record<string, string>;

export interface KvStore {
  /** The entry's data; null when the path does not exist or its versions were destroyed (KV v2 `data: null`). */
  get(path: string): Promise<KvData | null>;
  /** Create-only; false when the path already exists (or, on OpenBao, the write was refused — the caller re-reads). */
  create(path: string, data: KvData): Promise<boolean>;
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** The only paths the soft provider reaches (mount `platform`). */
export const SOFT_SM_PATH = new RegExp(`^(?:server/(?:kek-sm/columns|hmac-sm/instructions)/${UUID}/(?:state|v[1-9][0-9]{0,8})|data-plane/kek-sm/handles/${UUID}/(?:state|v[1-9][0-9]{0,8})|server/model-token-sm2/(?:state|v[1-9][0-9]{0,8})|archiver/checkpoint-sm2/(?:state|v[1-9][0-9]{0,8}))$`);

function checkPath(path: string): void {
  if (!SOFT_SM_PATH.test(path)) throw new Error('kv: path outside the soft provider layout');
}

/** In-memory store (unit tests); `put` / `destroy` are the operator's side. */
export class MemoryKv implements KvStore {
  readonly entries = new Map<string, KvData | null>();
  async get(path: string): Promise<KvData | null> {
    checkPath(path);
    const v = this.entries.get(path);
    return v === undefined || v === null ? null : { ...v };
  }
  async create(path: string, data: KvData): Promise<boolean> {
    checkPath(path);
    if (this.entries.has(path)) return false;
    this.entries.set(path, { ...data });
    return true;
  }
  put(path: string, data: KvData): void {
    this.entries.set(path, { ...data });
  }
  /** Like KV v2 destroy: the metadata stays, reads return no data, `create` stays refused. */
  destroy(path: string): void {
    this.entries.set(path, null);
  }
}

/** File store (host-mode development and unit tests only, like FileSecrets): SECRETS_DIR/kv-sm/<path>.json, 0600. */
export class FileKv implements KvStore {
  private readonly dir: string;
  constructor(dir: string) {
    this.dir = join(dir, 'kv-sm');
  }
  private file(path: string): string {
    checkPath(path);
    return join(this.dir, `${path}.json`);
  }
  async get(path: string): Promise<KvData | null> {
    const f = this.file(path);
    if (!existsSync(f)) return null;
    const v = JSON.parse(readFileSync(f, 'utf8')) as KvData | null;
    return v === null ? null : v;
  }
  async create(path: string, data: KvData): Promise<boolean> {
    const f = this.file(path);
    mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(f, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as { code?: string }).code === 'EEXIST') return false;
      throw error;
    }
  }
  /** Operator side (tests and host development). */
  put(path: string, data: KvData): void {
    const f = this.file(path);
    mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
    writeFileSync(f, JSON.stringify(data), { mode: 0o600 });
  }
  destroy(path: string): void {
    const f = this.file(path);
    rmSync(f, { force: true });
    writeFileSync(f, 'null', { mode: 0o600 });
  }
}
