import type { AnySchema } from '../../../types';
import type { SalveDatabase } from '../../../specs/SalveDatabase.nitro';
import type { QueryResult } from '../../../specs/types';
import type { SelectQueryBuilder } from '../../../database/classes/QueryDb/classes/SelectQueryBuilder';
import { SalveDbContext } from '../../../provider/SalveDbContext';
import type { IDatabaseReadyState } from '../../../provider/types';
import React from 'react';
import { act, renderHook } from '@testing-library/react-native';
import { eq } from '../../../utils';

const mockBridgeExecute = jest.fn();

jest.mock('../../../database', () => {
  const { SelectQueryBuilder } = require('../../../database/classes/QueryDb/classes/SelectQueryBuilder');
  return {
    Database: {
      select: (schema: AnySchema) => new SelectQueryBuilder(schema, { execute: mockBridgeExecute } as unknown as SalveDatabase),
    },
  };
});

type SubscribeProps = { key: string, tables: string[], queryFn: () => unknown[], listener: () => void };

const mockCache = {
  getOrCreateEntry: jest.fn(),
  subscribeToEntry: jest.fn((_props: SubscribeProps) => () => {}),
  getSnapshot: jest.fn(),
};

jest.mock('../../../cache', () => ({ queryCache: mockCache }));

const { useQuery } = require('../index') as typeof import('../index');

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

beforeEach(() => {
  jest.clearAllMocks();
  mockCache.subscribeToEntry.mockReturnValue(() => {});
});

describe('useQuery — readiness gating', () => {
  test('does not touch the cache while the db is not ready', async () => {
    mockCache.getSnapshot.mockReturnValue(undefined);

    const { result } = await renderHook(() => useQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q.limit(10) }), {
      wrapper: withDbState(notReadyState),
    });

    expect(mockCache.getOrCreateEntry).not.toHaveBeenCalled();
    expect(result.current).toEqual({ data: null, error: null, isLoading: true });
  });

  test('surfaces the provider error without querying', async () => {
    mockCache.getSnapshot.mockReturnValue(undefined);
    const providerError = new Error('configure failed');

    const { result } = await renderHook(() => useQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q.limit(10) }), {
      wrapper: withDbState({ isReady: false, isLoading: false, error: providerError }),
    });

    expect(mockCache.getOrCreateEntry).not.toHaveBeenCalled();
    expect(result.current.error).toBe(providerError);
    expect(result.current.isLoading).toBe(false);
  });
});

