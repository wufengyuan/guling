// Spec 042 2026-11-23 (product audit P0-3): opening a session may first restart the member's personal instance with the
// changed plugin set (server: no turn running → recompose before the session opens). While the create call runs, the
// member's instances are polled and the progress is shown ("正在应用插件变更…" with the preparation phase).
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { ApiError, api, type Purpose, type Session } from '../api/client.ts';
import { market, type Instance } from '../api/market.ts';
import { zh } from '../i18n/zh.ts';

const T = zh.wb.plugins;

/** Spec 055: no `preset` → the server applies the member's default preset; `'default'` → explicitly the plain default. */
export type CreateOptions = { preset?: string; pluginDraftIds?: string[] };

/** The progress line for a create call from the polled instances of (space, purpose). */
export function creationProgress(before: Instance | undefined, now: Instance | undefined): string {
  const prep = now?.preparation;
  const phase = prep ? `（${T.phase[prep.phase] ?? prep.phase}${prep.total > 0 ? ` ${prep.step}/${prep.total}` : ''}）` : '';
  if (before !== undefined && (before.status === 'ready' || before.status === 'starting') && (now?.status === 'starting' || now?.preparation)) return `${zh.shell.applyingPlugins}${phase}`;
  if (before === undefined || before.status === 'stopped' || before.status === 'failed') return now === undefined && before === undefined ? zh.shell.startingInstance : `${zh.shell.startingInstance}${phase}`;
  return zh.shell.creating;
}

const pick = (list: Instance[] | undefined, spaceId: string, purpose: Purpose) => (list ?? []).find((i) => i.instanceClass === 'personal' && i.spaceId === spaceId && i.purpose === purpose);

export function useCreateSession(spaceId: string) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState<{ purpose: Purpose; before: Instance | undefined }>();
  const [error, setError] = useState<string>();
  const inFlight = useRef(false);
  const polled = useQuery({ queryKey: ['my-instances'], queryFn: market.myInstances, enabled: busy !== undefined, refetchInterval: busy !== undefined ? 1500 : false });
  const create = async (purpose: Purpose, options: CreateOptions = {}): Promise<Session | undefined> => {
    if (inFlight.current) return undefined;
    inFlight.current = true;
    setError(undefined);
    const before = pick(await market.myInstances().catch(() => undefined), spaceId, purpose);
    setBusy({ purpose, before });
    try {
      const s = await api.createSession(spaceId, purpose, { ...(options.preset === undefined ? {} : { preset: options.preset }), ...((options.pluginDraftIds ?? []).length > 0 ? { pluginDraftIds: options.pluginDraftIds } : {}) });
      void qc.invalidateQueries({ queryKey: ['sessions'] });
      void qc.invalidateQueries({ queryKey: ['my-plugins'] });
      void qc.invalidateQueries({ queryKey: ['my-instances'] });
      return s;
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
      return undefined;
    } finally {
      inFlight.current = false;
      setBusy(undefined);
    }
  };
  const progress = busy === undefined ? undefined : creationProgress(busy.before, pick(polled.data, spaceId, busy.purpose));
  return { create, busy: busy !== undefined, progress, error, clearError: () => setError(undefined) };
}
