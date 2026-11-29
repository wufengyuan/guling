import { z } from 'zod';

export const ModelSpec = z.object({
  id: z.string().min(1),
  contextWindow: z.number().int().positive().optional(),
  /** Upper bound of the reply tokens the kernel asks for. Absent = the kernel's default. */
  maxTokens: z.number().int().positive().optional(),
  /** Spec 052: the model accepts image input (a deployment fact of its backend). Absent = text only. */
  imageInput: z.boolean().optional(),
});

/** Kernel-independent description of how a space instance should be configured. */
export const KernelProfile = z.object({
  modelGateway: z.object({
    baseUrl: z.url(),
    /** Name of the env var carrying the gateway credential; the value is injected at launch. */
    apiKeyEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
    models: z.array(ModelSpec).min(1),
    defaultModel: z.string().min(1),
  }),
  /** Marker file at the tenant workspace root bounding the AGENTS.md chain (ADR-0014). */
  instructionRootMarker: z.string().min(1).default('.guling-root'),
});
export type KernelProfile = z.infer<typeof KernelProfile>;
export type KernelProfileInput = z.input<typeof KernelProfile>;

/** A tool server mounted into one session; headers carry the session's context token (ADR-0010). */
export const ToolMount = z.object({
  name: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/),
  url: z.url(),
  headers: z.record(z.string(), z.string()).default({}),
});
export type ToolMount = z.infer<typeof ToolMount>;
