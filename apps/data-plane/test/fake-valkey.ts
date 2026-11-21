// In-memory stand-in for the `dgate` user's Valkey commands (unit and in-process isolation tests; the compose stack
// exercises the real Valkey). Shared by several bus instances it plays two data plane replicas.
type V = string | number | null | V[];
/** Minimal command semantics of the dgate user's commands. */
export function fakeValkey(o: { down?: () => boolean } = {}) {
  const kv = new Map<string, string>();
  const sets = new Map<string, Set<string>>();
  const ttl = new Map<string, number>();
  const log: string[][] = [];
  const command = async (a: readonly string[]): Promise<V> => {
    if (o.down?.() === true) throw new Error('valkey down');
    log.push([...a]);
    const [cmd, k, ...rest] = a as [string, string, ...string[]];
    switch (cmd) {
      case 'INCR': {
        const n = Number(kv.get(k) ?? '0') + 1;
        kv.set(k, String(n));
        return n;
      }
      case 'EXPIRE':
        if (rest[1] === 'NX' && ttl.has(k)) return 0;
        ttl.set(k, Number(rest[0]));
        return 1;
      case 'SET':
        if (rest.includes('NX') && kv.has(k)) return null;
        kv.set(k, rest[0]!);
        return 'OK';
      case 'GET':
        return kv.get(k) ?? null;
      case 'GETDEL': {
        const v = kv.get(k) ?? null;
        kv.delete(k);
        return v;
      }
      case 'SADD':
        sets.set(k, (sets.get(k) ?? new Set()).add(rest[0]!));
        return 1;
      case 'SMEMBERS':
        return [...(sets.get(k) ?? [])];
      case 'SPOP': {
        const s = sets.get(k);
        const first = s === undefined ? undefined : [...s][0];
        if (first === undefined) return null;
        s!.delete(first);
        return first;
      }
      case 'SREM':
        return sets.get(k)?.delete(rest[0]!) ? 1 : 0;
      case 'RENAME': {
        if (!kv.has(k)) throw new Error('ERR no such key');
        kv.set(rest[0]!, kv.get(k)!);
        kv.delete(k);
        return 'OK';
      }
      case 'DEL':
        return (kv.delete(k) ? 1 : 0) + (sets.delete(k) ? 1 : 0);
      default:
        throw new Error(`unexpected ${cmd}`);
    }
  };
  return { command, kv, sets, log };
}

