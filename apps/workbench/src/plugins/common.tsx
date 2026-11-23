// Spec 042 AC7: shared pieces of the plugin pages — impact notices from a server preview, and "立即重启" with the
// preparation progress of the member's personal instance (polled every 2 s).
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Popconfirm, Space, message } from 'antd';
import { useState } from 'react';
import { ApiError } from '../api/client.ts';
import { market, type InstallImpact, type Instance } from '../api/market.ts';
import { zh } from '../i18n/zh.ts';

const T = zh.wb.plugins;

export function ImpactNotice({ impact }: { impact: InstallImpact | undefined }) {
  if (impact === undefined) return null;
  return (
    <div data-testid="impact">
      {impact.rebuildOnNextStart ? <Alert type="warning" showIcon title={T.impact.rebuild} data-testid="impact-rebuild" style={{ marginBottom: 6 }} /> : null}
      <Alert type="info" showIcon title={impact.rebuildOnNextStart || impact.executable ? T.impact.restart : T.impact.none} style={{ marginBottom: 6 }} />
      {impact.affectedInstances !== undefined && impact.affectedInstances > 0 ? <div className="gl-meta">{T.impact.instances(impact.affectedInstances)}</div> : null}
    </div>
  );
}

const live = (i: Instance) => i.status === 'starting' || i.status === 'ready' || i.status === 'draining';
const ofSpace = (all: Instance[] | undefined, spaceId: string) => (all ?? []).filter((i) => i.instanceClass === 'personal' && i.spaceId === spaceId);
const allReady = (list: Instance[]) => list.filter(live).length > 0 && list.filter(live).every((i) => i.status === 'ready' && (i.preparation === null || i.preparation === undefined));

/** Personal instances of the caller in a space (running or keeping data); `poll` decides the 2 s refresh from the latest data. */
export function useMyInstances(spaceId: string, poll: (list: Instance[], updatedAt: number) => boolean = () => false) {
  return useQuery({
    queryKey: ['my-instances'],
    queryFn: market.myInstances,
    refetchInterval: (q) => (poll(ofSpace(q.state.data, spaceId), q.state.dataUpdatedAt) ? 2000 : false),
    select: (all: Instance[]) => ofSpace(all, spaceId),
  });
}

/**
 * "立即重启" for the space's running personal instances, then the preparation progress until every instance is ready
 * again after the restart call returned (or one failed). Everything shown is derived from the polled instances.
 */
export function RestartControl({ spaceId, compact = false }: { spaceId: string; compact?: boolean }) {
  const qc = useQueryClient();
  const [watching, setWatching] = useState(false);
  // When the restart call returned: only instance data fetched after it can say "ready again".
  const [returnedAt, setReturnedAt] = useState<number>();
  const settled = (list: Instance[], updatedAt: number) => (returnedAt !== undefined && updatedAt > returnedAt && allReady(list)) || list.some((i) => i.status === 'failed');
  const instances = useMyInstances(spaceId, (list, updatedAt) => watching && !settled(list, updatedAt));
  const list = instances.data ?? [];
  const running = list.filter(live);
  const preparing = running.find((i) => i.preparation !== null && i.preparation !== undefined);
  const failed = list.some((i) => i.status === 'failed');
  const done = watching && settled(list, instances.dataUpdatedAt);
  const restart = () => {
    setReturnedAt(undefined);
    setWatching(true);
    // The call may answer only once the instance is up again: polling runs meanwhile, so the progress shows.
    Promise.all(running.map((i) => market.restart(i.id)))
      .then(() => {
        setReturnedAt(Date.now());
        void qc.invalidateQueries({ queryKey: ['my-plugins'] });
        // Spec 042 2026-11-23 (P1-11): sessions a restart interrupted must not keep showing "进行中".
        void qc.invalidateQueries({ queryKey: ['sessions'] });
      })
      .catch((e: unknown) => {
        setWatching(false);
        void message.error(e instanceof ApiError ? e.message : String(e));
      })
      .finally(() => void qc.invalidateQueries({ queryKey: ['my-instances'] }));
  };
  if (running.length === 0 && !watching) return compact ? null : <span className="gl-meta">{T.nextSession}</span>;
  return (
    <Space data-testid="restart-control" wrap>
      <Popconfirm title={T.runningTurn} onConfirm={restart} okText={T.restartNow} cancelText={zh.cancel}>
        <Button size="small" type="primary" disabled={watching && !done} data-testid="restart-now">
          {T.restartNow}
        </Button>
      </Popconfirm>
      {watching && !done && preparing?.preparation ? (
        <span className="gl-meta" data-testid="restart-progress">
          {T.preparing(T.phase[preparing.preparation.phase] ?? preparing.preparation.phase, preparing.preparation.step, preparing.preparation.total)}
        </span>
      ) : null}
      {done && !failed ? (
        <span className="gl-meta" data-testid="restart-ready">
          {T.ready}
        </span>
      ) : null}
      {done && failed ? <span className="gl-meta">{T.failed}</span> : null}
    </Space>
  );
}
