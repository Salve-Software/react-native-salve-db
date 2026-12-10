import React, { useEffect } from 'react';
import { describe, it, expect, render, waitFor } from 'react-native-harness';
import { Database, SalveDbProvider, eq, gte, useDatabaseReady, useInfiniteQuery, useQuery } from '@salve-software/react-native-salve-db';
import type { AnySchema, IDatabaseReadyState } from '@salve-software/react-native-salve-db';

function uniqueName(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
}

/** `useQuery`'s row type is inferred from the schema's literal `columns` shape — keep schema objects `satisfies AnySchema`, never `: AnySchema`, or that literal shape is lost. */
type UseQueryResultOf<TSchema extends AnySchema> = ReturnType<typeof useQuery<TSchema>>;
type UseInfiniteQueryResultOf<TSchema extends AnySchema> = ReturnType<typeof useInfiniteQuery<TSchema>>;

/** MigrationEngine injects `deletedAt` into every schema, sync-enabled or not — a live row always carries it as `null`. */
function row(id: number): { id: number; deletedAt: null } {
  return { id, deletedAt: null };
}

/**
 * `react-native-harness`'s `render()` exposes no DOM/tree query API — only
 * `rerender`/`unmount`. So instead of asserting on rendered output, every
 * probe below reports the hook's return value out to a plain closure via
 * `useEffect` (fires on every render, since `useQuery`/`useDatabaseReady`
 * return a fresh object each time), and the test asserts on that captured
 * value with `waitFor`. This still exercises the real Provider mount,
 * native SQLite, and native `subscribeToChanges` push end to end.
 */
function ReadyProbe({ onState }: { onState: (state: IDatabaseReadyState) => void }) {
  const state = useDatabaseReady();
  useEffect(() => onState(state));
  return null;
}

describe('SalveDbProvider + useDatabaseReady — real async configure/register lifecycle', () => {
  it('starts loading, then flips to ready once configure/register resolve', async () => {
    const schema = {
      name: uniqueName('hook_ready'),
      version: 1,
      primaryKey: 'id',
      columns: { id: { type: 'integer' } },
    } satisfies AnySchema;

    const states: IDatabaseReadyState[] = [];

    await render(
      <SalveDbProvider config={{ name: uniqueName('e2e_provider_ready') }} schemas={[schema]}>
        <ReadyProbe onState={(state) => { states.push(state); }} />
      </SalveDbProvider>
    );

    await waitFor(() => expect(states.at(-1)?.isReady).toBe(true));

    // configure() is synchronous but register() is a real async native call,
    // so a loading state is only guaranteed to be observable if it wasn't
    // fast enough to resolve inside render()'s own initial flush — assert on
    // every state actually seen instead of a fixed capture count.
    const [ready, ...loading] = [...states].reverse();
    expect(ready).toEqual({ isReady: true, isLoading: false, error: null });
    loading.forEach((state) => {
      expect(state).toEqual({ isReady: false, isLoading: true, error: null });
    });
  });

  it('surfaces a register() failure as the error state instead of throwing', async () => {
    const badSchema = {
      name: uniqueName('hook_bad'),
      version: 1,
      primaryKey: 'missing_id',
      columns: { id: { type: 'integer' } },
    } as AnySchema;

    let latest: IDatabaseReadyState | undefined;

    await render(
      <SalveDbProvider config={{ name: uniqueName('e2e_provider_error') }} schemas={[badSchema]}>
        <ReadyProbe onState={(state) => { latest = state; }} />
      </SalveDbProvider>
    );

    await waitFor(() => expect(latest?.error).not.toBeNull());
    expect(latest?.isReady).toBe(false);
    expect(latest?.isLoading).toBe(false);
    expect(String(latest?.error)).toContain("primaryKey 'missing_id' must exist in schema.columns");
  });
});

function QueryProbe<TSchema extends AnySchema>({ schema, onResult }: {
  schema: TSchema;
  onResult: (result: UseQueryResultOf<TSchema>) => void;
}) {
  const result = useQuery({ schema, queryFn: (q) => q.orderBy('id', 'asc').limit(50) });
  useEffect(() => onResult(result));
  return null;
}

