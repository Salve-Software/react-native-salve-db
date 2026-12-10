import { SelectQueryBuilder } from '../SelectQueryBuilder.class';
import { eq, and, gt, isNull } from '../../../../../../utils';
import { MAX_SYNC_PAGE_SIZE } from '../../../constants';
import type { SalveDatabase } from '../../../../../../specs/SalveDatabase.nitro';
import type { QueryResult } from '../../../../../../specs/types';
import type { AnySchema } from '../../../../../../types';

const schema: AnySchema = {
  name: 'users',
  version: 1,
  primaryKey: 'id',
  columns: {
    id:         { type: 'integer' },
    name:       { type: 'text' },
    active:     { type: 'boolean' },
    age:        { type: 'integer', nullable: true },
    deleted_at: { type: 'datetime', nullable: true },
  },
  indexes: [
    { name: 'idx_age', columns: ['age'] },
    { name: 'idx_name', columns: ['name'] },
    { name: 'idx_deleted_at_status', columns: ['deleted_at', 'active'] },
  ],
};

function makeBridge(result: QueryResult = { columns: [], rows: [] }) {
  return { execute: jest.fn().mockReturnValue(result) } as unknown as SalveDatabase;
}

function executedWith(bridge: SalveDatabase) {
  return (bridge.execute as jest.Mock).mock.calls[0] as [string, unknown[]];
}

describe('SelectQueryBuilder — SQL generation', () => {
  test('bare select filters out soft-deleted rows', () => {
    const bridge = makeBridge();
    new SelectQueryBuilder(schema, bridge).limit(10).execute();
    const [sql, params] = executedWith(bridge);
    expect(sql).toBe('SELECT * FROM "users" WHERE "deletedAt" IS NULL LIMIT 10');
    expect(params).toEqual([]);
  });

  test('with where on an indexed column', () => {
    const bridge = makeBridge();
    new SelectQueryBuilder(schema, bridge).where(eq('age', 30)).limit(10).execute();
    const [sql, params] = executedWith(bridge);
    expect(sql).toBe('SELECT * FROM "users" WHERE "deletedAt" IS NULL AND "age" = ? LIMIT 10');
    expect(params).toEqual([30]);
  });

  test('with where on the primary key needs no index', () => {
    const bridge = makeBridge();
    new SelectQueryBuilder(schema, bridge).where(eq('id', 1)).limit(1).execute();
    const [sql] = executedWith(bridge);
    expect(sql).toBe('SELECT * FROM "users" WHERE "deletedAt" IS NULL AND "id" = ? LIMIT 1');
  });

  test('with orderBy asc (default) on an indexed column', () => {
    const bridge = makeBridge();
    new SelectQueryBuilder(schema, bridge).orderBy('name').limit(10).execute();
    const [sql] = executedWith(bridge);
    expect(sql).toBe('SELECT * FROM "users" WHERE "deletedAt" IS NULL ORDER BY "name" ASC LIMIT 10');
  });

  test('with orderBy desc on an indexed column', () => {
    const bridge = makeBridge();
    new SelectQueryBuilder(schema, bridge).orderBy('age', 'desc').limit(10).execute();
    const [sql] = executedWith(bridge);
    expect(sql).toBe('SELECT * FROM "users" WHERE "deletedAt" IS NULL ORDER BY "age" DESC LIMIT 10');
  });

  test('with offset', () => {
    const bridge = makeBridge();
    new SelectQueryBuilder(schema, bridge).limit(10).offset(20).execute();
    const [sql] = executedWith(bridge);
    expect(sql).toBe('SELECT * FROM "users" WHERE "deletedAt" IS NULL LIMIT 10 OFFSET 20');
  });

  test('where + orderBy + limit + offset combined, both columns indexed', () => {
    const bridge = makeBridge();
    new SelectQueryBuilder(schema, bridge)
      .where(and(gt('age', 18), isNull('deleted_at')))
      .orderBy('name', 'asc')
      .limit(5)
      .offset(10)
      .execute();
    const [sql, params] = executedWith(bridge);
    expect(sql).toBe(
      'SELECT * FROM "users" WHERE "deletedAt" IS NULL AND ("age" > ? AND "deleted_at" IS NULL) ORDER BY "name" ASC LIMIT 5 OFFSET 10'
    );
    expect(params).toEqual([18]);
  });
});

