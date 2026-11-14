import { z } from 'zod';

const RelativePath = z
  .string()
  .min(1)
  .refine((p) => !p.startsWith('/') && !p.split('/').includes('..'), { message: 'path must be relative to the instance root and must not contain ..' })
  // Normalised form only: no '.' or empty segments, so prefix checks against state dirs cannot be dodged.
  .refine((p) => p.split('/').every((seg) => seg !== '' && seg !== '.'), { message: 'path must not contain empty or . segments' });

/**
 * Everything needed to start one kernel instance, as plain data. Produced by a KernelAdapter and executed
 * by the kernel-agnostic runtime-host (ADR-0009). Paths are relative to the instance root directory;
 * the token `${INSTANCE_ROOT}` inside args/env is replaced by the host with the absolute root.
 */
const head = (p: string) => p.split('/')[0];

export const LaunchPlan = z
  .object({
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
  /**
   * Names of env vars the host fills: from its own secret store, or — for names the host allows as instance
   * secrets — from `instanceSecrets` (ADR-0020).
   */
  secretEnv: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*$/)).default([]),
  /**
   * Per-instance secret values (e.g. the instance-bound model gateway credential, ADR-0020): only names listed in
   * `secretEnv`, never in `env`; the host accepts only names it allows. Set by the platform, never by an adapter.
   */
  instanceSecrets: z.record(z.string().regex(/^[A-Z][A-Z0-9_]*$/), z.string().regex(/^[A-Za-z0-9._-]{1,512}$/, { message: 'instance secret value has unsupported characters or length' })).optional(),
  /**
   * Directories kept across an in-place restart (ADR-0017): the kernel's own state, never read by Guling.
   * Everything else under the instance root is rebuilt. Single segments only, inside `dirs`.
   */
  stateDirs: z.array(RelativePath).default([]),
})
  .superRefine((plan, ctx) => {
    for (const name of Object.keys(plan.instanceSecrets ?? {})) {
      if (!plan.secretEnv.includes(name)) ctx.addIssue({ code: 'custom', path: ['instanceSecrets'], message: `instance secret must be listed in secretEnv: ${name}` });
      if (Object.hasOwn(plan.env, name)) ctx.addIssue({ code: 'custom', path: ['instanceSecrets'], message: `instance secret must not be set in env: ${name}` });
    }
    for (const dir of plan.stateDirs) {
      const issue = (message: string) => ctx.addIssue({ code: 'custom', path: ['stateDirs'], message });
      if (dir.includes('/')) issue(`state dir must be a single path segment: ${dir}`);
      if (!plan.dirs.includes(dir)) issue(`state dir must be listed in dirs: ${dir}`);
      if (head(plan.launchDir) === dir) issue(`state dir must not contain the launch directory: ${dir}`);
      if (plan.files.some((f) => head(f.path) === dir)) issue(`state dir must not contain plan files: ${dir}`);
      // Everything under a state dir is the kernel's: the host creates nothing inside it.
      if (plan.dirs.some((d) => d !== dir && head(d) === dir)) issue(`state dir must not contain other plan dirs: ${dir}`);
    }
  });
export type LaunchPlan = z.infer<typeof LaunchPlan>;
export type LaunchPlanInput = z.input<typeof LaunchPlan>;
/** What an adapter produces: instance secrets are added by the platform only (`withInstanceSecrets`). */
export type AdapterLaunchPlan = Omit<LaunchPlan, 'instanceSecrets'>;

/** Adds per-instance secrets to an adapter's plan, validating names and values (errors never contain values). */
export function withInstanceSecrets(plan: AdapterLaunchPlan | LaunchPlanInput, secrets: Record<string, string>): LaunchPlan {
  return LaunchPlan.parse({ ...plan, instanceSecrets: secrets });
}

export const INSTANCE_ROOT_TOKEN = '${INSTANCE_ROOT}';

/** Byte streams of a running kernel process, wherever it runs. */
export interface StdioChannel {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  exited: Promise<{ code: number | null; signal: string | null }>;
  /** Terminates the process (graceful first). */
  kill(): Promise<void>;
}
