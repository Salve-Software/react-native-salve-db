---
title: Hooks
---

Reference for the three React hooks exported from `@salve-software/react-native-salve-db`. For the
narrative explanation — why they exist, how live re-rendering works, and how sync interacts with
them — see [Hooks](../guides/hooks.md). This page is signature-first.

```ts
import { useQuery, useInfiniteQuery, useDatabaseReady } from '@salve-software/react-native-salve-db';
```

## `useQuery`

```ts
function useQuery<TSchema extends AnySchema>(
  props: IUseQueryProps<TSchema>
): IUseQueryResult<InferSelectModel<TSchema>>;

interface IUseQueryProps<TSchema> {
  schema: TSchema;
  queryFn: (q: SelectQueryBuilder<TSchema>) => SelectQueryBuilder<TSchema>;
  deps?: readonly JsonValue[];
}

interface IUseQueryResult<TRow> {
  data: TRow[] | null;
  error: unknown;
  isLoading: boolean;
}
```

Runs a `select` against `schema`, cached and kept live: it automatically re-runs and re-renders
whenever a write touches `schema`'s table, no matter the source (this hook, another screen, raw
SQL, or native background sync). Requires [`useDatabaseReady`](#usedatabaseready) internally —
`data` stays `null` and `isLoading` stays `true` until the database has finished `configure`/
`register`. If `schema.sync?.enabled` is `true`, mounting also requests a read sync for that
schema.

The result is cached by the compiled query (its SQL text and parameters) plus `deps`, so two
components share a result only when they run the same query. A value your `queryFn` closure uses
in `where`/`limit`/`offset` (e.g. a filter value) is part of the query and doesn't have to be
listed. `deps` is optional and compared with a stable structural stringify; use it for an input
that must re-run the query without changing its SQL or parameters.

```ts
const { data, isLoading, error } = useQuery({
  schema: UserSchema,
  queryFn: (q) => q.where(eq('active', true)).orderBy('createdAt', 'desc'),
});
```

## `useInfiniteQuery`

```ts
function useInfiniteQuery<TSchema extends AnySchema>(
  props: IUseInfiniteQueryProps<TSchema>
): IUseInfiniteQueryResult<Row<TSchema>>;

interface IUseInfiniteQueryProps<TSchema> {
  schema: TSchema;
  /** Apply where()/orderBy() here — do not call limit()/offset(), the hook manages paging. */
  queryFn: (q: SelectQueryBuilder<TSchema>) => SelectQueryBuilder<TSchema>;
  /** Rows fetched per page, forwarded to .limit() (subject to MAX_SYNC_PAGE_SIZE). */
  pageSize: number;
  deps?: readonly JsonValue[];
}

interface IUseInfiniteQueryResult<TRow> {
  /** Every loaded row, in query order. */
  data: TRow[] | null;
  error: unknown;
  /** True until the first page has loaded. */
  isLoading: boolean;
  hasNextPage: boolean;
  /** No-op if hasNextPage is false. */
  fetchNextPage: () => void;
}
```

Paginated variant of `useQuery`: loads `pageSize` rows at a time via `fetchNextPage()`,
accumulating them into `data`. `pageSize` must be a positive integer or the hook throws. Kept live
the same way `useQuery` is — a write to `schema`'s table (from any source) reads the loaded rows
again, in place: the pages already loaded stay loaded, and a row that did not change keeps its
object. The pagination restarts from the first page when the query itself (or `deps`) changes.

With an `orderBy`, the next page is read from the last loaded row on (keyset pagination, ties
ordered by primary key), so deep pages stay as fast as the first; without one, pages are read with
`OFFSET`.

```ts
const { data, hasNextPage, fetchNextPage, isLoading } = useInfiniteQuery({
  schema: UserSchema,
  queryFn: (q) => q.orderBy('createdAt', 'desc'),
  pageSize: 20,
});
```

## `useDatabaseReady`

```ts
function useDatabaseReady(): IDatabaseReadyState;

interface IDatabaseReadyState {
  isReady: boolean;
  isLoading: boolean;
  error: unknown;
}
```

Reads the database readiness state set by the nearest `SalveDbProvider` ancestor. Used to gate
screens/queries until `configure`/`register` have finished, and to surface a boot-time failure
without crashing. `useQuery` and `useInfiniteQuery` already call this internally — use it directly
only for screen-level gating outside those hooks.

```ts
const { isReady, isLoading, error } = useDatabaseReady();
if (!isReady) return <SplashScreen loading={isLoading} error={error} />;
```
