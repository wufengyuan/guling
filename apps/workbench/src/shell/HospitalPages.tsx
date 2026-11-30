// Spec 057 P0 part 2: the main column of the hospital navigation's own entries. 我的患者 is the patient plugin's entry
// (a card until the plugin lands), 资料库 links the existing artifacts and knowledge views, 任务历史 lists the member's
// sessions by space; 重点关注, 智能体空间, AI-MDT and 移动驾驶舱 are placeholders with what they will be.
import { Button } from 'antd';
import { useState, type ReactNode } from 'react';
import type { MySpace, Session } from '../api/client.ts';
import { ArtifactsPanel } from '../artifacts/ArtifactsPanel.tsx';
import { SessionList } from '../components/SessionList.tsx';
import type { HospitalPage } from '../nav/route.ts';
import { IconFile } from '../components/icons.tsx';
import { IconLibrary } from './hospital-icons.tsx';

const TITLE: Record<HospitalPage, string> = {
  patients: '我的患者',
  bookmarks: '重点关注',
  library: '资料库',
  history: '任务历史',
  agents: '智能体空间',
  mdt: 'AI-MDT 多学科会诊',
  cockpit: '移动驾驶舱',
};

/** What each placeholder will become (requirements draft 057: H-10, H-32, H-70, H-80, H-98). */
const SOON: Partial<Record<HospitalPage, { lead: string; detail: string; tag: string }>> = {
  patients: {
    tag: '将以插件提供',
    lead: '患者列表、风险总览与今日随访将由「患者插件」提供。',
    detail: '插件接入后，这里按 住院 / 门诊 / 急诊 列出你负责的患者（去标识显示），选中患者即可把上下文带入新任务。患者数据只经数据插件与古灵的权限、留痕边界读取。',
  },
  bookmarks: {
    tag: '即将提供',
    lead: '收藏对话中的 AI 产出，集中在这里查看。',
    detail: '在回答下方点「收藏」即可加入重点关注；标题中的患者只显示去标识名。',
  },
  agents: {
    tag: '即将提供',
    lead: '智能体是独立、封闭的任务空间：进入后对话收敛、不跑偏，随时退出回到主对话。',
    detail: '例如病历润色、质控预检、交班摘要；每个智能体写明边界（如「只做措辞与结构规范化，不改变临床事实与诊断」）。',
  },
  mdt: {
    tag: '即将提供',
    lead: '针对一位患者组织 AI 专科医师会诊，古灵担任会诊秘书。',
    detail: '数据来源与授权在会诊开场列明，全程留痕；会诊小结与医嘱建议均为草稿，需主管医师确认。',
  },
  cockpit: {
    tag: '暂不提供',
    lead: '把会话中的报表推送到移动驾驶舱。',
    detail: '推送到院内 IM 或移动端属于跨系统写出，需经出域网关与审计，将在后续版本提供。',
  },
};

function Card({ title, children, testId }: { title: ReactNode; children: ReactNode; testId?: string }) {
  return (
    <div className="gl-card gl-h-card" data-testid={testId}>
      <div className="gl-h-card-title">{title}</div>
      {children}
    </div>
  );
}

export interface HospitalPageProps {
  page: HospitalPage;
  spaces: MySpace[];
  sessions: Session[];
  selectedSessionId: string | undefined;
  /** Whether the member may manage a knowledge base (tenant admin or a space owner): the console's 知识库. */
  canKnowledge: boolean;
  onDiscover(): void;
  onKnowledge(): void;
  onSession(id: string): void;
  onCloseSession(id: string): void;
}

export function HospitalPageView(p: HospitalPageProps) {
  const [artifacts, setArtifacts] = useState(false);
  const soon = SOON[p.page];
  let body: ReactNode;
  if (soon !== undefined) {
    body = (
      <Card testId="hospital-soon" title={<>{TITLE[p.page]}<span className="gl-chip" style={{ marginLeft: 8 }}>{soon.tag}</span></>}>
        <p style={{ margin: '4px 0 6px' }}>{soon.lead}</p>
        <p className="gl-meta" style={{ margin: 0 }}>{soon.detail}</p>
        {p.page === 'patients' ? (
          <Button size="small" style={{ marginTop: 12 }} onClick={p.onDiscover} data-testid="patients-discover">
            浏览插件市场
          </Button>
        ) : null}
      </Card>
    );
  } else if (p.page === 'library') {
    body = (
      <div className="gl-h-grid">
        <Card testId="library-artifacts" title={<><IconFile /> 产物</>}>
          <p className="gl-meta" style={{ margin: '4px 0 12px' }}>你在会话中保存的成果，以及本空间、本院已发布的产物。</p>
          <Button size="small" onClick={() => setArtifacts(true)} data-testid="library-open-artifacts">
            打开产物
          </Button>
        </Card>
        <Card testId="library-knowledge" title={<><IconLibrary /> 知识库</>}>
          <p className="gl-meta" style={{ margin: '4px 0 12px' }}>指南、规范与宣教资料。会话中古灵按空间检索并标注引用依据。</p>
          {p.canKnowledge ? (
            <Button size="small" onClick={p.onKnowledge} data-testid="library-open-knowledge">
              管理知识库
            </Button>
          ) : (
            <span className="gl-meta">知识库由空间负责人维护。</span>
          )}
        </Card>
        <ArtifactsPanel open={artifacts} onClose={() => setArtifacts(false)} />
      </div>
    );
  } else if (p.page === 'history') {
    const withSessions = p.spaces.filter((s) => p.sessions.some((x) => x.spaceId === s.id));
    body = withSessions.length === 0 ? (
      <div className="gl-meta">还没有任务。</div>
    ) : (
      <div data-testid="history-list">
        {withSessions.map((s) => (
          <div key={s.id} className="gl-h-history">
            <div className="gl-h-history-space">{s.name}</div>
            <SessionList sessions={p.sessions} spaceId={s.id} selectedId={p.selectedSessionId} onSelect={p.onSession} onClose={p.onCloseSession} defaultPurpose={s.defaultPurpose} />
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="gl-h-page" data-testid={`hospital-page-${p.page}`}>
      <h2 className="gl-h-title">{TITLE[p.page]}</h2>
      {body}
    </div>
  );
}
