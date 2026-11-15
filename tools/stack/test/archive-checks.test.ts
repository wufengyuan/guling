import { describe, expect, it } from 'vitest';
import { sidePorts } from '../src/archive-checks.ts';

describe('REQ-AUD-003 SeaweedFS 侧门端口枚举（规格 018 AC12）', () => {
  it('lists every listening port except S3 (8333) and the documented 18333 exception', () => {
    const netstat = [
      'Active Internet connections (only servers)',
      'Proto Recv-Q Send-Q Local Address           Foreign Address         State',
      'tcp        0      0 127.0.0.1:9333          0.0.0.0:*               LISTEN',
      'tcp        0      0 127.0.0.1:19333         0.0.0.0:*               LISTEN',
      'tcp        0      0 127.0.0.1:8080          0.0.0.0:*               LISTEN',
      'tcp        0      0 127.0.0.1:8888          0.0.0.0:*               LISTEN',
      'tcp        0      0 :::8333                 :::*                    LISTEN',
      'tcp        0      0 :::18333                :::*                    LISTEN',
      'tcp6       0      0 :::18080                :::*                    LISTEN',
    ].join('\n');
    expect(sidePorts(netstat)).toEqual([8080, 8888, 9333, 18080, 19333]);
  });
});
