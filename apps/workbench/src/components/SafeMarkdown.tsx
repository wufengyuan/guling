// Spec 042 AC5 / AC10 (design 2.3): a restricted Markdown renderer for untrusted text (plugin README, SKILL.md). It only
// produces React elements and text nodes: no `dangerouslySetInnerHTML`, no `a[href]`, no `img`; links show as
// "text（address）", raw HTML shows as text. The parser is line based and linear in its input (security review L6);
// bidirectional controls and zero-width characters are removed first (spec 045: the shared list of `text/invisible.ts`).
import { Fragment, type ReactNode } from 'react';
import { stripInvisible } from '../text/invisible.ts';

export const MD_MAX_BYTES = 64 * 1024;
const MAX_BLOCKS = 2000;

type Block =
  | { kind: 'h'; level: number; text: string }
  | { kind: 'p'; text: string }
  | { kind: 'ul' | 'ol'; items: string[] }
  | { kind: 'quote'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'table'; rows: string[][] }
  | { kind: 'hr' };

export function parseBlocks(input: string, options: { breaks?: boolean } = {}): { blocks: Block[]; truncated: boolean } {
  let text = stripInvisible(input);
  let truncated = false;
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > MD_MAX_BYTES) {
    // Security review I2: cut by UTF-8 bytes (not UTF-16 units); a split trailing character is dropped.
    text = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, MD_MAX_BYTES)).replace(/\uFFFD$/, '');
    truncated = true;
  }
  const lines = text.split(/\r?\n/);
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    if (blocks.length >= MAX_BLOCKS) {
      truncated = true;
      break;
    }
    const line = lines[i]!;
    if (/^\s*$/.test(line)) {
      i++;
      continue;
    }
    if (line.startsWith('```')) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.startsWith('```')) body.push(lines[i++]!);
      i++;
      blocks.push({ kind: 'code', text: body.join('\n') });
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      blocks.push({ kind: 'h', level: h[1]!.length, text: h[2]! });
      i++;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ kind: 'hr' });
      i++;
      continue;
    }
    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i]!)) body.push(lines[i++]!.replace(/^\s*>\s?/, ''));
      blocks.push({ kind: 'quote', text: body.join(' ') });
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const items: string[] = [];
      while (i < lines.length && (ordered ? /^\s*\d+[.)]\s+/ : /^\s*[-*+]\s+/).test(lines[i]!)) items.push(lines[i++]!.replace(ordered ? /^\s*\d+[.)]\s+/ : /^\s*[-*+]\s+/, ''));
      blocks.push({ kind: ordered ? 'ol' : 'ul', items });
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]!)) {
        const cells = lines[i++]!.trim().slice(1, -1).split('|').map((c) => c.trim());
        if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
        rows.push(cells.slice(0, 20));
      }
      blocks.push({ kind: 'table', rows });
      continue;
    }
    const body: string[] = [];
    while (i < lines.length && !/^\s*$/.test(lines[i]!) && !/^(#{1,6}\s|```|\s*>|\s*[-*+]\s+|\s*\d+[.)]\s+|\s*\|)/.test(lines[i]!)) body.push(lines[i++]!);
    if (body.length === 0) body.push(lines[i++]!);
    blocks.push({ kind: 'p', text: body.join(options.breaks ? '\n' : ' ') });
  }
  return { blocks, truncated };
}

/**
 * Inline: `code`, **strong**, *em* / _em_, [text](address) as plain text; everything else verbatim text. Each closing
 * search that fails disables that token for the rest of the line, so the scan stays linear (security review L6).
 */
const word = (ch: string | undefined) => ch !== undefined && /[\p{L}\p{N}_]/u.test(ch);

