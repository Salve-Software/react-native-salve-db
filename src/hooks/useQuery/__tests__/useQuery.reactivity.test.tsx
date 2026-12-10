import type { AnySchema } from '../../../types';
import type { SalveDatabase } from '../../../specs/SalveDatabase.nitro';
import type { QueryResult } from '../../../specs/types';
import type { SelectQueryBuilder } from '../../../database/classes/QueryDb/classes/SelectQueryBuilder';
import { SalveDbContext } from '../../../provider/SalveDbContext';
import type { IDatabaseReadyState } from '../../../provider/types';
import React from 'react';
import { act, renderHook } from '@testing-library/react-native';
import { eq } from '../../../utils';
import { ENTRY_GC_DELAY_MS } from '../../../cache/constants';

const mockBridgeExecute = jest.fn();

jest.mock('../../../database', () => {
  const { SelectQueryBuilder } = require('../../../database/classes/QueryDb/classes/SelectQueryBuilder');
  return {
    Database: {
      select: (schema: AnySchema) => new SelectQueryBuilder(schema, { execute: mockBridgeExecute } as unknown as SalveDatabase),
    },
  };
});

let capturedNativeCallback: ((tables: string[]) => void) | null = null;

jest.mock('../../../cache', () => {
  const { QueryCache } = require('../../../cache/QueryCache.class');
  const cache = new QueryCache(
    (callback: (tables: string[]) => void) => {
      capturedNativeCallback = callback;
      return 0;
    },
    () => {},
  );
  cache.subscribeNative();
  return { queryCache: cache };
});

const { useQuery } = require('../index') as typeof import('../index');
const { queryCache } = require('../../../cache') as typeof import('../../../cache');

const schema: AnySchema = {
  name: 'items',
  version: 1,
  primaryKey: 'id',
  columns: {
    id: { type: 'integer' },
    label: { type: 'text' },
  },
};

const notReadyState: IDatabaseReadyState = { isReady: false, isLoading: true, error: null };
const readyState: IDatabaseReadyState = { isReady: true, isLoading: false, error: null };

beforeEach(() => {
  mockBridgeExecute.mockReset();
  // An entry outlives its component for a grace period, so each test starts from an empty cache.
  queryCache.unsubscribeNative();
  queryCache.subscribeNative();
});

/**
 * Regression test for a bug where `useQuery`'s `subscribe` (passed to
 * `useSyncExternalStore`) was memoized only on `key`. When the very first
 * render happened before the db was ready, `subscribeToEntry` found no
 * cache entry yet (nothing to subscribe to) and returned a no-op. Once the
 * db became ready, React never re-invoked `subscribe` (same identity), so
 * the listener was never actually attached — a real native write updated
 * the cache entry silently, but the component only reflected it on the
 * next unrelated re-render.
 */
describe('useQuery — reactivity across a not-ready → ready transition', () => {
  test('a native write notification updates the hook even if isReady flips after the first render', async () => {
    mockBridgeExecute.mockReturnValue({ columns: ['id', 'label'], rows: [[1, 'a']] } satisfies QueryResult);

    let dbState: IDatabaseReadyState = notReadyState;
    function Wrapper({ children }: { children: React.ReactNode }) {
      return <SalveDbContext.Provider value={dbState}>{children}</SalveDbContext.Provider>;
    }

    const { result, rerender } = await renderHook<ReturnType<typeof useQuery>, void>(
      () => useQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q.limit(10) }),
      { wrapper: Wrapper },
    );

    expect(result.current).toEqual({ data: null, error: null, isLoading: true });

    dbState = readyState;
    await act(async () => rerender());

    expect(result.current.data).toEqual([{ id: 1, label: 'a' }]);
    expect(capturedNativeCallback).not.toBeNull();

    mockBridgeExecute.mockReturnValue({ columns: ['id', 'label'], rows: [[1, 'a'], [2, 'b']] } satisfies QueryResult);

    await act(async () => capturedNativeCallback?.(['items']));

    expect(result.current.data).toEqual([{ id: 1, label: 'a' }, { id: 2, label: 'b' }]);
  });
});

