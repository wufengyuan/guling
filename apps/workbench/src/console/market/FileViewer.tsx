import { Alert, Typography } from 'antd';
import { escapeInvisible } from '../../text/invisible.ts';

/** Strict UTF-8 decode of base64 content; undefined when it is not valid UTF-8 (shown as binary). */
export function decodeUtf8(base64: string): { text: string; bytes: number } | { text: undefined; bytes: number } {
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), bytes: bytes.length };
  } catch {
    return { text: undefined, bytes: bytes.length };
  }
}

/**
 * Spec 045 AC5 (R145): one file of a reviewed version as plain text only — monospace, line numbers, invisible code points
 * shown as `\u{…}`, long lines wrapped; never Markdown or HTML (text nodes only). Not UTF-8 → "binary"; `sensitive` → no content.
 */
export function FileViewer({ path, sha256, file }: { path: string; sha256: string; file: { sensitive: boolean; base64: string | null } }) {
  if (file.sensitive || file.base64 === null) return <Alert type="warning" showIcon title="该文件含敏感数据命中，不显示内容" data-testid="file-sensitive" />;
  const d = decodeUtf8(file.base64);
  if (d.text === undefined) return <Alert type="info" showIcon title={`二进制文件（${d.bytes} 字节，杂凑 ${sha256.slice(0, 12)}…）`} data-testid="file-binary" />;
  const lines = escapeInvisible(d.text).split('\n');
  return (
    <div data-testid="file-viewer">
      <Typography.Text code>{path}</Typography.Text>
      <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', fontFamily: 'var(--mono, monospace)', fontSize: 12, maxHeight: 480, overflow: 'auto', background: 'rgba(0,0,0,0.03)', padding: 8, margin: '8px 0 0' }}>
        {lines.map((line, i) => (
          <div key={i} data-testid="file-line">
            <span style={{ display: 'inline-block', minWidth: 40, color: '#999', userSelect: 'none' }}>{i + 1}</span>
            {line}
          </div>
        ))}
      </pre>
    </div>
  );
}
