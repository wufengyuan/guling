// Spec 053: "修改此插件" on the plugin detail page, the start page's tiles for trials on their way, the auto-trial card,
// and the submit dialog pre-filled from the fork. Synthetic data only.
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PluginDetail } from '../src/plugins/PluginDetail.tsx';
import { StartPage } from '../src/shell/RightPanel.tsx';
import { TrialCard } from '../src/authoring/TrialCard.tsx';
import { SubmitDialog } from '../src/authoring/SubmitDialog.tsx';
import { reduceEvents } from '../src/timeline/model.ts';
import type { SessionEvent } from '../src/events/types.ts';
import { mockApi, renderWith, SPACE } from './helpers.tsx';
import { detail, ENTRY, myPlugins, version } from './wb-fixtures.ts';

afterEach(() => vi.unstubAllGlobals());
const S = '55555555-5555-4555-8555-555555555555';
const BASED = { source: 'platform' as const, entryId: ENTRY, versionId: 'v-1', title: '医疗数据治理流水线', packageName: '@demo/wb', version: '1.0.0' };

describe('规格 053 修改此插件', () => {
  it('the detail page offers it for an installed plugin and hands the package name over', async () => {
    mockApi({
      [`GET /api/market/entries/tenant/${ENTRY}`]: { body: detail({ versions: [version()] }) },
      [`GET /api/me/plugins?spaceId=${SPACE}`]: { body: myPlugins() },
      'GET /api/me/instances': { body: [] },
    });
    const onModify = vi.fn();
    renderWith(<PluginDetail source="tenant" entryId={ENTRY} spaceId={SPACE} onBack={() => undefined} onModify={onModify} />);
    await userEvent.click(await screen.findByTestId('detail-modify'));
    expect(onModify).toHaveBeenCalledWith('@demo/wb');
  });

  it('not offered without a personal session to take the installed version from, nor for a plugin not installed', async () => {
    mockApi({
      [`GET /api/market/entries/tenant/${ENTRY}`]: { body: detail({ versions: [version()] }) },
      [`GET /api/me/plugins?spaceId=${SPACE}`]: { body: myPlugins({ plugins: [] }) },
      'GET /api/me/instances': { body: [] },
    });
    renderWith(<PluginDetail source="tenant" entryId={ENTRY} spaceId={SPACE} onBack={() => undefined} onModify={() => undefined} />);
    expect(await screen.findByTestId('detail-install')).toBeTruthy();
    expect(screen.queryByTestId('detail-modify')).toBeNull();
  });

  it('the start page shows trials on their way (准备中 / 更新中) and the reason of a failed one', () => {
    render(<StartPage plugins={[]} onFiles={() => undefined} onPlugin={() => undefined} onMore={() => undefined} pendingTiles={[{ key: 'csv-nulls', title: 'csv-nulls', status: '准备中…（扫描）', failed: false }, { key: 'x', title: 'x', status: '未通过：图标不合规', failed: true }]} />);
    const tiles = screen.getAllByTestId('tile-plugin-pending');
    expect(tiles.map((t) => t.textContent?.trim())).toEqual(['csv-nulls准备中…（扫描）', 'x未通过：图标不合规']);
    expect((tiles[0] as HTMLButtonElement).disabled).toBe(true);
  });

  it('a trial started by the agent shows its progress, without the 试用 button', () => {
    renderWith(<TrialCard sessionId={S} step={{ requestId: 'r', path: 'csv-nulls', expiresAt: '2999-01-01T00:00:00Z' }} auto={{ state: 'scanning' }} />);
    expect(screen.getByTestId('trial-started').textContent).toContain('正在扫描');
    expect(screen.queryByTestId('trial-accept')).toBeNull();
  });

  it('the fork event becomes the timeline\'s fork info and a notice; the submit dialog is pre-filled with the attribution', async () => {
    const ev = { seq: 2, at: 'x', type: 'authoring.forked', state: 'ready', path: 'wb-mod-abc123-1.0.1', name: '@demo/wb-mod-abc123', version: '1.0.1', mode: 'derived', basedOn: BASED, files: 3, skipped: 0 } as SessionEvent;
    const t = reduceEvents([{ seq: 1, at: 'x', type: 'session.started', purpose: 'clinical', kind: 'authoring' } as SessionEvent, ev]);
    expect(t.fork).toMatchObject({ state: 'ready', mode: 'derived', path: 'wb-mod-abc123-1.0.1' });
    expect(t.notices.at(-1)!.text).toContain('基于 医疗数据治理流水线 修改');
    mockApi({
      [`GET /api/authoring/sessions/${S}/plugin-dirs`]: { body: { dirs: [{ path: 'wb-mod-abc123-1.0.1', name: '@demo/wb-mod-abc123', version: '1.0.1' }], partial: false } },
      [`GET /api/authoring/reviewer-candidates?spaceId=${SPACE}`]: { body: { candidates: [] } },
    });
    renderWith(<SubmitDialog open sessionId={S} spaceId={SPACE} onClose={() => undefined} fork={t.fork!} />);
    expect((await screen.findByTestId('submit-fork')).textContent).toContain('基于「医疗数据治理流水线」1.0.0 修改');
    expect((screen.getByLabelText('标题') as HTMLInputElement).value).toBe('医疗数据治理流水线（修改版）');
  });
});
