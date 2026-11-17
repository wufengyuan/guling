// Spec 039 design 3.4 (T012): instruction files of a personal instance are collected by HostInstructionFs instead of
// being written to the shared volume; the collected paths are exactly the five the launcher accepts, relative to the
// tenant, and an emptied level becomes an empty AGENTS.md (the launcher removes it). Synthetic texts only.
import { describe, expect, it } from 'vitest';
import { HostInstructionFs, PERSONAL_WORKSPACE_ROOT, WorkspaceService, type InstructionStore } from '@guling/core';

const T = '11111111-1111-4111-8111-111111111111';
const S = '33333333-3333-4333-8333-333333333333';
const M = '44444444-4444-4444-8444-444444444444';
const store = (texts: Record<string, string>): InstructionStore => ({ get: async (_t, scope) => texts[scope], put: async () => undefined });
/** The launcher's path rules (apps/runtime-host/src/launcher/paths.ts), restated: T/.guling-root, T/AGENTS.md, T/S/AGENTS.md, T/S/M/AGENTS.md, T/S/M~p<32 hex>/AGENTS.md. */
const ALLOWED = new RegExp(`^${T}/(\\.guling-root|AGENTS\\.md|${S}/AGENTS\\.md|${S}/${M}(~p[0-9a-f]{32})?/AGENTS\\.md)$`);

describe('REQ-SES-010 个人实例的说明文件经宿主写入（规格 039 第 3.4 节）', () => {
  it('collects the three-level chain relative to the tenant, never touching a shared volume', async () => {
    const fs = new HostInstructionFs();
    const ws = new WorkspaceService(PERSONAL_WORKSPACE_ROOT, fs, store({ tenant: '租户约定（合成）', space: '空间约定（合成）', member: '个人偏好（合成）' }));
    const dir = await ws.prepare(T, S, M);
    expect(dir).toBe(`${PERSONAL_WORKSPACE_ROOT}/${T}/${S}/${M}`);
    const files = fs.files();
    expect(files.map((f) => f.path).toSorted()).toEqual([`${T}/${S}/${M}/AGENTS.md`, `${T}/${S}/AGENTS.md`, `${T}/.guling-root`, `${T}/AGENTS.md`].toSorted());
    for (const f of files) expect(f.path).toMatch(ALLOWED);
    expect(files.find((f) => f.path === `${T}/AGENTS.md`)?.content).toBe('租户约定（合成）');
  });

  it('an emptied level is sent as an empty AGENTS.md (removed by the launcher)', async () => {
    const fs = new HostInstructionFs();
    await new WorkspaceService(PERSONAL_WORKSPACE_ROOT, fs, store({ tenant: '', space: '空间约定（合成）', member: '' })).prepare(T, S, M);
    expect(fs.files().find((f) => f.path === `${T}/AGENTS.md`)?.content).toBe('');
    expect(fs.files().find((f) => f.path === `${T}/${S}/${M}/AGENTS.md`)?.content).toBe('');
  });

  it('a preset session file lands in the member~p<hash> sibling, which the launcher accepts', async () => {
    const fs = new HostInstructionFs();
    const ws = new WorkspaceService(PERSONAL_WORKSPACE_ROOT, fs, store({ tenant: '', space: '', member: '' }));
    const r = await ws.preparePresetSession(T, S, M, { title: '合成 preset', label: '合成', instructions: '按合成流程回答' } as never, 65536);
    const preset = fs.files().find((f) => f.path.includes('~p'));
    expect(preset?.path).toMatch(ALLOWED);
    expect(r.workingDirectory).toBe(`${PERSONAL_WORKSPACE_ROOT}/${preset!.path.replace(/\/AGENTS\.md$/, '')}`);
  });

  it('refuses paths outside the workspace root', async () => {
    const fs = new HostInstructionFs();
    await expect(fs.writeFile('/etc/passwd', 'x')).rejects.toThrow();
    await expect(fs.writeFile(`${PERSONAL_WORKSPACE_ROOT}/${T}/../x/AGENTS.md`, 'x')).rejects.toThrow();
  });
});
