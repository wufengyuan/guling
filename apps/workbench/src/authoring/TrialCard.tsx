// Spec 043 AC6 / AC13: the non-blocking "试用" card. The path comes from the instance (a plugin can forge it): the card
// says so; the real controls are the packing sandbox, the scan and the trial rules on the server.
import { Button, Space, Tag, message } from 'antd';
import { useState } from 'react';
import { authoring } from '../api/authoring.ts';
import { ApiError } from '../api/client.ts';
import { ReportedTag } from '../components/Timeline.tsx';
import { useNow } from '../components/time.ts';
import { zh } from '../i18n/zh.ts';

const T = zh.authoring;

export function TrialCard({ sessionId, step, onStarted }: { sessionId: string; step: { requestId: string; path: string; expiresAt: string }; onStarted?: (draftId: string) => void }) {
  const [state, setState] = useState<'open' | 'busy' | 'started' | 'ignored'>('open');
  const now = useNow(15_000);
  const expired = Date.parse(step.expiresAt) <= now;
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
            {T.trialStarted}
          </span>
        ) : null}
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
    </div>
  );
}