describe('SelectQueryBuilder — toSQL', () => {
  test('compiles the same SQL and parameters execute() sends, without touching the bridge', () => {
    const bridge = makeBridge();
    const query = new SelectQueryBuilder(schema, bridge)
      .where(and(eq('age', 30), gt('name', 'M')))
      .orderBy('name', 'desc')
      .limit(20)
      .offset(40);

    const compiled = query.toSQL();

    expect(bridge.execute).not.toHaveBeenCalled();
    expect(compiled).toEqual({
      sql: 'SELECT * FROM "users" WHERE "deletedAt" IS NULL AND ("age" = ? AND "name" > ?) ORDER BY "name" DESC LIMIT 20 OFFSET 40',
      params: [30, 'M'],
    });

    query.execute();
    expect(executedWith(bridge)).toEqual([compiled.sql, compiled.params]);
  });

  test('applies the same guardrails as execute()', () => {
    const bridge = makeBridge();

    expect(() => new SelectQueryBuilder(schema, bridge).where(eq('active', true)).toSQL()).toThrow(/index/i);
    expect(() => new SelectQueryBuilder(schema, bridge).limit(MAX_SYNC_PAGE_SIZE + 1).toSQL()).toThrow(/MAX_SYNC_PAGE_SIZE/);
    expect(bridge.execute).not.toHaveBeenCalled();
  });
});

