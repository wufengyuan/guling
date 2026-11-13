// Traceability checks between requirements (PRD / NFR) and the roadmap.

export interface TraceProblem {
  kind: 'undefined-id' | 'unplanned-id' | 'step-missing' | 'step-not-listing-id';
  id: string;
  detail: string;
}

const DEF_RE = /^###\s+((?:REQ|NFR)-[A-Z]+-\d{3})\b/gm;

/** IDs defined as `### REQ-XXX-NNN` / `### NFR-XXX-NNN` headings. */
export function definedIds(markdown: string): string[] {
  return [...markdown.matchAll(DEF_RE)].map((m) => m[1]!);
}

/**
 * Expands references such as `REQ-KER-002/005/008`, `NFR-UPG-001/002`, `NFR-PERF-*`
 * (wildcard, resolved against `known`) into individual IDs.
 */
export function expandRefs(text: string, known: string[]): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b(REQ|NFR)-([A-Z]+)-(\*|\d{3}(?:\/\d{3})*)/g)) {
    const [, kind, domain, nums] = m;
    const prefix = `${kind}-${domain}-`;
    if (nums === '*') {
      for (const id of known) if (id.startsWith(prefix)) out.add(id);
    } else {
      for (const n of nums!.split('/')) out.add(prefix + n);
    }
  }
  return [...out];
}

export interface RoadmapStep {
  step: string;
  refs: string[];
}

/** Parses roadmap table rows `| 1.10 ◆ | 内容 | REQ… | 完成标准 | 状态 |`. */
export function parseRoadmap(markdown: string, known: string[]): RoadmapStep[] {
  const steps: RoadmapStep[] = [];
  for (const line of markdown.split('\n')) {
    const cells = line.split('|').map((c) => c.trim());
    const stepCell = cells[1];
    if (stepCell === undefined) continue;
    const step = /^(\d+\.\d+[a-z]?)/.exec(stepCell)?.[1];
    if (step === undefined) continue;
    steps.push({ step, refs: expandRefs(cells[3] ?? '', known) });
  }
  return steps;
}

/** Steps a requirement claims in its `**步骤**：2.2、4.1` line; "起持续" etc. are ignored. */
export function claimedSteps(markdown: string): Map<string, string[]> {
  const claims = new Map<string, string[]>();
  const blocks = markdown.split(/^###\s+/m).slice(1);
  for (const block of blocks) {
    const id = /^((?:REQ|NFR)-[A-Z]+-\d{3})/.exec(block)?.[1];
    if (id === undefined) continue;
    const stepLine = /\*\*步骤\*\*：([^\n]+)/.exec(block)?.[1];
    if (stepLine === undefined) continue;
    claims.set(id, [...stepLine.matchAll(/(\d+\.\d+[a-z]?)/g)].map((m) => m[1]!));
  }
  return claims;
}

export function checkTrace(requirementDocs: string[], roadmap: string): TraceProblem[] {
  const defined = requirementDocs.flatMap(definedIds);
  const known = new Set(defined);
  const steps = parseRoadmap(roadmap, defined);
  const problems: TraceProblem[] = [];

  const referenced = new Set(steps.flatMap((s) => s.refs));
  for (const id of referenced) {
    if (!known.has(id)) problems.push({ kind: 'undefined-id', id, detail: '路线图引用了不存在的编号' });
  }
  for (const id of defined) {
    if (!referenced.has(id)) problems.push({ kind: 'unplanned-id', id, detail: '没有任何路线图步骤引用该编号' });
  }

  const byStep = new Map(steps.map((s) => [s.step, s]));
  for (const doc of requirementDocs) {
    for (const [id, claimed] of claimedSteps(doc)) {
      for (const step of claimed) {
        const row = byStep.get(step);
        if (row === undefined) problems.push({ kind: 'step-missing', id, detail: `需求声明的步骤 ${step} 不在路线图中` });
        else if (!row.refs.includes(id)) problems.push({ kind: 'step-not-listing-id', id, detail: `路线图步骤 ${step} 没有列出 ${id}` });
      }
    }
  }
  return problems;
}

/** ADR files and the ADR index must list each other. */
export function checkAdrIndex(indexMarkdown: string, adrFiles: string[]): string[] {
  const listed = new Set([...indexMarkdown.matchAll(/\]\((\d{4}-[^)]+\.md)\)/g)].map((m) => m[1]!));
  const problems: string[] = [];
  for (const file of adrFiles) if (!listed.has(file)) problems.push(`ADR 文件未登记到索引：${file}`);
  for (const file of listed) if (!adrFiles.includes(file)) problems.push(`ADR 索引引用了不存在的文件：${file}`);
  return problems;
}
