import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge, Button, Empty, Layout, Select, Space, Tabs, message } from 'antd';
import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react';
import { consoleAccess } from '../api/admin.ts';
import { ApiError, api, type Me } from '../api/client.ts';
import { ApprovalList } from '../components/ApprovalList.tsx';
import { ConnectionBadge } from '../components/ConnectionBadge.tsx';
import { Conversation } from '../components/Conversation.tsx';
import { EvidencePanel } from '../components/EvidencePanel.tsx';
import { NewSessionDialog } from '../components/NewSessionDialog.tsx';
import { SessionList } from '../components/SessionList.tsx';
import { TERMINAL_EVENTS, type SessionEvent } from '../events/types.ts';
import { useSessionEvents } from '../events/useSessionEvents.ts';
import { zh } from '../i18n/zh.ts';
import { reduceEvents } from '../timeline/model.ts';

// Spec 007: the console is a separate bundle; ordinary members never download it.
const ConsoleApp = lazy(() => import('../console/ConsoleApp.tsx'));

export function Workbench({ me, onLogout }: { me: Me; onLogout(): void }) {
  const [view, setView] = useState<'workbench' | 'console'>(location.hash.startsWith('#/console') ? 'console' : 'workbench');
  const canManage = consoleAccess(me).any;
  const switchView = (v: 'workbench' | 'console') => {
    setView(v);
    history.replaceState(null, '', v === 'console' ? '#/console' : '#/');
  };
  const qc = useQueryClient();
  const [spaceId, setSpaceId] = useState<string | undefined>(me.currentSpaceId ?? me.spaces[0]?.id);
  const [sessionId, setSessionId] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [selectedTool, setSelectedTool] = useState<string>();
  const [tab, setTab] = useState('todos');

  const sessions = useQuery({ queryKey: ['sessions'], queryFn: api.sessions });
  // AC8: refresh every 30 s, on window focus, and on to-do events of the open session.
  const approvals = useQuery({ queryKey: ['approvals'], queryFn: () => api.approvals('pending'), refetchInterval: 30_000, refetchOnWindowFocus: true });
  const onEvent = useCallback(
    (e: SessionEvent) => {
      if (e.type === 'approval.requested' || e.type === 'approval.resolved' || TERMINAL_EVENTS.has(e.type)) void qc.invalidateQueries({ queryKey: ['approvals'] });
      if (e.type === 'user.message' || TERMINAL_EVENTS.has(e.type)) void qc.invalidateQueries({ queryKey: ['sessions'] });
    },
    [qc],
  );
  const stream = useSessionEvents(sessionId, onEvent);
  // AC10: a stream closed because the login ended leaves the workbench like any other 401.
  useEffect(() => {
    if (stream.ended === 'unauthenticated') onLogout();
    // Access to the space ended: refresh lists so its content disappears (the server already filters it).
    if (stream.ended === 'forbidden') {
      void qc.invalidateQueries({ queryKey: ['sessions'] });
      void qc.invalidateQueries({ queryKey: ['approvals'] });
    }
  }, [stream.ended, onLogout, qc]);
  const session = sessions.data?.find((s) => s.id === sessionId);
  const timeline = useMemo(() => reduceEvents(stream.events), [stream.events]);
  const tool = selectedTool === undefined ? undefined : timeline.turns.find((t) => t.tools.has(selectedTool))?.tools.get(selectedTool);

  const switchSpace = async (id: string) => {
    try {
      await api.setSpace(id);
      setSpaceId(id);
      setSessionId(undefined);
    } catch (e) {
      void message.error(e instanceof ApiError ? e.message : String(e));
    }
  };
  const logout = async () => {
    try {
      await api.logout();
      onLogout();
    } catch (e) {
      // Fail closed: do not pretend the session ended while its cookie may still be valid.
      if (e instanceof ApiError && e.status === 401) onLogout();
      else void message.error(e instanceof ApiError ? e.message : String(e));
    }
  };
  const closeSession = async (id: string) => {
    try {
      await api.closeSession(id);
    } catch (e) {
      void message.error(e instanceof ApiError ? e.message : String(e));
    } finally {
      void qc.invalidateQueries({ queryKey: ['sessions'] });
    }
  };

  return (
    <Layout style={{ height: '100%' }}>
      <Layout.Header style={{ display: 'flex', alignItems: 'center', gap: 24, paddingInline: 20 }}>
        <span className="gl-brand">
          {zh.product}
          <small>{zh.productSub}</small>
        </span>
        <span style={{ flex: 1 }} />
        {me.spaces.length > 0 ? (
          <Select
            data-testid="space-select"
            value={spaceId}
            style={{ minWidth: 180 }}
            options={me.spaces.map((s) => ({ value: s.id, label: s.name }))}
            onChange={(v) => void switchSpace(v)}
            aria-label={zh.space}
          />
        ) : null}
        {canManage ? (
          <Button size="small" onClick={() => switchView(view === 'console' ? 'workbench' : 'console')}>
            {view === 'console' ? '返回工作台' : '管理'}
          </Button>
        ) : null}
        <span style={{ color: '#d9e3df' }}>{me.member.displayName}</span>
        <Button size="small" onClick={() => void logout()}>
          {zh.logout}
        </Button>
      </Layout.Header>
      {view === 'console' && canManage ? (
        <Layout.Content style={{ minHeight: 0 }}>
          <Suspense fallback={null}>
            <ConsoleApp me={me} />
          </Suspense>
        </Layout.Content>
      ) : me.spaces.length === 0 || spaceId === undefined ? (
        <Layout.Content style={{ display: 'grid', placeItems: 'center' }}>
          <Empty description={zh.noSpace} />
        </Layout.Content>
      ) : (
        <Layout>
          <Layout.Sider width={280} style={{ padding: 12, overflow: 'auto', borderRight: '1px solid var(--rule)' }}>
            <Space style={{ width: '100%', justifyContent: 'space-between', marginBottom: 8 }}>
              <span className="gl-serif" style={{ color: 'var(--ink)' }}>
                {zh.sessions}
              </span>
              <Button type="primary" size="small" onClick={() => setCreating(true)}>
                {zh.newSession}
              </Button>
            </Space>
            <SessionList
              sessions={sessions.data ?? []}
              spaceId={spaceId}
              selectedId={sessionId}
              onSelect={(id) => {
                setSessionId(id);
                setSelectedTool(undefined);
              }}
              onClose={(id) => void closeSession(id)}
            />
          </Layout.Sider>
          <Layout.Content style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
            {session ? (
              <>
                <div style={{ padding: '8px 16px', borderBottom: '1px solid var(--rule)', display: 'flex', justifyContent: 'space-between' }}>
                  <span className="gl-serif">{session.title ?? zh.untitled}</span>
                  <ConnectionBadge status={stream.status} ended={stream.ended} onReconnect={stream.reconnect} />
                </div>
                <div style={{ flex: 1, minHeight: 0 }}>
                  <Conversation
                    session={session}
                    events={stream.events}
                    selectedTool={selectedTool}
                    onSelectTool={(id) => {
                      setSelectedTool(id);
                      setTab('evidence');
                    }}
                  />
                </div>
              </>
            ) : (
              <div style={{ display: 'grid', placeItems: 'center', flex: 1 }}>
                <Empty description={zh.pickSession} />
              </div>
            )}
          </Layout.Content>
          <Layout.Sider width={340} style={{ padding: '0 12px', overflow: 'auto', borderLeft: '1px solid var(--rule)' }}>
            <Tabs
              activeKey={tab}
              onChange={setTab}
              items={[
                { key: 'evidence', label: zh.evidence, children: <EvidencePanel tool={tool} /> },
                {
                  key: 'todos',
                  label: (
                    <Badge count={approvals.data?.length ?? 0} size="small" offset={[8, 0]} color="var(--cinnabar)">
                      {zh.todos}
                    </Badge>
                  ),
                  children: <ApprovalList approvals={approvals.data ?? []} sessions={sessions.data ?? []} onChanged={() => void approvals.refetch()} />,
                },
              ]}
            />
          </Layout.Sider>
        </Layout>
      )}
      <NewSessionDialog
        open={creating}
        spaceId={spaceId ?? ''}
        onCancel={() => setCreating(false)}
        onCreated={(s) => {
          setCreating(false);
          void qc.invalidateQueries({ queryKey: ['sessions'] });
          setSessionId(s.id);
        }}
      />
    </Layout>
  );
}
