import type { AnySchema } from '../../../types';
import type { SalveDatabase } from '../../../specs/SalveDatabase.nitro';
import type { QueryResult } from '../../../specs/types';
import type { SelectQueryBuilder } from '../../../database/classes/QueryDb/classes/SelectQueryBuilder';
import { SalveDbContext } from '../../../provider/SalveDbContext';
import type { IDatabaseReadyState } from '../../../provider/types';
import React from 'react';
import { act, renderHook } from '@testing-library/react-native';

const mockBridgeExecute = jest.fn();

jest.mock('../../../database', () => {
  const { SelectQueryBuilder } = require('../../../database/classes/QueryDb/classes/SelectQueryBuilder');
  return {
    Database: {
      select: (schema: AnySchema) => new SelectQueryBuilder(schema, { execute: mockBridgeExecute } as unknown as SalveDatabase),
    },
  };
});

const mockThrottleMs = 16;
let capturedNativeCallback: ((tables: string[]) => void) | null = null;

// The real cache, throttled the way `Database.configure()` throttles it by default.
jest.mock('../../../cache', () => {
  const { QueryCache } = require('../../../cache/QueryCache.class');
  const cache = new QueryCache(
    (callback: (tables: string[]) => void) => {
      capturedNativeCallback = callback;
      return 0;
    },
    () => {},
    { getThrottleMs: () => mockThrottleMs },
  );
  cache.subscribeNative();
  return { queryCache: cache };
});

const { useQuery } = require('../index') as typeof import('../index');

const schema: AnySchema = {
  name: 'items',
  version: 1,
  primaryKey: 'id',
  columns: { id: { type: 'integer' } },
};

const readyState: IDatabaseReadyState = { isReady: true, isLoading: false, error: null };

function ReadyWrapper({ children }: { children: React.ReactNode }) {
  return <SalveDbContext.Provider value={readyState}>{children}</SalveDbContext.Provider>;
}

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

describe('useQuery — a burst of transactions', () => {
  test('50 transactions on its table re-run the query twice, not 50 times, and it ends on the complete result', async () => {
    let rowCount = 0;
    mockBridgeExecute.mockImplementation((): QueryResult => ({
      columns: ['id'],
      rows: Array.from({ length: rowCount }, (_, id) => [id]),
    }));

    let renders = 0;
    const { result } = await renderHook(
      () => {
        renders++;
        return useQuery({ schema, queryFn: (q: SelectQueryBuilder<AnySchema>) => q.limit(100) });
      },
      { wrapper: ReadyWrapper },
    );
    expect(result.current.data).toEqual([]);
    const runsAfterMount = mockBridgeExecute.mock.calls.length;
    const rendersAfterMount = renders;

    await act(async () => {
      for (let i = 0; i < 50; i++) {
        rowCount++;
        capturedNativeCallback?.(['items']);
      }
    });

    // The first notification refreshed right away; the other 49 wait for the end of the window.
    expect(mockBridgeExecute.mock.calls.length - runsAfterMount).toBe(1);
    expect(result.current.data).toHaveLength(1);

    await act(async () => { jest.advanceTimersByTime(mockThrottleMs); });

    expect(mockBridgeExecute.mock.calls.length - runsAfterMount).toBe(2);
    expect(result.current.data).toHaveLength(50);
    expect(renders - rendersAfterMount).toBe(2);
  });
});
