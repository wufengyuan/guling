import { Button, Empty, Typography } from 'antd';
import { useState } from 'react';
import { zh } from '../i18n/zh.ts';
import type { ToolCall } from '../timeline/model.ts';

const LIMIT = 2000;
const text = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2) ?? '');

/** AC7: input and output of the selected tool call, as delivered (already redacted); plain text only. */
export function EvidencePanel({ tool }: { tool: ToolCall | undefined }) {
  const [expanded, setExpanded] = useState(false);
  if (tool === undefined) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={zh.evidenceEmpty} />;
  const output = tool.output ?? '';
  const long = output.length > LIMIT;
  return (
    <div data-testid="evidence">
      <Typography.Text className="gl-mono" strong>
        {tool.name}
      </Typography.Text>
      <div className="gl-meta" data-testid="evidence-times">
        {new Date(tool.startedAt).toLocaleString('zh-CN', { hour12: false })} – {new Date(tool.updatedAt).toLocaleTimeString('zh-CN', { hour12: false })}
      </div>
      <div className="gl-meta">{zh.input}</div>
      <pre className="gl-pre">{text(tool.input)}</pre>
      <div className="gl-meta">{zh.output}</div>
      <pre className="gl-pre" data-testid="evidence-output">
        {long && !expanded ? `${output.slice(0, LIMIT)}…` : output}
      </pre>
      {long ? (
        <Button size="small" type="link" onClick={() => setExpanded((v) => !v)}>
          {expanded ? zh.collapse : zh.expand}
        </Button>
      ) : null}
    </div>
  );
}
