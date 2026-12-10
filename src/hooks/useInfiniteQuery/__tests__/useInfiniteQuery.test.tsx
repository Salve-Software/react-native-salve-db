import type { AnySchema } from '../../../types';
import type { SalveDatabase } from '../../../specs/SalveDatabase.nitro';
import type { QueryResult } from '../../../specs/types';
import type { SelectQueryBuilder } from '../../../database/classes/QueryDb/classes/SelectQueryBuilder';
import { SalveDbContext } from '../../../provider/SalveDbContext';
import type { IDatabaseReadyState } from '../../../provider/types';
import React from 'react';
import { act, renderHook } from '@testing-library/react-native';
import { gte } from '../../../utils';

const mockBridgeExecute = jest.fn();

jest.mock('../../../database', () => {
  const { SelectQueryBuilder } = require('../../../database/classes/QueryDb/classes/SelectQueryBuilder');
  return {
    Database: {
      select: (schema: AnySchema) => new SelectQueryBuilder(schema, { execute: mockBridgeExecute } as unknown as SalveDatabase),
    },
  };
});

let capturedTables: string[] | null = null;
const mockUnsubscribeFromTables = jest.fn();
const mockSubscribeToTables = jest.fn((tables: string[], _listener: () => void) => {
  capturedTables = tables;
  return mockUnsubscribeFromTables;
});
let capturedListener: (() => void) | null = null;

jest.mock('../../../cache', () => ({
  queryCache: {
    subscribeToTables: (tables: string[], listener: () => void) => {
      capturedListener = listener;
      return mockSubscribeToTables(tables, listener);
    },
  },
}));

const { useInfiniteQuery } = require('../index') as typeof import('../index');

const schema: AnySchema = {
  name: 'items',
  version: 1,
  primaryKey: 'id',
  columns: {
    id: { type: 'integer' },
    label: { type: 'text' },
  },
};

function withDbState(state: IDatabaseReadyState) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return <SalveDbContext.Provider value={state}>{children}</SalveDbContext.Provider>;
  };
}

const readyState: IDatabaseReadyState = { isReady: true, isLoading: false, error: null };
const notReadyState: IDatabaseReadyState = { isReady: false, isLoading: true, error: null };

function page(rows: [number, string][]): QueryResult {
  return { columns: ['id', 'label'], rows };
}

beforeEach(() => {
  jest.clearAllMocks();
  capturedTables = null;
  capturedListener = null;
});

describe('useInfiniteQuery — readiness gating', () => {
  test('does not query while the db is not ready', async () => {
    const { result } = await renderHook(
      () => useInfiniteQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q, pageSize: 2 }),
      { wrapper: withDbState(notReadyState) },
    );

    expect(mockBridgeExecute).not.toHaveBeenCalled();
    expect(result.current).toEqual({ data: null, error: null, isLoading: true, hasNextPage: true, fetchNextPage: expect.any(Function) });
  });
});

describe('useInfiniteQuery — invalid pageSize', () => {
  test('throws if pageSize is not a positive integer', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(renderHook(
      () => useInfiniteQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q, pageSize: 0 }),
      { wrapper: withDbState(readyState) },
    )).rejects.toThrow('useInfiniteQuery: pageSize must be a positive integer, got 0');
    consoleError.mockRestore();
  });
});

