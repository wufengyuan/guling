// Spec 042 AC10: the right panel's "skill" tab — a skill's SKILL.md from the server (reviewed archive or workspace),
// never from session events; rendered by the restricted Markdown renderer. Personal skills are never read.
import { useQuery } from '@tanstack/react-query';
import { Alert, Empty, Spin, Tag } from 'antd';
import { ApiError } from '../api/client.ts';
import { market, type SessionSkill } from '../api/market.ts';
import { SafeMarkdown } from '../components/SafeMarkdown.tsx';
import { zh } from '../i18n/zh.ts';

export function SkillPanel({ sessionId, skill, titles }: { sessionId: string | undefined; skill: SessionSkill | undefined; titles?: ReadonlyMap<string, string> }) {
  const personal = skill?.source === 'personal';
  const q = useQuery({
    queryKey: ['skill-content', sessionId, skill?.source, skill?.name, skill?.plugin],
    queryFn: () => market.skillContent(sessionId!, { source: skill!.source, name: skill!.name, ...(skill!.plugin === undefined ? {} : { plugin: skill!.plugin }) }),
    enabled: sessionId !== undefined && skill !== undefined && !personal,
    retry: false,
    meta: { quiet: true },
  });
  if (skill === undefined || sessionId === undefined) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={zh.wb.skills.panelEmpty} />;
  return (
    <div data-testid="skill-panel">
      <div style={{ margin: '4px 0 8px' }}>
        <span className="gl-mono">/{skill.name}</span> <Tag>{zh.wb.skills.source[skill.source]}</Tag>
        {skill.plugin !== undefined ? <span className="gl-meta">{titles?.get(skill.plugin) ?? skill.plugin}</span> : null}
      </div>
      {personal ? (
        <Alert type="info" showIcon title={zh.wb.skills.personal} data-testid="skill-personal" />
      ) : q.isPending ? (
        <Spin />
      ) : q.isError ? (
        <Alert type="warning" showIcon title={q.error instanceof ApiError && q.error.code === 'skill-not-found' ? zh.wb.skills.notRecorded : q.error instanceof ApiError ? q.error.message : String(q.error)} />
      ) : (
        <>
          <div className="gl-meta" data-testid="skill-origin">
            {q.data.origin === 'archive' ? zh.wb.skills.fromArchive : zh.wb.skills.fromWorkspace}
          </div>
          <SafeMarkdown text={q.data.content} testId="skill-content" />
          {q.data.truncated ? <div className="gl-meta">内容过长，已截断</div> : null}
        </>
      )}
    </div>
  );
}
