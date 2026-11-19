// Spec 042 AC13: files reported by this session's tool calls (reported by the instance) and the workspace export.
import { Button, Empty } from 'antd';
import { ReportedTag } from '../components/Timeline.tsx';
import { market } from '../api/market.ts';
import { zh } from '../i18n/zh.ts';

export function FilesPanel({ files, instanceId, onLocate }: { files: readonly { path: string; toolCallId: string }[]; instanceId: string | undefined; onLocate(toolCallId: string): void }) {
  return (
    <div data-testid="files-panel">
      {files.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={zh.wb.files.empty} />
      ) : (
        <>
          <div className="gl-meta">
            {zh.wb.files.hint} <ReportedTag />
          </div>
          {files.map((f) => (
            <div key={f.path}>
              <button type="button" className="gl-link-button gl-mono" data-testid="file-path" onClick={() => onLocate(f.toolCallId)}>
                {f.path}
              </button>
            </div>
          ))}
        </>
      )}
      {instanceId !== undefined ? (
        <Button size="small" style={{ marginTop: 8 }} href={market.exportUrl(instanceId)} data-testid="export-workspace">
          {zh.wb.files.export}
        </Button>
      ) : null}
    </div>
  );
}