describe('SelectQueryBuilder — startAfter (keyset pagination)', () => {
  /** A bridge that answers each statement, in order, with the given number of `users` rows. */
  function makePagingBridge(...rowCounts: number[]) {
    let nextId = 1;
    const execute = jest.fn();
    for (const count of rowCounts) {
      execute.mockReturnValueOnce({
        columns: ['id', 'name', 'age'],
        rows: Array.from({ length: count }, () => [nextId, `user-${nextId}`, 20 + nextId++]),
      } satisfies QueryResult);
    }
    execute.mockReturnValue({ columns: [], rows: [] } satisfies QueryResult);
    return { execute } as unknown as SalveDatabase;
  }

  const statements = (bridge: SalveDatabase) => (bridge.execute as jest.Mock).mock.calls as Array<[string, unknown[]]>;

  test('exposes the declared order, or undefined when there is none', () => {
    const bridge = makeBridge();

    expect(new SelectQueryBuilder(schema, bridge).ordering).toBeUndefined();
    expect(new SelectQueryBuilder(schema, bridge).orderBy('age').ordering).toEqual({ column: 'age', direction: 'asc' });
    expect(new SelectQueryBuilder(schema, bridge).orderBy('age', 'desc').ordering).toEqual({ column: 'age', direction: 'desc' });
  });

  test('the first page has no bound, but already breaks ties by primary key', () => {
    const bridge = makePagingBridge(3);

    new SelectQueryBuilder(schema, bridge).orderBy('age', 'desc').startAfter(undefined).limit(3).execute();

    expect(statements(bridge)).toEqual([
      ['SELECT * FROM "users" WHERE "deletedAt" IS NULL ORDER BY "age" DESC, "id" DESC LIMIT 3', []],
    ]);
  });

  test('ordering by the primary key needs no tie-breaker', () => {
    const bridge = makePagingBridge(3);

    new SelectQueryBuilder(schema, bridge).orderBy('id', 'asc').startAfter({ id: 9 }).limit(3).execute();

    expect(statements(bridge)).toEqual([
      ['SELECT * FROM "users" WHERE "deletedAt" IS NULL AND "id" > ? ORDER BY "id" ASC LIMIT 3', [9]],
    ]);
  });

  test('a full page takes one statement: the user condition first, then the bound, in parameter order', () => {
    const bridge = makePagingBridge(3);

    const rows = new SelectQueryBuilder(schema, bridge)
      .where(gt('name', 'M'))
      .orderBy('age', 'asc')
      .startAfter({ id: 9, age: 30 })
      .limit(3)
      .execute();

    expect(rows).toHaveLength(3);
    expect(statements(bridge)).toEqual([
      [
        'SELECT * FROM "users" WHERE "deletedAt" IS NULL AND "name" > ? AND "age" >= ? AND ("age" > ? OR "id" > ?) ORDER BY "age" ASC, "id" ASC LIMIT 3',
        ['M', 30, 30, 9],
      ],
    ]);
  });

  test('descending, a full page of values does not look at the NULLs yet', () => {
    const bridge = makePagingBridge(3);

    new SelectQueryBuilder(schema, bridge).orderBy('age', 'desc').startAfter({ id: 9, age: 30 }).limit(3).execute();

    expect(statements(bridge)).toHaveLength(1);
  });

  test('descending, a short page of values is completed from the NULLs, asking only for what is missing', () => {
    const bridge = makePagingBridge(1, 2);

    const rows = new SelectQueryBuilder(schema, bridge).orderBy('age', 'desc').startAfter({ id: 9, age: 30 }).limit(3).execute();

    expect(rows.map((row) => row.id)).toEqual([1, 2, 3]);
    expect(statements(bridge)).toEqual([
      ['SELECT * FROM "users" WHERE "deletedAt" IS NULL AND "age" <= ? AND ("age" < ? OR "id" < ?) ORDER BY "age" DESC, "id" DESC LIMIT 3', [30, 30, 9]],
      ['SELECT * FROM "users" WHERE "deletedAt" IS NULL AND "age" IS NULL ORDER BY "age" DESC, "id" DESC LIMIT 2', []],
    ]);
  });

  test('ascending from inside the NULLs: the remaining NULLs, then the values', () => {
    const bridge = makePagingBridge(1, 2);

    new SelectQueryBuilder(schema, bridge).orderBy('age', 'asc').startAfter({ id: 9, age: null }).limit(3).execute();

    expect(statements(bridge)).toEqual([
      ['SELECT * FROM "users" WHERE "deletedAt" IS NULL AND "age" IS NULL AND "id" > ? ORDER BY "age" ASC, "id" ASC LIMIT 3', [9]],
      ['SELECT * FROM "users" WHERE "deletedAt" IS NULL AND "age" IS NOT NULL ORDER BY "age" ASC, "id" ASC LIMIT 2', []],
    ]);
  });

  test('requires orderBy()', () => {
    const bridge = makeBridge();

    expect(() => new SelectQueryBuilder(schema, bridge).startAfter(undefined).limit(3).execute()).toThrow('startAfter() requires orderBy()');
    expect(bridge.execute).not.toHaveBeenCalled();
  });

  test('cannot be combined with offset()', () => {
    const bridge = makeBridge();

    expect(() => new SelectQueryBuilder(schema, bridge).orderBy('age').offset(10).startAfter(undefined).execute())
      .toThrow('startAfter() cannot be combined with offset()');
    expect(bridge.execute).not.toHaveBeenCalled();
  });

  test('keeps the limit and index guardrails', () => {
    const bridge = makeBridge();

    expect(() => new SelectQueryBuilder(schema, bridge).orderBy('age').startAfter(undefined).limit(MAX_SYNC_PAGE_SIZE + 1).execute())
      .toThrow(/MAX_SYNC_PAGE_SIZE/);
    expect(() => new SelectQueryBuilder(schema, bridge).orderBy('active').startAfter(undefined).limit(3).execute()).toThrow(/index/i);
    expect(bridge.execute).not.toHaveBeenCalled();
  });

  test('toSQL() refuses a query that may take two statements', () => {
    expect(() => new SelectQueryBuilder(schema, makeBridge()).orderBy('age').startAfter(undefined).toSQL())
      .toThrow('toSQL() cannot describe a startAfter() query');
  });

  test('without startAfter(), an ordered query is compiled exactly as before', () => {
    const bridge = makeBridge();

    new SelectQueryBuilder(schema, bridge).orderBy('age', 'desc').limit(3).execute();

    expect(executedWith(bridge)[0]).toBe('SELECT * FROM "users" WHERE "deletedAt" IS NULL ORDER BY "age" DESC LIMIT 3');
  });
});