describe('useInfiniteQuery — once ready', () => {
  test('loads the first page with the configured pageSize/offset', async () => {
    mockBridgeExecute.mockReturnValue(page([[1, 'a'], [2, 'b']]));

    const { result } = await renderHook(
      () => useInfiniteQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q, pageSize: 2 }),
      { wrapper: withDbState(readyState) },
    );

    expect(result.current.data).toEqual([{ id: 1, label: 'a' }, { id: 2, label: 'b' }]);
    expect(result.current.hasNextPage).toBe(true);
    const [sql] = mockBridgeExecute.mock.calls[0] as [string, unknown[]];
    expect(sql).toBe('SELECT * FROM "items" WHERE "deletedAt" IS NULL LIMIT 2 OFFSET 0');
  });

  test('subscribes to the shared queryCache table subscription, not a new native one', async () => {
    mockBridgeExecute.mockReturnValue(page([[1, 'a']]));

    await renderHook(
      () => useInfiniteQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q, pageSize: 2 }),
      { wrapper: withDbState(readyState) },
    );

    expect(mockSubscribeToTables).toHaveBeenCalledTimes(1);
    expect(capturedTables).toEqual(['items']);
  });

  test('a page shorter than pageSize means there is no next page', async () => {
    mockBridgeExecute.mockReturnValue(page([[1, 'a']]));

    const { result } = await renderHook(
      () => useInfiniteQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q, pageSize: 2 }),
      { wrapper: withDbState(readyState) },
    );

    expect(result.current.hasNextPage).toBe(false);
  });

  test('fetchNextPage() appends the next page and advances the offset', async () => {
    mockBridgeExecute.mockReturnValueOnce(page([[1, 'a'], [2, 'b']]));

    const { result } = await renderHook(
      () => useInfiniteQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q, pageSize: 2 }),
      { wrapper: withDbState(readyState) },
    );

    expect(result.current.data).toHaveLength(2);

    mockBridgeExecute.mockReturnValueOnce(page([[3, 'c']]));
    await act(() => { result.current.fetchNextPage(); });

    expect(result.current.data).toEqual([{ id: 1, label: 'a' }, { id: 2, label: 'b' }, { id: 3, label: 'c' }]);
    expect(result.current.hasNextPage).toBe(false);
    const [sql] = mockBridgeExecute.mock.calls[1] as [string, unknown[]];
    expect(sql).toBe('SELECT * FROM "items" WHERE "deletedAt" IS NULL LIMIT 2 OFFSET 2');
  });

  test('fetchNextPage() is a no-op once hasNextPage is false', async () => {
    mockBridgeExecute.mockReturnValue(page([[1, 'a']]));

    const { result } = await renderHook(
      () => useInfiniteQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q, pageSize: 2 }),
      { wrapper: withDbState(readyState) },
    );

    expect(result.current.hasNextPage).toBe(false);
    mockBridgeExecute.mockClear();

    await act(() => { result.current.fetchNextPage(); });

    expect(mockBridgeExecute).not.toHaveBeenCalled();
  });

  test('two fetchNextPage() calls in the same tick fetch consecutive offsets, not the same one twice', async () => {
    mockBridgeExecute.mockReturnValueOnce(page([[1, 'a'], [2, 'b']]));

    const { result } = await renderHook(
      () => useInfiniteQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q, pageSize: 2 }),
      { wrapper: withDbState(readyState) },
    );

    mockBridgeExecute.mockReturnValueOnce(page([[3, 'c'], [4, 'd']]));
    mockBridgeExecute.mockReturnValueOnce(page([[5, 'e'], [6, 'f']]));

    await act(() => {
      result.current.fetchNextPage();
      result.current.fetchNextPage();
    });

    const sqls = mockBridgeExecute.mock.calls.slice(1).map(([sql]) => sql);
    expect(sqls).toEqual([
      'SELECT * FROM "items" WHERE "deletedAt" IS NULL LIMIT 2 OFFSET 2',
      'SELECT * FROM "items" WHERE "deletedAt" IS NULL LIMIT 2 OFFSET 4',
    ]);
    expect(result.current.data).toEqual([
      { id: 1, label: 'a' }, { id: 2, label: 'b' },
      { id: 3, label: 'c' }, { id: 4, label: 'd' },
      { id: 5, label: 'e' }, { id: 6, label: 'f' },
    ]);
  });

  test('a transient reload error preserves already-loaded pages instead of blanking them', async () => {
    mockBridgeExecute.mockReturnValueOnce(page([[1, 'a'], [2, 'b']]));

    const { result } = await renderHook(
      () => useInfiniteQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q, pageSize: 2 }),
      { wrapper: withDbState(readyState) },
    );

    expect(result.current.data).toEqual([{ id: 1, label: 'a' }, { id: 2, label: 'b' }]);

    const boom = new Error('boom');
    mockBridgeExecute.mockImplementationOnce(() => { throw boom; });
    await act(() => { capturedListener?.(); });

    expect(result.current.data).toEqual([{ id: 1, label: 'a' }, { id: 2, label: 'b' }]);
    expect(result.current.error).toBe(boom);
  });

  test('unsubscribes from the shared table subscription on unmount', async () => {
    mockBridgeExecute.mockReturnValue(page([[1, 'a']]));

    const { unmount } = await renderHook(
      () => useInfiniteQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q, pageSize: 2 }),
      { wrapper: withDbState(readyState) },
    );

    await act(() => { unmount(); });

    expect(mockUnsubscribeFromTables).toHaveBeenCalledTimes(1);
  });
});

