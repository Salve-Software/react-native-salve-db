import type { AnySchema } from '../../../types';
import type { SalveDatabase } from '../../../specs/SalveDatabase.nitro';
import type { QueryResult } from '../../../specs/types';
import { SalveDbContext } from '../../../provider/SalveDbContext';
import type { IDatabaseReadyState } from '../../../provider/types';
import React from 'react';
import { renderHook } from '@testing-library/react-native';

const mockBridgeExecute = jest.fn();

jest.mock('../../../database', () => {
  const { SelectQueryBuilder } = require('../../../database/classes/QueryDb/classes/SelectQueryBuilder');
  return {
    Database: {
      select: (schema: AnySchema) => new SelectQueryBuilder(schema, { execute: mockBridgeExecute } as unknown as SalveDatabase),
    },
  };
});

jest.mock('../../../cache', () => {
  const { QueryCache } = require('../../../cache/QueryCache.class');
  const cache = new QueryCache(() => 0, () => {});
  cache.subscribeNative();
  return { queryCache: cache };
});

const { useQuery } = require('../index') as typeof import('../index');
const { useInfiniteQuery } = require('../../useInfiniteQuery') as typeof import('../../useInfiniteQuery');
const { queryCache } = require('../../../cache') as typeof import('../../../cache');

// `satisfies`, not `: AnySchema`: the literal column shape is what the row type is inferred from.
const schema = {
  name: 'items',
  version: 1,
  primaryKey: 'id',
  columns: {
    id: { type: 'integer' },
    label: { type: 'text' },
    body: { type: 'text' },
    done: { type: 'boolean' },
    rank: { type: 'integer' },
  },
  indexes: [{ name: 'idx_items_rank', columns: ['rank'] }],
} satisfies AnySchema;

const table: Array<Record<string, unknown>> = [
  { id: 1, label: 'a', body: 'long text a', done: 1, rank: 20 },
  { id: 2, label: 'b', body: 'long text b', done: 0, rank: 10 },
];

/** Answers with exactly the columns the statement selects, like SQLite would. */
function serveProjectedColumns() {
  mockBridgeExecute.mockImplementation((sql: string): QueryResult => {
    const list = /^SELECT (.+?) FROM /.exec(sql)?.[1] ?? '*';
    const columns = list === '*' ? Object.keys(table[0] ?? {}) : list.split(', ').map((column) => column.replace(/"/g, ''));
    return { columns, rows: table.map((row) => columns.map((column) => row[column] as never)) };
  });
}

const readyState: IDatabaseReadyState = { isReady: true, isLoading: false, error: null };

function ReadyWrapper({ children }: { children: React.ReactNode }) {
  return <SalveDbContext.Provider value={readyState}>{children}</SalveDbContext.Provider>;
}

beforeEach(() => {
  mockBridgeExecute.mockReset();
  queryCache.unsubscribeNative();
  queryCache.subscribeNative();
  serveProjectedColumns();
});

describe('useQuery — columns()', () => {
  test('reads only the listed columns, and data is typed as only those', async () => {
    const { result } = await renderHook(
      () => useQuery({ schema, queryFn: (q) => q.columns(['id', 'done']).limit(10) }),
      { wrapper: ReadyWrapper },
    );

    expect(mockBridgeExecute.mock.calls[0]?.[0]).toBe('SELECT "id", "done" FROM "items" WHERE "deletedAt" IS NULL LIMIT 10');
    expect(result.current.data).toEqual([{ id: 1, done: true }, { id: 2, done: false }]);

    const first = result.current.data?.[0];
    const id: number | undefined = first?.id;
    const done: boolean | undefined = first?.done;
    // @ts-expect-error `body` was not read, so it is not on the row.
    const body = first?.body;
    expect({ id, done, body }).toEqual({ id: 1, done: true, body: undefined });
  });

  test('without columns(), data keeps every column of the schema', async () => {
    const { result } = await renderHook(
      () => useQuery({ schema, queryFn: (q) => q.limit(10) }),
      { wrapper: ReadyWrapper },
    );

    const body: string | undefined = result.current.data?.[0]?.body;
    expect(body).toBe('long text a');
  });

  test('two projections of the same table do not share a cache entry', async () => {
    const narrow = await renderHook(() => useQuery({ schema, queryFn: (q) => q.columns(['id']).limit(10) }), { wrapper: ReadyWrapper });
    const wide = await renderHook(() => useQuery({ schema, queryFn: (q) => q.columns(['id', 'label']).limit(10) }), { wrapper: ReadyWrapper });

    expect(narrow.result.current.data).toEqual([{ id: 1 }, { id: 2 }]);
    expect(wide.result.current.data).toEqual([{ id: 1, label: 'a' }, { id: 2, label: 'b' }]);
  });
});

describe('useInfiniteQuery — columns()', () => {
  test('an ordered projection also reads the primary key and the ordered column, which locate the next page', async () => {
    const { result } = await renderHook(
      () => useInfiniteQuery({ schema, queryFn: (q) => q.columns(['label']).orderBy('rank'), pageSize: 2 }),
      { wrapper: ReadyWrapper },
    );

    expect(mockBridgeExecute.mock.calls[0]?.[0]).toBe(
      'SELECT "label", "id", "rank" FROM "items" WHERE "deletedAt" IS NULL ORDER BY "rank" ASC, "id" ASC LIMIT 2',
    );
    const label: string | undefined = result.current.data?.[0]?.label;
    expect(label).toBe('a');
  });

  test('an unordered projection is paged by offset and reads just its columns', async () => {
    await renderHook(
      () => useInfiniteQuery({ schema, queryFn: (q) => q.columns(['label']), pageSize: 2 }),
      { wrapper: ReadyWrapper },
    );

    expect(mockBridgeExecute.mock.calls[0]?.[0]).toBe('SELECT "label" FROM "items" WHERE "deletedAt" IS NULL LIMIT 2 OFFSET 0');
  });
});
