// Spec 027 T008: the synthetic lake's local secrets (no OpenBao dependency: env.ts imports this module).
/** The local synthetic sources and their role password keys in the local custody copy (.env). */
export const LAKE_SOURCES_LOCAL = {
  'synthetic-demo1': { L1: 'LAKE_DEMO1_R1_PASSWORD', L2: 'LAKE_DEMO1_R2_PASSWORD', L3: 'LAKE_DEMO1_R3_PASSWORD' },
  'synthetic-demo2': { L1: 'LAKE_DEMO2_R1_PASSWORD', L2: 'LAKE_DEMO2_R2_PASSWORD', L3: 'LAKE_DEMO2_R3_PASSWORD' },
} as const;
export const LAKE_SECRET_KEYS = ['LAKE_OWNER_PASSWORD', ...Object.values(LAKE_SOURCES_LOCAL).flatMap((r) => Object.values(r))] as const;
/** Files lake-synthetic mounts (`/run/secrets/<name>`): the owner password and one file per role. */
export const lakeSecretFiles = (env: Record<string, string | undefined>): Record<string, string> => ({
  lake_owner_password: env.LAKE_OWNER_PASSWORD!,
  ...Object.fromEntries(Object.values(LAKE_SOURCES_LOCAL).flatMap((roles) => Object.values(roles).map((k) => [k.replace(/^LAKE_(DEMO\d)_R(\d)_PASSWORD$/, (_m, d: string, n: string) => `lake_${d.toLowerCase()}_r${n}`), env[k]!]))),
});
export const CONNECTOR_LAKE_APPROLE_FILES = ['connector_lake_approle_role_id', 'connector_lake_approle_secret_id'];