/** A table of `items` behind the fake bridge: answers `WHERE "id" = ?` like SQLite would. */
function serveItems(items: Array<[number, string]>) {
  mockBridgeExecute.mockImplementation((_sql: string, params: unknown[]): QueryResult => ({
    columns: ['id', 'label'],
    rows: params.length === 0 ? items : items.filter(([id]) => id === params[0]),
  }));
}

function ReadyWrapper({ children }: { children: React.ReactNode }) {
  return <SalveDbContext.Provider value={readyState}>{children}</SalveDbContext.Provider>;
}

describe('useQuery — one cache entry per query', () => {
  test('two components on the same table, with the same deps and different filters, each get their own rows', async () => {
    serveItems([[1, 'a'], [2, 'b']]);

    const first = await renderHook(
      () => useQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q.where(eq('id', 1)).limit(10) }),
      { wrapper: ReadyWrapper },
    );
    const second = await renderHook(
      () => useQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q.where(eq('id', 2)).limit(10) }),
      { wrapper: ReadyWrapper },
    );

    expect(first.result.current.data).toEqual([{ id: 1, label: 'a' }]);
    expect(second.result.current.data).toEqual([{ id: 2, label: 'b' }]);

    // And each keeps following its own query after a write.
    serveItems([[1, 'a2'], [2, 'b2']]);
    await act(async () => capturedNativeCallback?.(['items']));

    expect(first.result.current.data).toEqual([{ id: 1, label: 'a2' }]);
    expect(second.result.current.data).toEqual([{ id: 2, label: 'b2' }]);
  });

  test('a filter value that changes between renders switches to the rows of the new query in the same render', async () => {
    serveItems([[1, 'a'], [2, 'b']]);

    const { result, rerender } = await renderHook(
      ({ id }: { id: number }) => useQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q.where(eq('id', id)).limit(10) }),
      { wrapper: ReadyWrapper, initialProps: { id: 1 } },
    );
    expect(result.current.data).toEqual([{ id: 1, label: 'a' }]);

    // No `deps` were passed: the key follows the query on its own.
    await act(async () => rerender({ id: 2 }));

    expect(result.current).toEqual({ data: [{ id: 2, label: 'b' }], error: null, isLoading: false });
  });

  test('two components running the same query share one execution', async () => {
    serveItems([[1, 'a']]);
    const sameQuery = () => useQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q.where(eq('id', 1)).limit(10) });

    const first = await renderHook(sameQuery, { wrapper: ReadyWrapper });
    const second = await renderHook(sameQuery, { wrapper: ReadyWrapper });

    expect(mockBridgeExecute).toHaveBeenCalledTimes(1);
    expect(second.result.current.data).toBe(first.result.current.data);
  });
});