describe('useQuery — real reactivity through the full native bridge', () => {
  it('picks up rows inserted from outside the component, and drops deleted ones', async () => {
    const schema = {
      name: uniqueName('hook_live'),
      version: 1,
      primaryKey: 'id',
      columns: { id: { type: 'integer' } },
    } satisfies AnySchema;
    const config = { name: uniqueName('e2e_live_query') };

    let latest: UseQueryResultOf<typeof schema> | undefined;

    await render(
      <SalveDbProvider config={config} schemas={[schema]}>
        <QueryProbe schema={schema} onResult={(result) => { latest = result; }} />
      </SalveDbProvider>
    );

    await waitFor(() => expect(latest?.data).toEqual([]));

    Database.insert(schema).values({ id: 1 }).execute();
    await waitFor(() => expect(latest?.data).toEqual([row(1)]));

    Database.insert(schema).values({ id: 2 }).execute();
    await waitFor(() => expect(latest?.data).toEqual([row(1), row(2)]));

    Database.delete(schema).where(eq('id', 1)).execute();
    await waitFor(() => expect(latest?.data).toEqual([row(2)]));
  });

  it('a bare delete (no where()) on a schema without sync still notifies live queries (#63)', async () => {
    const schema = {
      name: uniqueName('hook_bare_delete_no_sync'),
      version: 1,
      primaryKey: 'id',
      columns: { id: { type: 'integer' } },
    } satisfies AnySchema;
    const config = { name: uniqueName('e2e_bare_delete_no_sync') };

    let latest: UseQueryResultOf<typeof schema> | undefined;

    await render(
      <SalveDbProvider config={config} schemas={[schema]}>
        <QueryProbe schema={schema} onResult={(result) => { latest = result; }} />
      </SalveDbProvider>
    );

    await waitFor(() => expect(latest?.data).toEqual([]));

    Database.insert(schema).values({ id: 1 }).execute();
    Database.insert(schema).values({ id: 2 }).execute();
    await waitFor(() => expect(latest?.data).toEqual([row(1), row(2)]));

    // No `.where()` — this is the exact repro from #63: on a schema with no
    // `sync` block, SQLite's truncate optimization used to skip the update
    // hook entirely for a WHERE-less DELETE, so this write never reached
    // the live query below.
    Database.delete(schema).execute();

    await waitFor(() => expect(latest?.data).toEqual([]));
  });

  it('two components querying the same schema+deps both react to one write', async () => {
    const schema = {
      name: uniqueName('hook_shared'),
      version: 1,
      primaryKey: 'id',
      columns: { id: { type: 'integer' } },
    } satisfies AnySchema;
    const config = { name: uniqueName('e2e_shared_query') };

    let latestA: UseQueryResultOf<typeof schema> | undefined;
    let latestB: UseQueryResultOf<typeof schema> | undefined;

    await render(
      <SalveDbProvider config={config} schemas={[schema]}>
        <QueryProbe schema={schema} onResult={(result) => { latestA = result; }} />
        <QueryProbe schema={schema} onResult={(result) => { latestB = result; }} />
      </SalveDbProvider>
    );

    await waitFor(() => {
      expect(latestA?.data).toEqual([]);
      expect(latestB?.data).toEqual([]);
    });

    Database.insert(schema).values({ id: 1 }).execute();

    await waitFor(() => {
      expect(latestA?.data).toEqual([row(1)]);
      expect(latestB?.data).toEqual([row(1)]);
    });
  });
});

function FilteredQueryProbe<TSchema extends AnySchema>({ schema, minId, onResult }: {
  schema: TSchema;
  minId: number;
  onResult: (result: UseQueryResultOf<TSchema>) => void;
}) {
  const result = useQuery({
    schema,
    queryFn: (q) => q.where(gte('id', minId)).orderBy('id', 'asc').limit(50),
    deps: [minId],
  });
  useEffect(() => onResult(result));
  return null;
}

describe('useQuery — deps drive re-query, not just table writes', () => {
  it('re-runs the query with a narrower result set when deps change', async () => {
    const schema = {
      name: uniqueName('hook_deps'),
      version: 1,
      primaryKey: 'id',
      columns: { id: { type: 'integer' } },
    } satisfies AnySchema;
    const config = { name: uniqueName('e2e_deps_query') };

    let latest: UseQueryResultOf<typeof schema> | undefined;

    const { rerender } = await render(
      <SalveDbProvider config={config} schemas={[schema]}>
        <FilteredQueryProbe schema={schema} minId={1} onResult={(result) => { latest = result; }} />
      </SalveDbProvider>
    );

    await waitFor(() => expect(latest?.data).toEqual([]));

    Database.insert(schema).values({ id: 1 }).execute();
    Database.insert(schema).values({ id: 2 }).execute();
    Database.insert(schema).values({ id: 3 }).execute();
    Database.insert(schema).values({ id: 4 }).execute();

    await waitFor(() => expect(latest?.data).toEqual([row(1), row(2), row(3), row(4)]));

    await rerender(
      <SalveDbProvider config={config} schemas={[schema]}>
        <FilteredQueryProbe schema={schema} minId={3} onResult={(result) => { latest = result; }} />
      </SalveDbProvider>
    );

    await waitFor(() => expect(latest?.data).toEqual([row(3), row(4)]));
  });
});