/** Makes the fake bridge answer `LIMIT n OFFSET m` out of `table`, like an unordered read of a real table. */
function serveTable(table: { rows: [number, string][] }) {
  mockBridgeExecute.mockImplementation((sql: string): QueryResult => {
    const limit = Number(/ LIMIT (\d+)/.exec(sql)?.[1]);
    const offset = Number(/ OFFSET (\d+)/.exec(sql)?.[1] ?? 0);
    return page(table.rows.slice(offset, offset + limit));
  });
}

const sqlOf = (call: unknown[]) => call[0] as string;
const idsOf = (data: unknown) => (data as Array<{ id: number }>).map((row) => row.id);

describe('useInfiniteQuery — a write keeps the loaded pages', () => {
  async function mountWithPages(table: { rows: [number, string][] }, pages: number, pageSize = 2) {
    serveTable(table);
    let renders = 0;
    const hook = await renderHook(
      () => {
        renders++;
        return useInfiniteQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q, pageSize });
      },
      { wrapper: withDbState(readyState) },
    );
    for (let i = 1; i < pages; i++) {
      await act(() => { hook.result.current.fetchNextPage(); });
    }
    return { ...hook, renderCount: () => renders };
  }

  const sevenRows = (): [number, string][] => [[1, 'a'], [2, 'b'], [3, 'c'], [4, 'd'], [5, 'e'], [6, 'f'], [7, 'g']];

  test('three pages loaded, then a row of the first page changes: still three pages, with the updated row', async () => {
    const table = { rows: sevenRows() };
    const { result } = await mountWithPages(table, 3);
    const before = result.current.data as unknown as Array<{ id: number, label: string }>;
    expect(before.map((row) => row.id)).toEqual([1, 2, 3, 4, 5, 6]);

    mockBridgeExecute.mockClear();
    table.rows[1] = [2, 'changed'];
    await act(() => { capturedListener?.(); });

    const after = result.current.data as unknown as Array<{ id: number, label: string }>;
    expect(after).toEqual([
      { id: 1, label: 'a' }, { id: 2, label: 'changed' }, { id: 3, label: 'c' },
      { id: 4, label: 'd' }, { id: 5, label: 'e' }, { id: 6, label: 'f' },
    ]);
    expect(result.current.hasNextPage).toBe(true);

    // One read for the whole window, and only the changed row is a new object.
    expect(mockBridgeExecute.mock.calls.map(sqlOf)).toEqual(['SELECT * FROM "items" WHERE "deletedAt" IS NULL LIMIT 6 OFFSET 0']);
    expect(after[1]).not.toBe(before[1]);
    for (const index of [0, 2, 3, 4, 5]) expect(after[index]).toBe(before[index]);
  });

  test('a write that changes none of the loaded rows does not re-render, and data stays the same array', async () => {
    const table = { rows: sevenRows() };
    const { result, renderCount } = await mountWithPages(table, 2);
    const dataBefore = result.current.data;
    const rendersBefore = renderCount();

    table.rows[6] = [7, 'beyond the window'];
    await act(() => { capturedListener?.(); });
    await act(() => { capturedListener?.(); });

    expect(renderCount()).toBe(rendersBefore);
    expect(result.current.data).toBe(dataBefore);
  });

  test('a row inserted ahead of the window moves into it; the window keeps its size and the old rows their objects', async () => {
    const table = { rows: sevenRows() };
    const { result } = await mountWithPages(table, 2);
    const before = result.current.data as unknown as Array<{ id: number }>;

    table.rows.unshift([0, 'new']);
    await act(() => { capturedListener?.(); });

    const after = result.current.data as unknown as Array<{ id: number }>;
    expect(after.map((row) => row.id)).toEqual([0, 1, 2, 3]);
    expect(after[1]).toBe(before[0]);
    expect(after[2]).toBe(before[1]);
    expect(after[3]).toBe(before[2]);
  });

  test('the next page after a refresh continues from the refreshed window', async () => {
    const table = { rows: sevenRows() };
    const { result } = await mountWithPages(table, 2);

    table.rows.unshift([0, 'new']);
    await act(() => { capturedListener?.(); });
    await act(() => { result.current.fetchNextPage(); });

    expect(idsOf(result.current.data)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  test('rows deleted until the window is no longer full: no next page; rows that come back: next page again', async () => {
    const table = { rows: sevenRows() };
    const { result } = await mountWithPages(table, 2);
    expect(result.current.hasNextPage).toBe(true);

    table.rows = table.rows.slice(0, 3);
    await act(() => { capturedListener?.(); });

    expect(result.current.data).toHaveLength(3);
    expect(result.current.hasNextPage).toBe(false);

    table.rows = sevenRows();
    await act(() => { capturedListener?.(); });

    expect(result.current.data).toHaveLength(4);
    expect(result.current.hasNextPage).toBe(true);
  });

  test('a list shorter than one page grows when rows are added', async () => {
    const table = { rows: [[1, 'a']] as [number, string][] };
    const { result } = await mountWithPages(table, 1);
    expect(result.current.hasNextPage).toBe(false);

    table.rows.push([2, 'b'], [3, 'c']);
    await act(() => { capturedListener?.(); });

    expect(idsOf(result.current.data)).toEqual([1, 2]);
    expect(result.current.hasNextPage).toBe(true);
  });

  test('a window larger than one read allows is refreshed in consecutive reads', async () => {
    const table = { rows: Array.from({ length: 700 }, (_, i): [number, string] => [i + 1, `row ${i + 1}`]) };
    const { result } = await mountWithPages(table, 2, 300);
    expect(result.current.data).toHaveLength(600);

    mockBridgeExecute.mockClear();
    await act(() => { capturedListener?.(); });

    expect(mockBridgeExecute.mock.calls.map(sqlOf)).toEqual([
      'SELECT * FROM "items" WHERE "deletedAt" IS NULL LIMIT 500 OFFSET 0',
      'SELECT * FROM "items" WHERE "deletedAt" IS NULL LIMIT 100 OFFSET 500',
    ]);
    expect(result.current.data).toHaveLength(600);
  });

  test('a failed refresh keeps the rows and reports the error; the next refresh clears it', async () => {
    const table = { rows: sevenRows() };
    const { result } = await mountWithPages(table, 2);
    const dataBefore = result.current.data;

    const boom = new Error('boom');
    mockBridgeExecute.mockImplementationOnce(() => { throw boom; });
    await act(() => { capturedListener?.(); });

    expect(result.current.error).toBe(boom);
    expect(result.current.data).toBe(dataBefore);

    await act(() => { capturedListener?.(); });

    expect(result.current.error).toBeNull();
    expect(result.current.data).toBe(dataBefore);
  });

  test('a failed fetchNextPage() keeps the rows and can be retried', async () => {
    const table = { rows: sevenRows() };
    const { result } = await mountWithPages(table, 1);

    const boom = new Error('boom');
    mockBridgeExecute.mockImplementationOnce(() => { throw boom; });
    await act(() => { result.current.fetchNextPage(); });

    expect(result.current.error).toBe(boom);
    expect(result.current.data).toHaveLength(2);

    await act(() => { result.current.fetchNextPage(); });

    expect(result.current.error).toBeNull();
    expect(idsOf(result.current.data)).toEqual([1, 2, 3, 4]);
  });
});

describe('useInfiniteQuery — the pagination follows the query', () => {
  test('a filter value that changes restarts from the first page of the new query, without deps', async () => {
    const table = { rows: [[1, 'a'], [2, 'b'], [3, 'c'], [4, 'd'], [5, 'e']] as [number, string][] };
    mockBridgeExecute.mockImplementation((sql: string, params: unknown[]): QueryResult => {
      const limit = Number(/ LIMIT (\d+)/.exec(sql)?.[1]);
      const offset = Number(/ OFFSET (\d+)/.exec(sql)?.[1] ?? 0);
      const minId = (params[0] as number | undefined) ?? 0;
      return page(table.rows.filter(([id]) => id >= minId).slice(offset, offset + limit));
    });

    const { result, rerender } = await renderHook(
      ({ minId }: { minId: number }) => useInfiniteQuery({
        schema,
        queryFn: (q: SelectQueryBuilder<AnySchema>) => q.where(gte('id', minId)),
        pageSize: 2,
      }),
      { wrapper: withDbState(readyState), initialProps: { minId: 1 } },
    );
    await act(() => { result.current.fetchNextPage(); });
    expect(idsOf(result.current.data)).toEqual([1, 2, 3, 4]);

    await act(async () => rerender({ minId: 4 }));

    expect(idsOf(result.current.data)).toEqual([4, 5]);
    expect(result.current.isLoading).toBe(false);
  });

  test('a query that does not compile is reported as the error, without reading', async () => {
    // `label` is neither the primary key nor indexed.
    const { result } = await renderHook(
      () => useInfiniteQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q.orderBy('label'), pageSize: 2 }),
      { wrapper: withDbState(readyState) },
    );

    expect((result.current.error as Error).message).toMatch(/index/i);
    expect(result.current.data).toBeNull();
    expect(result.current.isLoading).toBe(false);
    expect(mockBridgeExecute).not.toHaveBeenCalled();
  });
});