describe('SelectQueryBuilder — sync execution guardrails', () => {
  test('defaults to MAX_SYNC_PAGE_SIZE when limit() was never called', () => {
    const bridge = makeBridge();
    new SelectQueryBuilder(schema, bridge).execute();
    const [sql] = executedWith(bridge);
    expect(sql).toBe(`SELECT * FROM "users" WHERE "deletedAt" IS NULL LIMIT ${MAX_SYNC_PAGE_SIZE}`);
  });

  test('throws when limit() exceeds MAX_SYNC_PAGE_SIZE', () => {
    const bridge = makeBridge();
    expect(() =>
      new SelectQueryBuilder(schema, bridge).limit(MAX_SYNC_PAGE_SIZE + 1).execute()
    ).toThrow(/MAX_SYNC_PAGE_SIZE/);
  });

  test('accepts limit() exactly at MAX_SYNC_PAGE_SIZE', () => {
    const bridge = makeBridge();
    expect(() =>
      new SelectQueryBuilder(schema, bridge).limit(MAX_SYNC_PAGE_SIZE).execute()
    ).not.toThrow();
  });

  test('throws when limit() is negative', () => {
    const bridge = makeBridge();
    expect(() =>
      new SelectQueryBuilder(schema, bridge).limit(-1).execute()
    ).toThrow(/non-negative integer/);
  });

  test('throws when limit() is fractional', () => {
    const bridge = makeBridge();
    expect(() =>
      new SelectQueryBuilder(schema, bridge).limit(1.5).execute()
    ).toThrow(/non-negative integer/);
  });

  test('throws when limit() is NaN', () => {
    const bridge = makeBridge();
    expect(() =>
      new SelectQueryBuilder(schema, bridge).limit(NaN).execute()
    ).toThrow(/non-negative integer/);
  });

  test('throws when orderBy() targets a non-indexed, non-primary-key column', () => {
    const bridge = makeBridge();
    expect(() =>
      new SelectQueryBuilder(schema, bridge).orderBy('active').limit(10).execute()
    ).toThrow(/index/i);
  });

  test('throws when where() targets a non-indexed, non-primary-key column', () => {
    const bridge = makeBridge();
    expect(() =>
      new SelectQueryBuilder(schema, bridge).where(eq('active', true)).limit(10).execute()
    ).toThrow(/index/i);
  });

  test('a composite index only satisfies its leading column', () => {
    const bridge = makeBridge();
    expect(() =>
      new SelectQueryBuilder(schema, bridge).where(eq('deleted_at', null)).limit(10).execute()
    ).not.toThrow();
    expect(() =>
      new SelectQueryBuilder(schema, bridge).where(eq('active', true)).limit(10).execute()
    ).toThrow(/index/i);
  });
});

describe('SelectQueryBuilder — result mapping', () => {
  test('maps columns to row values', () => {
    const bridge = makeBridge({
      columns: ['id', 'name'],
      rows: [[1, 'Alice']],
    });
    const rows = new SelectQueryBuilder(schema, bridge).limit(10).execute();
    expect(rows).toEqual([{ id: 1, name: 'Alice' }]);
  });

  test('converts boolean columns from 0/1 to false/true', () => {
    const bridge = makeBridge({
      columns: ['id', 'active'],
      rows: [[1, 0], [2, 1]],
    });
    const rows = new SelectQueryBuilder(schema, bridge).limit(10).execute();
    expect(rows[0]).toMatchObject({ active: false });
    expect(rows[1]).toMatchObject({ active: true });
  });

  test('returns empty array when no rows', () => {
    const bridge = makeBridge({ columns: ['id', 'name'], rows: [] });
    const rows = new SelectQueryBuilder(schema, bridge).limit(10).execute();
    expect(rows).toEqual([]);
  });
});
