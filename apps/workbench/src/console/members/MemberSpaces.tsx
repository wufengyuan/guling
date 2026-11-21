import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Drawer, Table, Tag } from 'antd';
import { admin } from '../../api/admin.ts';
import { displayText } from '../../text/invisible.ts';
import { ROLE_TEXT } from '../shared.tsx';

/** Runs `fn` over `items` with at most `limit` in flight; the first failure rejects the whole run (no partial result). */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Spec 045 AC2: a member's spaces and space roles, composed from `listSpaces` and each space's members (≤ 4 at a time). */
export async function memberSpaces(memberId: string): Promise<{ spaceId: string; name: string; roles: string[] }[]> {
  const spaces = await admin.spaces();
  const lists = await mapLimit(spaces, 4, (s) => admin.spaceMembers(s.id));
  return spaces.flatMap((s, i) => {
    const row = lists[i]!.find((m) => m.memberId === memberId);
    return row === undefined ? [] : [{ spaceId: s.id, name: s.name, roles: row.roles }];
  });
}

export function MemberSpacesDrawer({ member, onClose }: { member: { id: string; displayName: string } | undefined; onClose: () => void }) {
  const q = useQuery({ queryKey: ['console', 'member-spaces', member?.id], queryFn: () => memberSpaces(member!.id), enabled: member !== undefined, retry: false });
  return (
    <Drawer open={member !== undefined} width={480} title={member ? `${displayText(member.displayName, 40)} · 空间与角色` : ''} onClose={onClose} destroyOnHidden>
      {q.isError ? (
        <Alert type="error" showIcon title="空间与角色读取失败" action={<Button size="small" onClick={() => void q.refetch()}>重试</Button>} data-testid="member-spaces-error" />
      ) : (
        <Table<{ spaceId: string; name: string; roles: string[] }> size="small" rowKey="spaceId" loading={q.isLoading} pagination={false} dataSource={q.data ?? []} data-testid="member-spaces"
          columns={[{ title: '空间', render: (_: unknown, r: { name: string }) => displayText(r.name, 60) }, { title: '空间角色', render: (_: unknown, r: { roles: string[] }) => r.roles.map((x) => <Tag key={x}>{ROLE_TEXT[x] ?? x}</Tag>) }]} />
      )}
    </Drawer>
  );
}