/** Same query as `FilteredQueryProbe`, but the filter value is not listed in `deps`. */
function UndeclaredFilterProbe<TSchema extends AnySchema>({ schema, minId, onResult }: {
  schema: TSchema;
  minId: number;
  onResult: (result: UseQueryResultOf<TSchema>) => void;
}) {
  const result = useQuery({
    schema,
    queryFn: (q) => q.where(gte('id', minId)).orderBy('id', 'asc').limit(50),
  });
  useEffect(() => onResult(result));
  return null;
}

describe('useQuery — the cache is keyed by the query itself', () => {
  it('two components with different filters and the same deps each get their own rows', async () => {
    const schema = {
      name: uniqueName('hook_own_rows'),
      version: 1,
      primaryKey: 'id',
      columns: { id: { type: 'integer' } },
    } satisfies AnySchema;
    const config = { name: uniqueName('e2e_own_rows_query') };

    let latestAll: UseQueryResultOf<typeof schema> | undefined;
    let latestTail: UseQueryResultOf<typeof schema> | undefined;

    await render(
      <SalveDbProvider config={config} schemas={[schema]}>
        <UndeclaredFilterProbe schema={schema} minId={1} onResult={(result) => { latestAll = result; }} />
        <UndeclaredFilterProbe schema={schema} minId={3} onResult={(result) => { latestTail = result; }} />
      </SalveDbProvider>
    );

    await waitFor(() => {
      expect(latestAll?.data).toEqual([]);
      expect(latestTail?.data).toEqual([]);
    });

    Database.insert(schema).values({ id: 1 }).execute();
    Database.insert(schema).values({ id: 2 }).execute();
    Database.insert(schema).values({ id: 3 }).execute();
    Database.insert(schema).values({ id: 4 }).execute();

    await waitFor(() => {
      expect(latestAll?.data).toEqual([row(1), row(2), row(3), row(4)]);
      expect(latestTail?.data).toEqual([row(3), row(4)]);
    });
  });

  it('a filter value that is not in deps still re-runs the query when it changes', async () => {
    const schema = {
      name: uniqueName('hook_undeclared_dep'),
      version: 1,
      primaryKey: 'id',
      columns: { id: { type: 'integer' } },
    } satisfies AnySchema;
    const config = { name: uniqueName('e2e_undeclared_dep_query') };

    let latest: UseQueryResultOf<typeof schema> | undefined;

    const { rerender } = await render(
      <SalveDbProvider config={config} schemas={[schema]}>
        <UndeclaredFilterProbe schema={schema} minId={1} onResult={(result) => { latest = result; }} />
      </SalveDbProvider>
    );

    await waitFor(() => expect(latest?.data).toEqual([]));

    Database.insert(schema).values({ id: 1 }).execute();
    Database.insert(schema).values({ id: 2 }).execute();
    Database.insert(schema).values({ id: 3 }).execute();

    await waitFor(() => expect(latest?.data).toEqual([row(1), row(2), row(3)]));

    await rerender(
      <SalveDbProvider config={config} schemas={[schema]}>
        <UndeclaredFilterProbe schema={schema} minId={3} onResult={(result) => { latest = result; }} />
      </SalveDbProvider>
    );

    await waitFor(() => expect(latest?.data).toEqual([row(3)]));
  });
});