export function inline(text: string, key: string, renderText?: (text: string, key: string) => ReactNode): ReactNode[] {
  const out: ReactNode[] = [];
  const none = new Set<string>();
  let buf = '';
  let n = 0;
  const flush = () => {
    if (buf !== '') out.push(renderText === undefined ? buf : renderText(buf, `${key}-t${n++}`));
    buf = '';
  };
  const find = (token: string, from: number): number => {
    if (none.has(token)) return -1;
    const at = text.indexOf(token, from);
    if (at < 0) none.add(token);
    return at;
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '`') {
      const end = find('`', i + 1);
      if (end > i) {
        flush();
        out.push(<code key={`${key}-${n++}`}>{text.slice(i + 1, end)}</code>);
        i = end + 1;
        continue;
      }
    } else if (c === '*' && text[i + 1] === '*') {
      const end = find('**', i + 2);
      if (end > i + 1) {
        flush();
        out.push(<strong key={`${key}-${n++}`}>{text.slice(i + 2, end)}</strong>);
        i = end + 2;
        continue;
      }
    } else if ((c === '*' || c === '_') && !(c === '_' && word(text[i - 1])) && text[i + 1] !== undefined && !/\s/.test(text[i + 1]!)) {
      // Spec 042 2026-11-23: an intraword underscore is literal (`mcp__x__y`, `snake_case`), as in CommonMark.
      let end = find(c, i + 1);
      // Bounded look-ahead keeps the scan linear in practice (security review L6).
      if (c === '_') {
        for (let k = 0; end > i && word(text[end + 1]) && k < 16; k++) end = text.indexOf('_', end + 1);
        if (end > i && word(text[end + 1])) end = -1;
      }
      if (end > i + 1 && !/\s/.test(text[end - 1]!)) {
        flush();
        out.push(<em key={`${key}-${n++}`}>{text.slice(i + 1, end)}</em>);
        i = end + 1;
        continue;
      }
    } else if (c === '[') {
      const close = find('](', i + 1);
      const end = close > i ? find(')', close + 2) : -1;
      if (close > i && end > close) {
        flush();
        out.push(<span key={`${key}-${n++}`} className="gl-md-link">{`${text.slice(i + 1, close)}（${text.slice(close + 2, end)}）`}</span>);
        i = end + 1;
        continue;
      }
    }
    buf += c;
    i++;
  }
  flush();
  return out;
}

/**
 * `breaks` keeps single line breaks inside paragraphs (chat replies); `renderText` renders plain text runs (replies use
 * it for handle markers). Code spans and fences are always verbatim.
 */
export function SafeMarkdown({ text, testId, breaks = false, renderText }: { text: string; testId?: string; breaks?: boolean; renderText?: (text: string, key: string) => ReactNode }) {
  const { blocks, truncated } = parseBlocks(text, { breaks });
  const il = (t: string, k: string) => inline(t, k, renderText);
  return (
    <div className="gl-md" data-testid={testId ?? 'safe-markdown'}>
      {blocks.map((b, i) => {
        const k = `b${i}`;
        switch (b.kind) {
          case 'h': {
            const Tag = (`h${Math.min(b.level + 2, 6)}`) as 'h3';
            return <Tag key={k}>{il(b.text, k)}</Tag>;
          }
          case 'p':
            return <p key={k}>{il(b.text, k)}</p>;
          case 'ul':
            return <ul key={k}>{b.items.map((it, j) => <li key={j}>{il(it, `${k}-${j}`)}</li>)}</ul>;
          case 'ol':
            return <ol key={k}>{b.items.map((it, j) => <li key={j}>{il(it, `${k}-${j}`)}</li>)}</ol>;
          case 'quote':
            return <blockquote key={k}>{il(b.text, k)}</blockquote>;
          case 'code':
            return <pre key={k} className="gl-pre">{b.text}</pre>;
          case 'table':
            return (
              <table key={k}>
                <tbody>
                  {b.rows.map((r, j) => (
                    <tr key={j}>{r.map((c, x) => <td key={x}>{il(c, `${k}-${j}-${x}`)}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            );
          case 'hr':
            return <hr key={k} />;
          default:
            return <Fragment key={k} />;
        }
      })}
      {truncated ? <div className="gl-meta">内容过长，已截断</div> : null}
    </div>
  );
}
