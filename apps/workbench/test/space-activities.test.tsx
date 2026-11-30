// Spec 057 P0-3: a space's collaboration view — members grouped by org unit, activity capsules and the group chat, the
// creation flow (LEAD and secretary first, then the invitations), 「分享 AI 产出」 sending (session, turn) only, the
// secretary's 「请古灵汇总」 confirmed before it is posted, and the records / favourites column. Synthetic data only.
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Me, Session } from '../src/api/client.ts';
import { groupPeople, type SpacePerson } from '../src/api/activities.ts';
import { formatRoute, parseRoute } from '../src/nav/route.ts';
import { SpaceTree } from '../src/shell/SpaceTree.tsx';
import { SpaceWorkspace } from '../src/space/SpaceWorkspace.tsx';
import { me, mockApi, renderWith, session, SPACE, type Routes } from './helpers.tsx';

afterEach(() => vi.unstubAllGlobals());

const ME = me.member.id;
const NURSE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OFF = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ACT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const OLD = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const SID = '55555555-5555-4555-8555-555555555555';
const at = '2026-11-30T08:00:00.000Z';
const people: SpacePerson[] = [
  { memberId: ME, displayName: '李医生', title: '主治医师', orgUnitId: null, orgUnitName: '心内科', status: 'active' },
  { memberId: NURSE, displayName: '王护士', title: '护师', orgUnitId: null, orgUnitName: '护理部', status: 'active' },
  { memberId: OFF, displayName: '赵停用', title: null, orgUnitId: null, orgUnitName: null, status: 'disabled' },
];
const activity = (over: Record<string, unknown> = {}) => ({ id: ACT, spaceId: SPACE, title: '心衰 MDT', kind: 'mdt', status: 'open', leadMemberId: NURSE, secretaryMemberId: ME, createdBy: ME, createdAt: at, closedAt: null, myRole: 'secretary', memberCount: 2, favorite: false, ...over });
const msg = (over: Record<string, unknown>) => ({ id: '99999999-9999-4999-8999-000000000001', seq: 1, activityId: ACT, authorId: NURSE, authorName: '王护士', kind: 'text', body: '合成发言', createdAt: at, favorite: false, ...over });

function routes(extra: Routes = {}): Routes {
  return {
    [`GET /api/spaces/${SPACE}/people`]: { body: { people } },
    [`GET /api/spaces/${SPACE}/activities`]: { body: { activities: [activity(), activity({ id: OLD, title: '质控第二轮', kind: 'qc', status: 'closed', closedAt: at, favorite: true, myRole: 'member' })] } },
    [`GET /api/spaces/${SPACE}/activity-favorites`]: { body: { messages: [msg({ id: '99999999-9999-4999-8999-000000000009', kind: 'summary', body: '合成结论：随访两周', activityTitle: '质控第二轮', favorite: true })] } },
    [`GET /api/activities/${ACT}`]: { body: { activity: activity(), members: [] } },
    [`GET /api/activities/${ACT}/messages?after=0`]: { body: { messages: [msg({}), msg({ id: '99999999-9999-4999-8999-000000000002', seq: 2, kind: 'share', body: '**合成** AI 回复' }), msg({ id: '99999999-9999-4999-8999-000000000003', seq: 3, kind: 'summary', authorId: ME, authorName: '李医生', body: '合成纪要' })] } },
    [`GET /api/activities/${ACT}/summary`]: { body: { state: 'none' } },
    ...extra,
  };
}
const view = (sessions: Session[] = []) => renderWith(<SpaceWorkspace me={me as unknown as Me} spaceId={SPACE} sessions={sessions} onOpenSession={vi.fn()} onLibrary={vi.fn()} />);

