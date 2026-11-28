// Spec 056 package A: helpers shared by the governance pages (space picker source, read errors, labels).
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { Alert, Button, Result } from 'antd';
import { admin } from '../../api/admin.ts';

export const PURPOSE_TEXT: Record<string, string> = { clinical: '临床', qc_audit: '质控', research: '科研' };
export const ROLE_SET_TEXT = (r: string[] | null | undefined): string => (r === null || r === undefined ? '不限' : r.length === 0 ? '全部拒绝' : r.join('、'));

/** Tenant admins pick from every active space; space owners from the spaces they own. */
export function useManagedSpaces(isAdmin: boolean, ownedSpaces: readonly { id: string; name: string }[]): { spaces: { id: string; name: string }[]; loading: boolean; error: unknown } {
  const all = useQuery({ queryKey: ['admin', 'spaces'], queryFn: admin.spaces, enabled: isAdmin, retry: false });
  if (!isAdmin) return { spaces: [...ownedSpaces], loading: false, error: null };
  return { spaces: (all.data ?? []).filter((s) => s.status === 'active').map((s) => ({ id: s.id, name: s.name })), loading: all.isPending, error: all.error };
}

/** A failed read is shown as a failure with a retry button — never as an empty table. */
export function ReadError({ query }: { query: Pick<UseQueryResult, 'error' | 'refetch'> }) {
  return (
    <Alert
      type="error"
      showIcon
      title={query.error instanceof Error ? query.error.message : '读取失败'}
      action={<Button size="small" onClick={() => void query.refetch()}>重试</Button>}
      data-testid="read-error"
    />
  );
}

/** Spec 056: a module whose page another work package delivers (replaced at integration). */
export function UnderConstruction({ title }: { title: string }) {
  return <Result status="info" title={title} subTitle="建设中" data-testid="under-construction" />;
}