describe('useQuery — inside React.StrictMode', () => {
  it('still follows writes after StrictMode replays the subscription', async () => {
    const schema = {
      name: uniqueName('hook_strict'),
      version: 1,
      primaryKey: 'id',
      columns: { id: { type: 'integer' } },
    } satisfies AnySchema;
    const config = { name: uniqueName('e2e_strict_query') };

    let latest: UseQueryResultOf<typeof schema> | undefined;

    // StrictMode sits inside the provider: only the query's own effects are replayed here.
    await render(
      <SalveDbProvider config={config} schemas={[schema]}>
        <React.StrictMode>
          <QueryProbe schema={schema} onResult={(result) => { latest = result; }} />
        </React.StrictMode>
      </SalveDbProvider>
    );

    await waitFor(() => expect(latest?.data).toEqual([]));

    Database.insert(schema).values({ id: 1 }).execute();
    await waitFor(() => expect(latest?.data).toEqual([row(1)]));

    Database.insert(schema).values({ id: 2 }).execute();
    await waitFor(() => expect(latest?.data).toEqual([row(1), row(2)]));
  });
});

/** Reports during render (not in an effect), so every render is counted, including one that changes nothing. */
function RenderCountingProbe<TSchema extends AnySchema>({ schema, minId, onRender }: {
  schema: TSchema;
  minId: number;
  onRender: (result: UseQueryResultOf<TSchema>) => void;
}) {
  const result = useQuery({
    schema,
    queryFn: (q) => q.where(gte('id', minId)).orderBy('id', 'asc').limit(50),
  });
  onRender(result);
  return null;
}

describe('useQuery — renders only when its own result changed', () => {
  it('a write outside the result and a rewrite with the same values do not re-render; unchanged rows keep their object', async () => {
    const schema = {
      name: uniqueName('hook_same_result'),
      version: 1,
      primaryKey: 'id',
      columns: {
        id: { type: 'integer' },
        label: { type: 'text', nullable: true },
      },
    } satisfies AnySchema;
    const config = { name: uniqueName('e2e_same_result_query') };

    let renders = 0;
    let latest: UseQueryResultOf<typeof schema> | undefined;

    await render(
      <SalveDbProvider config={config} schemas={[schema]}>
        <RenderCountingProbe schema={schema} minId={10} onRender={(result) => { renders++; latest = result; }} />
      </SalveDbProvider>
    );

    await waitFor(() => expect(latest?.data).toEqual([]));

    Database.insert(schema).values({ id: 10, label: 'kept' }).execute();
    await waitFor(() => expect(latest?.data).toEqual([{ ...row(10), label: 'kept' }]));

    const rendersBefore = renders;
    const keptRow = latest?.data?.[0];

    // Neither write changes what the query returns: one row is below minId, the other is rewritten as it was.
    Database.insert(schema).values({ id: 1, label: 'outside' }).execute();
    Database.update(schema).set({ label: 'kept' }).where(eq('id', 10)).execute();
    // This one does, and by the time it shows up the two notifications above have been handled.
    Database.insert(schema).values({ id: 11, label: 'new' }).execute();

    await waitFor(() => expect(latest?.data).toEqual([
      { ...row(10), label: 'kept' },
      { ...row(11), label: 'new' },
    ]));

    expect(renders).toBe(rendersBefore + 1);
    expect(latest?.data?.[0]).toBe(keptRow);
  });
});

describe('useQuery — a burst of transactions', () => {
  it('50 transactions in a tight loop end on the complete result', async () => {
    const schema = {
      name: uniqueName('hook_burst'),
      version: 1,
      primaryKey: 'id',
      columns: { id: { type: 'integer' } },
    } satisfies AnySchema;
    const config = { name: uniqueName('e2e_burst_query') };

    let latest: UseQueryResultOf<typeof schema> | undefined;

    await render(
      <SalveDbProvider config={config} schemas={[schema]}>
        <QueryProbe schema={schema} onResult={(result) => { latest = result; }} />
      </SalveDbProvider>
    );

    await waitFor(() => expect(latest?.data).toEqual([]));

    // Refreshes are throttled, so the last transactions are only seen by the deferred refresh.
    for (let id = 1; id <= 50; id++) {
      Database.transaction((tx) => { tx.insert(schema).values({ id }).execute(); });
    }

    await waitFor(() => expect(latest?.data).toHaveLength(50));
    expect(latest?.data?.[0]).toEqual(row(1));
    expect(latest?.data?.[49]).toEqual(row(50));
  });
});

function UnindexedWhereProbe<TSchema extends AnySchema>({ schema, onResult }: {
  schema: TSchema;
  onResult: (result: UseQueryResultOf<TSchema>) => void;
}) {
  const result = useQuery({ schema, queryFn: (q) => q.where(eq('title', 'x')).limit(10) });
  useEffect(() => onResult(result));
  return null;
}

