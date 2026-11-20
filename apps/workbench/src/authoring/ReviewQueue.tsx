// Spec 043 AC11 / AC13: "待我审核" — pending-review versions assigned to me (spec 041 metadata rows only; the review page
// arrives with 9.7), each with "在创作实例中试用" (the version joins my authoring instance's trial set).
import { useQuery } from '@tanstack/react-query';
import { Button, Card, Space, Tag, message } from 'antd';
import { authoring } from '../api/authoring.ts';
import { ApiError } from '../api/client.ts';
import { zh } from '../i18n/zh.ts';

const T = zh.authoring;

export function ReviewQueue({ spaceId, memberId }: { spaceId: string; memberId: string }) {
  const q = useQuery({ queryKey: ['pending-reviews', memberId], queryFn: () => authoring.pendingReviews(memberId), retry: false, staleTime: 30_000 });
  const items = q.data ?? [];
  if (q.isError || items.length === 0) return null;
  const tryIt = async (versionId: string) => {
    try {
      await authoring.reviewTrial({ spaceId, versionId });
      void message.success(T.reviewTried);
    } catch (e) {
      void message.error(e instanceof ApiError ? e.message : String(e));
    }
  };
  return (
    <div data-testid="review-queue" style={{ marginTop: 12 }}>
      <div className="gl-serif" style={{ margin: '12px 0 6px' }}>
        {T.reviewQueue}
      </div>
      <Space wrap align="start">
        {items.map((v) => (
          <Card key={v.versionId} size="small" style={{ width: 280 }} data-testid="review-item">
            <div className="gl-serif">{v.entryTitle}</div>
            <div className="gl-meta">
              {v.packageName} · {v.version ?? ''}
            </div>
            <Space size={4} wrap style={{ marginTop: 6 }}>
              <Tag color="gold">{T.progress['pending-review']}</Tag>
              <Button size="small" data-testid="review-try" onClick={() => void tryIt(v.versionId)}>
                {T.reviewTry}
              </Button>
            </Space>
          </Card>
        ))}
      </Space>
    </div>
  );
}
