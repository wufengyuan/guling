// Spec 042 2026-11-23 (product audit P1-11): the session title shown in the sidebar and the header. The server stores the
// first message's first 40 characters; a scripted directive (`[[call:tool {...}]]`, `[[say:…]]`) is not a title — the
// remaining text is used, or "调用 <tool>" when nothing remains.
import { zh } from '../i18n/zh.ts';

const DIRECTIVE = /\[\[(call|say):\*?([A-Za-z0-9_.@/-]*)[^\]]*\]?\]?/g;
const MAX = 28;

export function displayTitle(title: string | null | undefined): string {
  if (title === null || title === undefined || title.trim() === '') return zh.untitled;
  let tool: string | undefined;
  const rest = title.replace(DIRECTIVE, (_m, kind: string, name: string) => {
    if (tool === undefined && kind === 'call' && name !== '') tool = name;
    return ' ';
  }).replace(/\s+/g, ' ').trim();
  const text = rest !== '' ? rest : tool !== undefined ? `调用 ${tool}` : zh.untitled;
  return [...text].length > MAX ? `${[...text].slice(0, MAX).join('')}…` : text;
}

/** "8天", "3小时", "刚刚" — the sidebar's relative age (DSH). */
export function relativeAge(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)}分钟`;
  if (s < 86_400) return `${Math.floor(s / 3600)}小时`;
  if (s < 86_400 * 30) return `${Math.floor(s / 86_400)}天`;
  return `${Math.floor(s / (86_400 * 30))}个月`;
}
