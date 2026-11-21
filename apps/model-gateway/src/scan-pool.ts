// Egress rule worker pool (spec 022 AC9, design 6): large rule judgements leave the event loop. A bounded wait queue
// (full: refused), a deadline that counts queueing (late: the worker is terminated and replaced), and any worker failure
// (`error`, `exit`, `messageerror`) refuses the task it held, then the worker is replaced. Every refusal is a
// `ScanRefused`, which the egress check turns into 403 egress_check_failed (fail closed).
import { Worker } from 'node:worker_threads';
import type { TextHits } from '@guling/core';

export type ScanRefusal = 'busy' | 'deadline' | 'worker' | 'closed';
export class ScanRefused extends Error {
  override name = 'ScanRefused';
  readonly reason: ScanRefusal;
  constructor(reason: ScanRefusal) {
    super(`egress scan refused: ${reason}`);
    this.reason = reason;
  }
}

export interface ScanPoolOptions {
  /** IDENTIFIER_FORMATS as configured (compiled again inside each worker). */
  formats: unknown;
  workers?: number;
  queueLimit?: number;
  deadlineMs?: number;
  log?: (e: Record<string, unknown>) => void;
  /** Tests only: another worker script. */
  workerUrl?: URL;
}

interface Task {
  id: number;
  texts: string[];
  resolve(r: TextHits[]): void;
  reject(e: Error): void;
  timer: NodeJS.Timeout;
  slot?: Slot;
}
interface Slot {
  worker: Worker;
  task?: Task;
}

export class ScanPool {
  private readonly o: Required<Omit<ScanPoolOptions, 'workerUrl' | 'log'>> & { workerUrl: URL; log: (e: Record<string, unknown>) => void };
  private readonly slots: Slot[] = [];
  private readonly queue: Task[] = [];
  private nextId = 1;
  private closed = false;

  constructor(o: ScanPoolOptions) {
    const workers = o.workers ?? 2;
    if (!Number.isInteger(workers) || workers < 1 || workers > 16) throw new Error('EGRESS_SCAN_WORKERS must be an integer 1–16');
    this.o = { formats: o.formats, workers, queueLimit: o.queueLimit ?? 64, deadlineMs: o.deadlineMs ?? 3000, log: o.log ?? (() => undefined), workerUrl: o.workerUrl ?? new URL('./scan-worker.ts', import.meta.url) };
    for (let i = 0; i < workers; i++) this.slots.push(this.spawn());
  }

  /** Per text its rule counts; rejects with ScanRefused. */
  scan(texts: string[]): Promise<TextHits[]> {
    if (this.closed) return Promise.reject(new ScanRefused('closed'));
    const waiting = this.queue.length;
    const idle = this.slots.some((s) => s.task === undefined);
    if (!idle && waiting >= this.o.queueLimit) return Promise.reject(new ScanRefused('busy'));
    return new Promise<TextHits[]>((resolve, reject) => {
      const task: Task = { id: this.nextId++, texts, resolve, reject, timer: setTimeout(() => this.expire(task), this.o.deadlineMs) };
      this.queue.push(task);
      this.pump();
    });
  }

  /** Tests only: the live workers (to raise events the runtime cannot easily provoke). */
  workersForTest(): Worker[] {
    return this.slots.map((s) => s.worker);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const t of this.queue.splice(0)) this.settle(t, new ScanRefused('closed'));
    await Promise.all(this.slots.map(async (s) => {
      if (s.task !== undefined) this.settle(s.task, new ScanRefused('closed'));
      s.worker.removeAllListeners();
      await s.worker.terminate();
    }));
  }

  private spawn(): Slot {
    const worker = new Worker(this.o.workerUrl, { workerData: { formats: this.o.formats } });
    const slot: Slot = { worker };
    worker.on('message', (m: { id: number; results: TextHits[] }) => {
      const t = slot.task;
      if (t === undefined || t.id !== m.id) return;
      slot.task = undefined;
      clearTimeout(t.timer);
      t.resolve(m.results);
      this.pump();
    });
    const failed = (event: string) => () => {
      if (this.closed) return;
      this.o.log({ level: 'alert', event: 'egress.scan-worker-failed', cause: event });
      this.replace(slot);
    };
    worker.on('error', failed('error'));
    worker.on('messageerror', failed('messageerror'));
    worker.on('exit', failed('exit'));
    return slot;
  }

  /** The worker's task is refused, the worker terminated and a new one put in its place. */
  private replace(slot: Slot): void {
    const i = this.slots.indexOf(slot);
    if (i < 0) return;
    if (slot.task !== undefined) this.settle(slot.task, new ScanRefused('worker'));
    slot.task = undefined;
    slot.worker.removeAllListeners();
    void slot.worker.terminate();
    this.slots[i] = this.spawn();
    this.pump();
  }

  private expire(task: Task): void {
    const q = this.queue.indexOf(task);
    if (q >= 0) {
      this.queue.splice(q, 1);
      task.reject(new ScanRefused('deadline'));
      return;
    }
    const slot = task.slot;
    if (slot === undefined || slot.task !== task) return;
    this.o.log({ level: 'alert', event: 'egress.scan-timeout', deadlineMs: this.o.deadlineMs });
    slot.task = undefined;
    task.reject(new ScanRefused('deadline'));
    this.replace(slot);
  }

  private settle(task: Task, error: Error): void {
    clearTimeout(task.timer);
    task.reject(error);
  }

  private pump(): void {
    for (const slot of this.slots) {
      if (slot.task !== undefined) continue;
      const task = this.queue.shift();
      if (task === undefined) return;
      slot.task = task;
      task.slot = slot;
      // eslint-disable-next-line unicorn/require-post-message-target-origin -- node:worker_threads port, not window.postMessage
      slot.worker.postMessage({ id: task.id, texts: task.texts });
    }
  }
}