describe('useQuery — subscription lifecycle', () => {
  test('returns the rows on the very first render once the db is ready', async () => {
    serveItems([[1, 'a']]);
    const renders: Array<ReturnType<typeof useQuery>> = [];

    await renderHook(
      () => {
        const state = useQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q.limit(10) });
        renders.push(state);
        return state;
      },
      { wrapper: ReadyWrapper },
    );

    expect(renders[0]).toEqual({ data: [{ id: 1, label: 'a' }], error: null, isLoading: false });
  });

  // In development StrictMode runs every effect as setup, cleanup, setup. This test renderer
  // only repeats the render, so the subscription is replayed by hand the way React Native does it.
  test('inside React.StrictMode, a write to the table still updates the component', async () => {
    const useSyncExternalStore = React.useSyncExternalStore;
    const strictEffects = jest.spyOn(React, 'useSyncExternalStore').mockImplementation((subscribe, getSnapshot) => {
      const replayed = React.useCallback((onStoreChange: () => void) => {
        subscribe(onStoreChange)();
        return subscribe(onStoreChange);
      }, [subscribe]);
      return useSyncExternalStore(replayed, getSnapshot);
    });

    try {
      serveItems([[1, 'a']]);

      const { result } = await renderHook(
        () => useQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q.limit(10) }),
        { wrapper: ({ children }: { children: React.ReactNode }) => <React.StrictMode><ReadyWrapper>{children}</ReadyWrapper></React.StrictMode> },
      );
      expect(result.current.data).toEqual([{ id: 1, label: 'a' }]);

      serveItems([[1, 'a'], [2, 'b']]);
      await act(async () => capturedNativeCallback?.(['items']));

      expect(result.current.data).toEqual([{ id: 1, label: 'a' }, { id: 2, label: 'b' }]);
    } finally {
      strictEffects.mockRestore();
    }
  });

  test('a remount shortly after an unmount reuses the result; once the grace period is over the query runs again', async () => {
    jest.useFakeTimers();
    try {
      serveItems([[1, 'a']]);
      const mount = () => renderHook(
        () => useQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q.where(eq('id', 1)).limit(10) }),
        { wrapper: ReadyWrapper },
      );

      const first = await mount();
      expect(mockBridgeExecute).toHaveBeenCalledTimes(1);
      await first.unmount();

      const second = await mount();
      expect(second.result.current.data).toEqual([{ id: 1, label: 'a' }]);
      expect(mockBridgeExecute).toHaveBeenCalledTimes(1);
      await second.unmount();

      jest.advanceTimersByTime(ENTRY_GC_DELAY_MS);

      const third = await mount();
      expect(third.result.current.data).toEqual([{ id: 1, label: 'a' }]);
      expect(mockBridgeExecute).toHaveBeenCalledTimes(2);
      await third.unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  test('a write that lands while nobody is mounted is not served stale to the next mount', async () => {
    serveItems([[1, 'a']]);
    const mount = () => renderHook(
      () => useQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q.where(eq('id', 1)).limit(10) }),
      { wrapper: ReadyWrapper },
    );

    const first = await mount();
    await first.unmount();

    serveItems([[1, 'changed']]);
    await act(async () => capturedNativeCallback?.(['items']));

    const second = await mount();
    expect(second.result.current.data).toEqual([{ id: 1, label: 'changed' }]);
  });
});

describe('useQuery — renders only when its own result changed', () => {
  async function mountCounting() {
    let renders = 0;
    const hook = await renderHook(
      () => {
        renders++;
        return useQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q.limit(10) });
      },
      { wrapper: ReadyWrapper },
    );
    return { ...hook, renderCount: () => renders };
  }

  test('a write that the query does not return, and a rewrite with the same values, do not re-render', async () => {
    serveItems([[1, 'a'], [2, 'b']]);
    const { result, renderCount } = await mountCounting();
    const rendersBefore = renderCount();
    const dataBefore = result.current.data;

    // The table changed, but the rows this query returns did not.
    await act(async () => capturedNativeCallback?.(['items']));
    serveItems([[1, 'a'], [2, 'b']]);
    await act(async () => capturedNativeCallback?.(['items']));

    expect(mockBridgeExecute).toHaveBeenCalledTimes(3); // both writes did re-run the query
    expect(renderCount()).toBe(rendersBefore);
    expect(result.current.data).toBe(dataBefore);
  });

  test('a changed row re-renders once, and the rows that did not change keep their objects', async () => {
    serveItems([[1, 'a'], [2, 'b']]);
    const { result, renderCount } = await mountCounting();
    const rendersBefore = renderCount();
    const [first, second] = result.current.data as Array<Record<string, unknown>>;

    serveItems([[1, 'a'], [2, 'changed']]);
    await act(async () => capturedNativeCallback?.(['items']));

    const after = result.current.data as Array<Record<string, unknown>>;
    expect(renderCount()).toBe(rendersBefore + 1);
    expect(after).toEqual([{ id: 1, label: 'a' }, { id: 2, label: 'changed' }]);
    expect(after[0]).toBe(first);
    expect(after[1]).not.toBe(second);
  });
});
