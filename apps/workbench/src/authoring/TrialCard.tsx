// Spec 043 AC6 / AC13: the non-blocking "试用" card. The path comes from the instance (a plugin can forge it): the card
// says so; the real controls are the packing sandbox, the scan and the trial rules on the server.
import { Button, Space, Tag, message } from 'antd';
import { useState } from 'react';
import { authoring, codeText } from '../api/authoring.ts';
import { ApiError } from '../api/client.ts';
import { ReportedTag } from '../components/Timeline.tsx';
import { useNow } from '../components/time.ts';
import { zh } from '../i18n/zh.ts';
import { LoadStatusTag, usePluginLoadStatus } from '../plugins/PluginsPage.tsx';

const T = zh.authoring;

/** Spec 053: the progress of a trial the agent's install_bundle started by itself (no click). */
export const AUTO_STATE: Record<string, string> = { packing: '正在打包…', scanning: '正在扫描…', ready: '已加入试用：创作实例空闲后重建并加载，右侧"开始"页会出现它的磁贴', rejected: '没有通过打包或扫描' };

export function TrialCard({ sessionId, step, onStarted, auto }: { sessionId: string; step: { requestId: string; path: string; expiresAt: string }; onStarted?: (draftId: string) => void; auto?: { state: string; codes?: string[] } }) {
  const [clicked, setState] = useState<'open' | 'busy' | 'started' | 'ignored'>('open');
  // Spec 053: started by the agent's own install_bundle — no buttons, the automatic progress instead.
  const state = auto !== undefined ? 'started' : clicked;
  const now = useNow(15_000);
  const expired = Date.parse(step.expiresAt) <= now;
  // Spec 051 revision (item 4): once the trial started, the authoring instance's own plugin list (DSH's load phase and
  // startup diagnostic) — in an authoring instance these are the member's drafts and trials.
  const load = usePluginLoadStatus(state === 'started' ? sessionId : undefined);
  const accept = async () => {
    setState('busy');
    try {
      const d = await authoring.requestTrial(sessionId, { path: step.path, requestId: step.requestId });
      setState('started');
      onStarted?.(d.id);
    } catch (e) {
      setState('open');
      void message.error(e instanceof ApiError ? e.message : String(e));
    }
  };
  return (
    <div className="gl-step" data-testid="trial-card">
      <Space wrap>
        <Tag color="processing">{T.trialCard}</Tag>
        <span className="gl-mono">{step.path}</span>
        <ReportedTag />
        {state === 'ignored' ? <span className="gl-meta">{T.ignored}</span> : null}
        {state === 'started' ? (
          <span className="gl-meta" data-testid="trial-started">
            {auto !== undefined ? `自动试用：${AUTO_STATE[auto.state] ?? auto.state}` : T.trialStarted}
          </span>
        ) : null}
        {auto?.state === 'rejected' ? (auto.codes ?? []).map((c) => <Tag key={c} color="red">{codeText(c)}</Tag>) : null}
        {state === 'open' || state === 'busy' ? (
          <>
            <Button size="small" type="primary" data-testid="trial-accept" loading={state === 'busy'} disabled={expired} onClick={() => void accept()}>
              {T.trial}
            </Button>
            <Button size="small" data-testid="trial-ignore" onClick={() => setState('ignored')}>
              {T.ignore}
            </Button>
          </>
        ) : null}
        {expired && state === 'open' ? <span className="gl-meta">{T.expired}</span> : null}
      </Space>
      {state === 'started' && (load.data?.plugins.length ?? 0) > 0 ? (
        <div data-testid="trial-load-status" style={{ marginTop: 6 }}>
          {load.data!.plugins.map((x) => (
            <div key={x.packageName} className="gl-meta">
              <span className="gl-mono">{x.packageName}</span> <LoadStatusTag status={x} />
              {x.phase === 'failed' && x.diagnostic ? <span style={{ wordBreak: 'break-word' }}>{x.diagnostic.slice(0, 300)}</span> : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
