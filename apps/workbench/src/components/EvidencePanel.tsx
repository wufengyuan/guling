import { useQuery } from '@tanstack/react-query';
import { Button, Empty, Typography } from 'antd';
import { useState } from 'react';
import { isDataEvidence, noEvidence, type DataEvidence, type EvidenceSource } from '../evidence/source.ts';
import { zh } from '../i18n/zh.ts';
import type { ToolCall } from '../timeline/model.ts';
import { HandleText } from './HandleText.tsx';
import { RevealedList } from './RevealedList.tsx';
import { ReportedTag } from './Timeline.tsx';

const LIMIT = 2000;
const text = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2) ?? '');

/**
 * AC7 (spec 006): input and output of the selected tool call, as delivered (already redacted); plain text only.
 * Spec 042 AC12: in a personal instance's session the call is labelled as reported by the instance (not evidence), and
 * a call whose event says `reportedBy: 'instance'` is labelled so whatever the session DTO reports; the "数据证据" section renders only what an `EvidenceSource` minted (the data gateway's audit, 9.6) — never events.
 */
export function EvidencePanel({ tool, personal: personalSession = false, sessionId, source = noEvidence }: { tool: ToolCall | undefined; personal?: boolean; sessionId?: string; source?: EvidenceSource }) {
  const [expanded, setExpanded] = useState(false);
  // Security review M3: the persisted event mark decides on its own (a stopped instance must not drop the label).
  const personal = personalSession || tool?.reportedBy === 'instance';
  const data = useQuery({
    queryKey: ['evidence', sessionId, tool?.toolCallId],
    queryFn: () => source.forToolCall(sessionId ?? '', tool?.toolCallId ?? ''),
    enabled: personal && tool !== undefined && sessionId !== undefined,
    retry: false,
  });
  if (tool === undefined) return (
    <>
      <RevealedList />
      <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={zh.evidenceEmpty} />
    </>
  );
  const output = tool.output ?? '';
  const long = output.length > LIMIT;
  const records: DataEvidence[] = (data.data ?? []).filter(isDataEvidence);
  return (
    <div data-testid="evidence">
      <RevealedList />
      {personal ? (
        <div className="gl-meta" data-testid="evidence-tool-section">
          {zh.wb.evidence.toolSection} <ReportedTag />
          <div>{zh.wb.evidence.notEvidence}</div>
        </div>
      ) : null}
      <Typography.Text className="gl-mono" strong>
        {tool.name}
      </Typography.Text>
      <div className="gl-meta" data-testid="evidence-times">
        {new Date(tool.startedAt).toLocaleString('zh-CN', { hour12: false })} – {new Date(tool.updatedAt).toLocaleTimeString('zh-CN', { hour12: false })}
      </div>
      <div className="gl-meta">{zh.input}</div>
      <pre className="gl-pre">
        <HandleText text={text(tool.input)} />
      </pre>
      <div className="gl-meta">{zh.output}</div>
      <pre className="gl-pre" data-testid="evidence-output">
        <HandleText text={long && !expanded ? `${output.slice(0, LIMIT)}…` : output} />
      </pre>
      {long ? (
        <Button size="small" type="link" onClick={() => setExpanded((v) => !v)}>
          {expanded ? zh.collapse : zh.expand}
        </Button>
      ) : null}
      {personal ? (
        <div data-testid="data-evidence">
          <div className="gl-serif" style={{ marginTop: 12 }}>
            {zh.wb.evidence.dataSection}
          </div>
          {data.isError ? (
            <div className="gl-meta" data-testid="data-evidence-unavailable">
              {zh.wb.evidence.unavailable}
            </div>
          ) : records.length === 0 ? (
            <div className="gl-meta" data-testid="data-evidence-empty">
              {zh.wb.evidence.noData}
            </div>
          ) : (
            records.map((r, i) => (
              <div key={i} className="gl-step">
                <span className="gl-mono">{r.tool}</span>
                {r.records.map((x, j) => (
                  <div key={j} className="gl-meta">
                    {x.label}：{x.value}
                  </div>
                ))}
              </div>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}
