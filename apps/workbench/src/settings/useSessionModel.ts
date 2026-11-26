// Spec 054: the model the composer shows — the session's own model (preset orchestrator, the member's default or the
// space default, fixed when the session opened), not the space default. Egress comes from 设置 › 模型's view; unknown
// is shown as "可能出域" (conservative).
import { useQuery } from '@tanstack/react-query';
import type { Session } from '../api/client.ts';
import { providersApi } from '../api/model-providers.ts';

export function useSessionModel(session: Session | undefined, route0: { name: string; egress: boolean } | undefined): { name: string; egress: boolean } | undefined {
  const own = session?.model ?? undefined;
  const differs = own !== undefined && own !== route0?.name;
  const view = useQuery({ queryKey: ['model-providers', session?.spaceId ?? ''], queryFn: () => providersApi.view(session!.spaceId), enabled: differs, retry: false, staleTime: 30_000 });
  if (!differs) return route0;
  const found = (view.data?.providers ?? []).flatMap((p) => p.models.map((m) => ({ m, p }))).find((x) => x.m.name === own);
  return found === undefined ? { name: own, egress: true } : { name: `${found.p.displayName} · ${found.m.backendModel}`, egress: found.m.egress };
}
