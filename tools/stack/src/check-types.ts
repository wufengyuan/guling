// Smoke check types, shared by smoke.ts and network-checks.ts (no import cycle).
export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
  /** Could not be judged (e.g. the host has no internet): neither a pass nor a failure (spec 015). */
  skipped?: boolean;
}

export interface CheckContext {
  /** Runs a command inside a compose service; returns { code, stdout }. */
  exec(service: string, args: string[]): { code: number; stdout: string };
}

export type Check = (env: Record<string, string>, ctx: CheckContext) => Promise<CheckResult>;