describe('useQuery — once ready', () => {
  /** The key `useQuery` registers in the cache for a given query and deps. */
  async function keyOf(queryFn: (q: SelectQueryBuilder<AnySchema>) => SelectQueryBuilder<AnySchema>, deps?: string[]) {
    mockCache.getOrCreateEntry.mockClear();
    mockCache.getSnapshot.mockReturnValue(undefined);

    await renderHook(() => useQuery({ schema, queryFn, deps }), { wrapper: withDbState(readyState) });

    const [{ key }] = mockCache.getOrCreateEntry.mock.calls[0];
    return key as string;
  }

  test('registers the query in the cache for the schema table', async () => {
    mockCache.getSnapshot.mockReturnValue(undefined);

    await renderHook(() => useQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q.limit(10), deps: ['active'] }), {
      wrapper: withDbState(readyState),
    });

    const [{ key, tables, queryFn: run }] = mockCache.getOrCreateEntry.mock.calls[0];
    expect(typeof key).toBe('string');
    expect(tables).toEqual(['items']);
    expect(typeof run).toBe('function');
  });

  test('the cache key is the query itself, so the same query always gets the same key', async () => {
    const first = await keyOf((q) => q.where(eq('id', 1)).limit(10));
    const second = await keyOf((q) => q.where(eq('id', 1)).limit(10));

    expect(second).toBe(first);
  });

  test('a different filter, or only a different filter value, is a different key even with the same deps', async () => {
    const base = await keyOf((q) => q.where(eq('id', 1)).limit(10));

    expect(await keyOf((q) => q.where(eq('id', 2)).limit(10))).not.toBe(base);
    expect(await keyOf((q) => q.limit(10))).not.toBe(base);
    expect(await keyOf((q) => q.where(eq('id', 1)).limit(11))).not.toBe(base);
    expect(await keyOf((q) => q.where(eq('id', 1)).limit(10).offset(10))).not.toBe(base);
  });

  test('deps still take part in the key', async () => {
    const base = await keyOf((q) => q.limit(10), ['a']);

    expect(await keyOf((q) => q.limit(10), ['a'])).toBe(base);
    expect(await keyOf((q) => q.limit(10), ['b'])).not.toBe(base);
  });

  test('subscribes with the key, table and query it registered', async () => {
    mockCache.getSnapshot.mockReturnValue(undefined);

    await renderHook(() => useQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q.limit(10) }), {
      wrapper: withDbState(readyState),
    });

    const [registered] = mockCache.getOrCreateEntry.mock.calls[0];
    expect(mockCache.subscribeToEntry).toHaveBeenCalledTimes(1);
    const [subscribed] = mockCache.subscribeToEntry.mock.calls[0] as [SubscribeProps];
    expect(subscribed.key).toBe(registered.key);
    expect(subscribed.tables).toEqual(['items']);
    expect(subscribed.queryFn).toBe(registered.queryFn);
    expect(typeof subscribed.listener).toBe('function');
  });

  test('a query that does not compile is reported as the error, without touching the cache or the bridge', async () => {
    mockCache.getSnapshot.mockReturnValue(undefined);

    // `label` is neither the primary key nor indexed.
    const { result } = await renderHook(() => useQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q.where(eq('label', 'a')).limit(10) }), {
      wrapper: withDbState(readyState),
    });

    expect(result.current.data).toBeNull();
    expect(result.current.isLoading).toBe(false);
    expect((result.current.error as Error).message).toMatch(/index/i);
    expect(mockCache.getOrCreateEntry).not.toHaveBeenCalled();
    expect(mockCache.subscribeToEntry).not.toHaveBeenCalled();
    expect(mockBridgeExecute).not.toHaveBeenCalled();
  });

  test('running the registered query executes against the real bridge and maps rows', async () => {
    mockCache.getSnapshot.mockReturnValue(undefined);
    mockBridgeExecute.mockReturnValue({ columns: ['id', 'label'], rows: [[1, 'a']] } satisfies QueryResult);

    await renderHook(() => useQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q.limit(10) }), {
      wrapper: withDbState(readyState),
    });

    const [{ queryFn: run }] = mockCache.getOrCreateEntry.mock.calls[0];
    expect(run()).toEqual([{ id: 1, label: 'a' }]);
  });

  test('returns the cached entry data/error/loading from the cache snapshot', async () => {
    mockCache.getSnapshot.mockReturnValue({ data: [{ id: 1 }], error: null, tables: ['items'], queryFn: jest.fn(), listeners: new Set() });

    const { result } = await renderHook(() => useQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q.limit(10) }), {
      wrapper: withDbState(readyState),
    });

    expect(result.current).toEqual({ data: [{ id: 1 }], error: null, isLoading: false });
  });

  test('re-renders when the cache notifies the subscribed listener', async () => {
    let capturedListener: (() => void) | null = null;
    mockCache.subscribeToEntry.mockImplementation(({ listener }: SubscribeProps) => {
      capturedListener = listener;
      return () => {};
    });

    let snapshot: unknown = { data: [{ id: 1 }], error: null, tables: ['items'], queryFn: jest.fn(), listeners: new Set() };
    mockCache.getSnapshot.mockImplementation(() => snapshot);

    const { result } = await renderHook(() => useQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q.limit(10) }), {
      wrapper: withDbState(readyState),
    });

    expect(result.current.data).toEqual([{ id: 1 }]);

    snapshot = { data: [{ id: 2 }], error: null, tables: ['items'], queryFn: jest.fn(), listeners: new Set() };
    await act(() => { capturedListener?.(); });

    expect(result.current.data).toEqual([{ id: 2 }]);
  });
});
