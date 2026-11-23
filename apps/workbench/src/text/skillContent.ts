// Spec 042 2026-11-23 (product audit P0-4): DSH's skill tool output is `<skill_content name=…>` with a `<skill_resources>`
// block (the instance's internal base directory and DSH's English guidance) and `<skill_instructions>`. The workbench never
// shows the wrapper, the resources block or instance-internal paths: a skill load reads as "已加载 skill /name" with its
// title and description, and the SKILL.md opens in the right panel (from the server, not from these events).

export interface SkillLoad {
  name: string;
  /** First Markdown heading of the instructions (DSH puts the SKILL.md body there). */
  title?: string;
  /** First paragraph after the heading (plain text). */
  summary?: string;
  /** The instructions text without the wrapper and resources block, internal paths stripped. */
  instructions: string;
}

const BLOCK = /<skill_content\b[^>]*>[\s\S]*?(?:<\/skill_content>|$)/g;
const NAME = /<skill_content\b[^>]*\bname="([^"]{1,128})"/;
// Instance-internal locations: the kernel home, the profile and the sandbox mount roots. Never shown to members.
const INTERNAL_PATH = /(?:\/inst\/[^\s"'`<>）)]*|\/data\/ws\/[^\s"'`<>）)]*|\/home\/dsh\/[^\s"'`<>）)]*|\b(?:DSH_HOME|DSH_AGENTS_HOME)\b[^\s"'`<>）)]*)/g;

export const INTERNAL_PATH_LABEL = '（实例内部路径）';

/** Replaces instance-internal paths with a neutral label. */
export function stripInternalPaths(text: string): string {
  return text.replace(INTERNAL_PATH, INTERNAL_PATH_LABEL);
}

/** Parses one skill tool output; undefined when it is not a `<skill_content>` block. */
export function parseSkillLoad(output: string | undefined, fallbackName = ''): SkillLoad | undefined {
  if (output === undefined || !output.includes('<skill_content')) return undefined;
  const name = NAME.exec(output)?.[1] ?? fallbackName;
  const instr = /<skill_instructions>([\s\S]*?)(?:<\/skill_instructions>|$)/.exec(output)?.[1];
  const body = stripInternalPaths(
    (instr ?? output.replace(/<skill_resources>[\s\S]*?(?:<\/skill_resources>|$)/g, '').replace(/<\/?skill_[a-z_]+\b[^>]*>/g, '')).trim(),
  );
  const lines = body.split('\n');
  const heading = lines.findIndex((l) => /^#{1,6}\s+\S/.test(l));
  const title = heading >= 0 ? lines[heading]!.replace(/^#{1,6}\s+/, '').trim() : undefined;
  const rest = lines.slice(heading + 1);
  const start = rest.findIndex((l) => l.trim() !== '' && !/^#{1,6}\s/.test(l));
  let summary: string | undefined;
  if (start >= 0) {
    const para: string[] = [];
    for (const l of rest.slice(start)) {
      if (l.trim() === '' || /^#{1,6}\s/.test(l)) break;
      para.push(l.trim());
    }
    summary = para.join(' ').replace(/\*\*|__|`/g, '').slice(0, 200);
  }
  return { name, ...(title === undefined ? {} : { title }), ...(summary === undefined || summary === '' ? {} : { summary }), instructions: body };
}

/**
 * Reply text for display: a `<skill_content>` block echoed into a reply becomes a one-line mention, internal paths are
 * replaced. Display only — the event stream is unchanged.
 */
export function cleanReply(text: string): string {
  if (text === '') return text;
  const replaced = text.replace(BLOCK, (block) => `〔已加载 skill /${NAME.exec(block)?.[1] ?? ''}〕`);
  return stripInternalPaths(replaced);
}
