import { z } from 'zod';

const RelativePath = z
  .string()
  .min(1)
  .refine((p) => !p.startsWith('/') && !p.split('/').includes('..'), { message: 'path must be relative to the instance root and must not contain ..' });

/**
 * Everything needed to start one kernel instance, as plain data. Produced by a KernelAdapter and executed
 * by the kernel-agnostic runtime-host (ADR-0009). Paths are relative to the instance root directory;
 * the token `${INSTANCE_ROOT}` inside args/env is replaced by the host with the absolute root.
 */
export const LaunchPlan = z.object({
  instanceId: z.string().regex(/^[a-z0-9][a-z0-9-]{2,62}$/),
  command: z.string().min(1),
  args: z.array(z.string()),
  /** Environment for the process. The host starts from an EMPTY environment plus PATH. */
  env: z.record(z.string(), z.string()),
  /** Files written before start (patch layers, markers). */
  files: z.array(z.object({ path: RelativePath, content: z.string() })),
  /** Directory the process starts in (must stay empty: kernels may read `.env` there). */
  launchDir: RelativePath,
  /** Directories created before start. */
  dirs: z.array(RelativePath).default([]),
  /** Names of env vars the host must fill from its own secret store (never sent in the plan). */
  secretEnv: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*$/)).default([]),
});
export type LaunchPlan = z.infer<typeof LaunchPlan>;
export type LaunchPlanInput = z.input<typeof LaunchPlan>;

export const INSTANCE_ROOT_TOKEN = '${INSTANCE_ROOT}';

/** Byte streams of a running kernel process, wherever it runs. */
export interface StdioChannel {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  exited: Promise<{ code: number | null; signal: string | null }>;
  /** Terminates the process (graceful first). */
  kill(): Promise<void>;
}