describe('useQuery — a throwing queryFn surfaces via `error`, not a crash', () => {
  it('where() on a non-indexed column is caught and exposed as `error`, data stays null', async () => {
    const schema = {
      name: uniqueName('hook_unindexed'),
      version: 1,
      primaryKey: 'id',
      columns: {
        id: { type: 'integer' },
        title: { type: 'text' },
      },
    } satisfies AnySchema;
    const config = { name: uniqueName('e2e_unindexed_query') };

    let latest: UseQueryResultOf<typeof schema> | undefined;

    await render(
      <SalveDbProvider config={config} schemas={[schema]}>
        <UnindexedWhereProbe schema={schema} onResult={(result) => { latest = result; }} />
      </SalveDbProvider>
    );

    await waitFor(() => expect(latest?.error).not.toBeNull());
    expect(latest?.data).toBeNull();
    expect(String(latest?.error)).toContain(
      'Synchronous execute() requires an index covering column "title" as its leading column'
    );
  });
});

function InfiniteQueryProbe<TSchema extends AnySchema>({ schema, pageSize, onResult }: {
  schema: TSchema;
  pageSize: number;
  onResult: (result: UseInfiniteQueryResultOf<TSchema>) => void;
}) {
  const result = useInfiniteQuery({ schema, queryFn: (q) => q.orderBy('id', 'asc'), pageSize });
  useEffect(() => onResult(result));
  return null;
}

