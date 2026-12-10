import type { AnySchema } from '../../types';
import type { IUseQueryProps, IUseQueryResult } from './types';
import type { InferSelectModel } from '../../database/classes/QueryDb/classes/SelectQueryBuilder/types';
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { Database } from '../../database';
import { queryCache } from '../../cache';
import { requestReadSync } from '../../sync';
import { useDatabaseReady } from '../useDatabaseReady';
import { queryKey, stableStringify } from './library';

export type { IUseQueryProps, IUseQueryResult } from './types';

type CompiledQuery<TRow> =
  | { key: string, run: () => TRow[], error: null }
  | { key: null, run: null, error: unknown };

const NOT_COMPILED: CompiledQuery<never> = { key: null, run: null, error: null };

/** Builds the query and its cache key without running it, so it is cheap enough for every render. */
const compile = <TSchema extends AnySchema>(
  schema: TSchema,
  queryFn: IUseQueryProps<TSchema>['queryFn'],
  depsKey: string,
): CompiledQuery<InferSelectModel<TSchema>> => {
  try {
    const query = queryFn(Database.select(schema));
    const { sql, params } = query.toSQL();
    return { key: queryKey(sql, params, depsKey), run: () => query.execute(), error: null };
  } catch (error) {
    return { key: null, run: null, error };
  }
}

/**
 * Runs a `select` query against `schema`, cached and kept live: it
 * automatically re-runs and re-renders whenever a write touches `schema`'s
 * table, no matter the source (this hook, another screen, or native
 * background sync).
 *
 * The cache entry is keyed by the compiled query (SQL and parameters), so two
 * components only share a result when they run the same query.
 *
 * A write that leaves the result as it was doesn't re-render, and `data` then
 * keeps its identity. When the result does change, the rows that didn't keep
 * their objects, so a memoized list item only re-renders for its own row.
 */
export const useQuery = <TSchema extends AnySchema>(props: IUseQueryProps<TSchema>): IUseQueryResult<InferSelectModel<TSchema>> => {
  const {
    schema,
    queryFn,
    deps = [],
  } = props;

  const { isReady, isLoading: dbLoading, error: dbError } = useDatabaseReady();
  const table = schema.name;
  const depsKey = stableStringify(deps);

  const compiled = isReady ? compile(schema, queryFn, depsKey) : NOT_COMPILED;
  const { key } = compiled;

  // Every query that compiles to `key` is the same query, so the first one seen can serve the key for good.
  const run = useMemo(() => compiled.run, [key]);

  // Lets the cache hand back the same object for a row that a re-run left unchanged.
  const { primaryKey } = schema;
  const rowKey = useCallback((row: InferSelectModel<TSchema>) => {
    return (row as Record<string, unknown>)[primaryKey as string];
  }, [primaryKey]);

  // Reading during render keeps the rows available on the first render; the cache drops the entry if no subscriber follows.
  if (key !== null && run !== null) {
    queryCache.getOrCreateEntry({ key, tables: [table], queryFn: run, rowKey });
  }

  const subscribe = useCallback((onStoreChange: () => void) => {
    if (key === null || run === null) return () => { };
    return queryCache.subscribeToEntry({ key, tables: [table], queryFn: run, rowKey, listener: onStoreChange });
  }, [key, run, rowKey, table]);

  const getSnapshot = useCallback(() => {
    return key === null ? undefined : queryCache.getSnapshot(key);
  }, [key]);

  const entry = useSyncExternalStore(subscribe, getSnapshot);

  const isSyncEnabled = schema.sync?.enabled === true;

  useEffect(() => {
    if (!isReady || !isSyncEnabled) return;
    requestReadSync(table);
  }, [isReady, isSyncEnabled, table, key]);

  return {
    data: (entry?.data as InferSelectModel<TSchema>[] | null) ?? null,
    error: dbError ?? compiled.error ?? entry?.error ?? null,
    isLoading: dbLoading || (key !== null && entry === undefined),
  };
}