describe('REQ-TEN-001 空间协作视图（规格 057 P0-3）', () => {
  it('REQ-TEN-001 三栏：成员按组织架构分组（停用的灰显）、活动胶囊与群聊、活动记录与收藏', async () => {
    mockApi(routes());
    view();
    await waitFor(() => expect(screen.getAllByTestId('activity-message')).toHaveLength(3));
    expect(screen.getAllByTestId('space-people-group').map((g) => g.firstChild?.textContent)).toEqual(['护理部', '心内科', '未分配科室']);
    expect(screen.getAllByTestId('space-person').find((x) => x.textContent?.includes('赵停用'))!.className).toContain('is-off');
    // Only open activities (and the selected one) are capsules; closed ones are records.
    expect(screen.getAllByTestId('activity-capsule').map((c) => c.textContent)).toEqual(['心衰 MDT']);
    expect(screen.getByTestId('activity-head').textContent).toContain('LEAD 王护士');
    expect(screen.getByTestId('activity-head').textContent).toContain('秘书长 李医生');
    const kinds = screen.getAllByTestId('activity-message').map((m) => m.getAttribute('data-kind'));
    expect(kinds).toEqual(['text', 'share', 'summary']);
    expect(screen.getAllByTestId('activity-message')[1]!.textContent).toContain('分享的 AI 产出');
    expect(screen.getAllByTestId('activity-message')[2]!.textContent).toContain('古灵汇总');
    expect(screen.getAllByTestId('activity-message')[2]!.textContent).toContain('由秘书长 李医生 确认发回');
    const records = screen.getByTestId('activity-records');
    expect(within(records).getAllByTestId('activity-record').map((r) => r.textContent)).toEqual([expect.stringContaining('心衰 MDT'), expect.stringContaining('质控第二轮 ★')]);
    expect(within(records).getByTestId('favorite-message').textContent).toContain('收藏：古灵汇总 · 合成结论');
    expect(screen.getByTestId('plugin-dock').textContent).toContain('进入本空间资料库');
  });

  it('REQ-TEN-001 新增活动：先选 LEAD 与秘书长才能勾选成员；只列状态正常的成员', async () => {
    const calls = mockApi(routes({ [`POST /api/spaces/${SPACE}/activities`]: { status: 201, body: activity({ id: OLD, title: '护理质量' }) } }));
    view();
    await userEvent.click(await screen.findByTestId('new-activity'));
    await userEvent.type(await screen.findByLabelText('活动名称'), '护理质量');
    const dialog = screen.getByRole('dialog');
    const nurseBox = within(dialog).getByRole('checkbox', { name: /王护士/ });
    expect((nurseBox as HTMLInputElement).disabled).toBe(true);
    await userEvent.click(within(dialog).getByLabelText('LEAD'));
    await userEvent.click(await screen.findByTitle('李医生（心内科）'));
    await userEvent.click(within(dialog).getByLabelText('秘书长'));
    const options = [...document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')].map((o) => o.textContent);
    expect(options).not.toContain('赵停用');
    await userEvent.click(screen.getAllByTitle('李医生（心内科）').at(-1)!);
    await waitFor(() => expect((within(dialog).getByRole('checkbox', { name: /王护士/ }) as HTMLInputElement).disabled).toBe(false));
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /王护士/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: /发起并邀请/ }));
    await waitFor(() => expect(calls.some((c) => c.key === `POST /api/spaces/${SPACE}/activities`)).toBe(true));
    expect(calls.find((c) => c.key === `POST /api/spaces/${SPACE}/activities`)!.body).toEqual({ title: '护理质量', kind: 'mdt', leadMemberId: ME, secretaryMemberId: ME, memberIds: [NURSE] });
  });

  it('REQ-TEN-001 分享 AI 产出只发送会话与轮次，不发送回复文字；只列本空间的会话', async () => {
    const calls = mockApi(
      routes({
        [`GET /api/activities/${ACT}/share-candidates?sessionId=${SID}`]: { body: { turns: [{ seq: 4, prompt: '合成提问', preview: '合成回复开头' }] } },
        [`POST /api/activities/${ACT}/shares`]: { status: 201, body: msg({ kind: 'share' }) },
      }),
    );
    view([session({ title: '合成随访' }) as unknown as Session, session({ id: '66666666-6666-4666-8666-666666666666', spaceId: '44444444-4444-4444-8444-444444444444', title: '别的空间' }) as unknown as Session]);
    await userEvent.click(await screen.findByTestId('share-ai-output'));
    await userEvent.click(screen.getByLabelText('选择会话'));
    const options = [...document.querySelectorAll('.ant-select-item-option')].map((o) => o.textContent);
    expect(options).toHaveLength(1);
    expect(options[0]).toContain('合成随访');
    await userEvent.click(document.querySelector('.ant-select-item-option')!);
    await userEvent.click(await screen.findByTestId('share-turn'));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /分\s*享/ }));
    await waitFor(() => expect(calls.some((c) => c.key === `POST /api/activities/${ACT}/shares`)).toBe(true));
    expect(calls.find((c) => c.key === `POST /api/activities/${ACT}/shares`)!.body).toEqual({ sessionId: SID, seq: 4 });
  });

  it('REQ-TEN-001 秘书长：汇总完成后先预览，确认后才发回；可打开所在会话', async () => {
    const onOpenSession = vi.fn();
    const calls = mockApi(
      routes({
        [`GET /api/activities/${ACT}/summary`]: { body: { state: 'ready', sessionId: SID, text: '合成纪要：两周后复查' } },
        [`POST /api/activities/${ACT}/summary/publish`]: { status: 201, body: msg({ kind: 'summary' }) },
      }),
    );
    renderWith(<SpaceWorkspace me={me as unknown as Me} spaceId={SPACE} sessions={[]} onOpenSession={onOpenSession} onLibrary={vi.fn()} />);
    expect((await screen.findByTestId('summary-preview')).textContent).toContain('合成纪要：两周后复查');
    expect(calls.some((c) => c.key.includes('/summary/publish'))).toBe(false);
    await userEvent.click(screen.getByTestId('summary-open-session'));
    expect(onOpenSession).toHaveBeenCalledWith(SID);
    await userEvent.click(screen.getByTestId('summary-publish'));
    await waitFor(() => expect(calls.some((c) => c.key === `POST /api/activities/${ACT}/summary/publish`)).toBe(true));
    expect(calls.find((c) => c.key === `POST /api/activities/${ACT}/summary/publish`)!.body).toBeUndefined();
  });

  it('REQ-TEN-001 非秘书长看不到汇总栏；不是正式成员时显示服务端原因', async () => {
    mockApi(routes({ [`GET /api/spaces/${SPACE}/activities`]: { body: { activities: [activity({ secretaryMemberId: NURSE, myRole: 'member' })] } } }));
    const { unmount } = view();
    await waitFor(() => expect(screen.getAllByTestId('activity-message')).toHaveLength(3));
    expect(screen.queryByTestId('summary-bar')).toBeNull();
    expect(screen.queryByTestId('activity-invite')).toBeNull();
    unmount();
    mockApi({ [`GET /api/spaces/${SPACE}/people`]: { status: 403, body: { code: 'forbidden', message: '您不是该空间的正式成员或空间已停用', traceId: 't' } } });
    view();
    expect((await screen.findByTestId('space-workspace-error')).textContent).toContain('正式成员');
  });

  it('REQ-TEN-001 侧栏：展开的空间下有「活动与群聊」入口', async () => {
    const onSpaceHome = vi.fn();
    renderWith(<SpaceTree me={me as unknown as Me} spaceId={SPACE} sessions={[]} selectedSessionId={undefined} now={0} filter={undefined} onSpace={vi.fn()} onSession={vi.fn()} onCloseSession={vi.fn()} onSpaceHome={onSpaceHome} />);
    expect(screen.getAllByTestId('space-home')).toHaveLength(1);
    await userEvent.click(screen.getByTestId('space-home'));
    expect(onSpaceHome).toHaveBeenCalledWith(SPACE);
  });

  it('REQ-TEN-001 路由与分组（纯函数）', () => {
    expect(parseRoute(`#/space/${SPACE}`)).toEqual({ view: 'space', spaceId: SPACE });
    expect(formatRoute({ view: 'space', spaceId: SPACE })).toBe(`#/space/${SPACE}`);
    expect(parseRoute('#/space/not-an-id')).toEqual({ view: 'chat' });
    expect(groupPeople(people).map((g) => g.unit)).toEqual(['护理部', '心内科', '未分配科室']);
  });
});