describe('useInfiniteQuery — an ordered query is paged by keyset', () => {
  const ordered = (q: SelectQueryBuilder<AnySchema>) => q.orderBy('id', 'desc');

  test('the first page has no offset, and the next one starts after the last loaded row', async () => {
    mockBridgeExecute.mockReturnValueOnce(page([[9, 'i'], [8, 'h']]));
    const { result } = await renderHook(
      () => useInfiniteQuery({ schema, queryFn: ordered, pageSize: 2 }),
      { wrapper: withDbState(readyState) },
    );

    mockBridgeExecute.mockReturnValueOnce(page([[7, 'g'], [6, 'f']]));
    await act(() => { result.current.fetchNextPage(); });

    expect(mockBridgeExecute.mock.calls).toEqual([
      ['SELECT * FROM "items" WHERE "deletedAt" IS NULL ORDER BY "id" DESC LIMIT 2', []],
      ['SELECT * FROM "items" WHERE "deletedAt" IS NULL AND "id" < ? ORDER BY "id" DESC LIMIT 2', [8]],
    ]);
    expect(idsOf(result.current.data)).toEqual([9, 8, 7, 6]);
    expect(result.current.hasNextPage).toBe(true);
  });

  test('two fetchNextPage() calls in the same tick continue from each other', async () => {
    mockBridgeExecute.mockReturnValueOnce(page([[9, 'i'], [8, 'h']]));
    const { result } = await renderHook(
      () => useInfiniteQuery({ schema, queryFn: ordered, pageSize: 2 }),
      { wrapper: withDbState(readyState) },
    );

    mockBridgeExecute.mockReturnValueOnce(page([[7, 'g'], [6, 'f']]));
    mockBridgeExecute.mockReturnValueOnce(page([[5, 'e'], [4, 'd']]));
    await act(() => {
      result.current.fetchNextPage();
      result.current.fetchNextPage();
    });

    expect(mockBridgeExecute.mock.calls.slice(1).map((call) => call[1])).toEqual([[8], [6]]);
    expect(idsOf(result.current.data)).toEqual([9, 8, 7, 6, 5, 4]);
  });

  test('a write reads the loaded rows again from the start', async () => {
    mockBridgeExecute.mockReturnValueOnce(page([[9, 'i'], [8, 'h']]));
    const { result } = await renderHook(
      () => useInfiniteQuery({ schema, queryFn: ordered, pageSize: 2 }),
      { wrapper: withDbState(readyState) },
    );
    mockBridgeExecute.mockReturnValueOnce(page([[7, 'g'], [6, 'f']]));
    await act(() => { result.current.fetchNextPage(); });

    mockBridgeExecute.mockClear();
    mockBridgeExecute.mockReturnValueOnce(page([[10, 'j'], [9, 'i'], [8, 'h'], [7, 'g']]));
    await act(() => { capturedListener?.(); });

    expect(mockBridgeExecute.mock.calls).toEqual([
      ['SELECT * FROM "items" WHERE "deletedAt" IS NULL ORDER BY "id" DESC LIMIT 4', []],
    ]);
    expect(idsOf(result.current.data)).toEqual([10, 9, 8, 7]);
  });
});