describe('useInfiniteQuery — paginated loading through the full native bridge', () => {
  it('loads the first page only, then accumulates further pages via fetchNextPage()', async () => {
    const schema = {
      name: uniqueName('infinite_pages'),
      version: 1,
      primaryKey: 'id',
      columns: { id: { type: 'integer' } },
    } satisfies AnySchema;
    const config = { name: uniqueName('e2e_infinite_pages') };

    let latest: UseInfiniteQueryResultOf<typeof schema> | undefined;

    await render(
      <SalveDbProvider config={config} schemas={[schema]}>
        <InfiniteQueryProbe schema={schema} pageSize={2} onResult={(result) => { latest = result; }} />
      </SalveDbProvider>
    );

    await waitFor(() => expect(latest?.data).toEqual([]));

    for (let i = 1; i <= 5; i++) {
      Database.insert(schema).values({ id: i }).execute();
    }

    await waitFor(() => expect(latest?.data).toEqual([row(1), row(2)]));
    expect(latest?.hasNextPage).toBe(true);

    latest?.fetchNextPage();
    await waitFor(() => expect(latest?.data).toEqual([row(1), row(2), row(3), row(4)]));
    expect(latest?.hasNextPage).toBe(true);

    latest?.fetchNextPage();
    await waitFor(() => expect(latest?.data).toEqual([row(1), row(2), row(3), row(4), row(5)]));
    expect(latest?.hasNextPage).toBe(false);
  });

  it('a write keeps the loaded pages: the window is read again in place', async () => {
    const schema = {
      name: uniqueName('infinite_window'),
      version: 1,
      primaryKey: 'id',
      columns: { id: { type: 'integer' } },
    } satisfies AnySchema;
    const config = { name: uniqueName('e2e_infinite_window') };

    let latest: UseInfiniteQueryResultOf<typeof schema> | undefined;

    await render(
      <SalveDbProvider config={config} schemas={[schema]}>
        <InfiniteQueryProbe schema={schema} pageSize={2} onResult={(result) => { latest = result; }} />
      </SalveDbProvider>
    );

    await waitFor(() => expect(latest?.data).toEqual([]));

    Database.insert(schema).values({ id: 1 }).execute();
    Database.insert(schema).values({ id: 2 }).execute();
    Database.insert(schema).values({ id: 3 }).execute();

    await waitFor(() => expect(latest?.data).toEqual([row(1), row(2)]));
    latest?.fetchNextPage();
    await waitFor(() => expect(latest?.data).toEqual([row(1), row(2), row(3)]));
    expect(latest?.hasNextPage).toBe(false);

    Database.insert(schema).values({ id: 4 }).execute();

    // Two pages were asked for, so the new row completes the second one instead of collapsing the list to the first.
    await waitFor(() => expect(latest?.data).toEqual([row(1), row(2), row(3), row(4)]));
    expect(latest?.hasNextPage).toBe(true);
  });

  it('three pages loaded, then a row of the first page changes: still three pages, and only that row is a new object', async () => {
    const schema = {
      name: uniqueName('infinite_update'),
      version: 1,
      primaryKey: 'id',
      columns: {
        id: { type: 'integer' },
        label: { type: 'text', nullable: true },
      },
    } satisfies AnySchema;
    const config = { name: uniqueName('e2e_infinite_update') };

    let latest: UseInfiniteQueryResultOf<typeof schema> | undefined;

    await render(
      <SalveDbProvider config={config} schemas={[schema]}>
        <InfiniteQueryProbe schema={schema} pageSize={2} onResult={(result) => { latest = result; }} />
      </SalveDbProvider>
    );

    await waitFor(() => expect(latest?.data).toEqual([]));

    for (let id = 1; id <= 7; id++) {
      Database.insert(schema).values({ id, label: `row ${id}` }).execute();
    }
    await waitFor(() => expect(latest?.data).toHaveLength(2));
    latest?.fetchNextPage();
    await waitFor(() => expect(latest?.data).toHaveLength(4));
    latest?.fetchNextPage();
    await waitFor(() => expect(latest?.data).toHaveLength(6));

    const before = latest?.data ?? [];

    Database.update(schema).set({ label: 'changed' }).where(eq('id', 2)).execute();

    await waitFor(() => expect(latest?.data?.[1]).toEqual({ ...row(2), label: 'changed' }));
    const after = latest?.data ?? [];
    expect(after.map((item) => item.id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(latest?.hasNextPage).toBe(true);
    for (const index of [0, 2, 3, 4, 5]) {
      expect(after[index]).toBe(before[index]);
    }
  });
});

function OrderedInfiniteQueryProbe<TSchema extends AnySchema>({ schema, direction, onResult }: {
  schema: TSchema;
  direction: 'asc' | 'desc';
  onResult: (result: UseInfiniteQueryResultOf<TSchema>) => void;
}) {
  const result = useInfiniteQuery({ schema, queryFn: (q) => q.orderBy('score' as never, direction), pageSize: 3 });
  useEffect(() => onResult(result));
  return null;
}

describe('useInfiniteQuery — keyset pages on a column with ties and NULLs', () => {
  for (const direction of ['asc', 'desc'] as const) {
    it(`walks every row exactly once, in ${direction}ending order`, async () => {
      const schema = {
        name: uniqueName(`infinite_keyset_${direction}`),
        version: 1,
        primaryKey: 'id',
        columns: {
          id: { type: 'integer' },
          score: { type: 'integer', nullable: true },
        },
        indexes: [{ name: uniqueName('idx_keyset_score'), columns: ['score'] }],
      } satisfies AnySchema;
      const config = { name: uniqueName(`e2e_infinite_keyset_${direction}`) };

      let latest: UseInfiniteQueryResultOf<typeof schema> | undefined;

      await render(
        <SalveDbProvider config={config} schemas={[schema]}>
          <OrderedInfiniteQueryProbe schema={schema} direction={direction} onResult={(result) => { latest = result; }} />
        </SalveDbProvider>
      );
      await waitFor(() => expect(latest?.data).toEqual([]));

      // Ties on every score, and NULLs, so page boundaries fall inside both.
      const scores = [null, 1, 2, 2, null, 3, 1, 2, null, 3];
      Database.transaction((tx) => {
        for (let id = 1; id <= 23; id++) {
          const score = scores[id % scores.length];
          // A nullable column is left out to store NULL.
          tx.insert(schema).values(typeof score === 'number' ? { id, score } : { id }).execute();
        }
      });

      const expected = (Database.execute(
        `SELECT "id" FROM "${schema.name}" WHERE "deletedAt" IS NULL ORDER BY "score" ${direction}, "id" ${direction}`
      ) as { id: number }[]).map((item) => item.id);
      expect(expected).toHaveLength(23);

      await waitFor(() => expect(latest?.data).toHaveLength(3));
      while (latest?.hasNextPage === true) {
        const loaded = latest.data?.length ?? 0;
        latest.fetchNextPage();
        await waitFor(() => expect((latest?.data?.length ?? 0) > loaded || latest?.hasNextPage === false).toBe(true));
      }

      expect(latest?.data?.map((item) => item.id)).toEqual(expected);
      // 23 rows in pages of 3: the last page is short, so the list knows it is over.
      expect(latest?.hasNextPage).toBe(false);
    });
  }
});
