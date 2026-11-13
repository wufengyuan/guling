import { describe, expect, it } from 'vitest';
import { declaredColumns, unclassifiedColumns } from '../src/migrations.ts';

const sql = `
create table t (
  id uuid primary key,
  tenant_id uuid not null,
  secret text,
  unique (tenant_id, id),
  foreign key (tenant_id) references x (id)
);
comment on column t.id is 'L1 加密:否 标识';
comment on column t.tenant_id is 'L1 加密:否 租户';
comment on column t.secret is 'secret without level';
`;

describe('docs-gate 迁移列注释（规格 002 AC3）', () => {
  it('finds declared columns but not constraints', () => {
    expect(declaredColumns(sql)).toEqual(['t.id', 't.tenant_id', 't.secret']);
  });

  it('flags columns without a data level and encryption flag', () => {
    expect(unclassifiedColumns(sql)).toEqual(['t.secret']);
  });
});
