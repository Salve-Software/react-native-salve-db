import type { AnySchema } from '../../types';
import type { IUseInfiniteQueryProps, IUseInfiniteQueryResult, Row, IState, IWindow } from './types';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Database } from '../../database';
import { MAX_SYNC_PAGE_SIZE } from '../../database/classes/QueryDb/constants';
import { queryCache } from '../../cache';
import { shareRows } from '../../cache/library';
import { useDatabaseReady } from '../useDatabaseReady';
import { queryKey, stableStringify } from '../useQuery/library';
import { NO_KEY } from './constants';

export type { IUseInfiniteQueryProps, IUseInfiniteQueryResult } from './types';

type Compiled =
  | { key: string, error: null }
  | { key: null, error: unknown };

const NOT_COMPILED: Compiled = { key: null, error: null };

/** The key of one page of the query: it changes with the query itself, its page size and `deps`. */
const compile = <TSchema extends AnySchema>(
  schema: TSchema,
  queryFn: IUseInfiniteQueryProps<TSchema>['queryFn'],
  pageSize: number,
  depsKey: string,
): Compiled => {
  try {
    const { sql, params } = queryFn(Database.select(schema)).limit(pageSize).toSQL();
    return { key: queryKey(sql, params, depsKey), error: null };
  } catch (error) {
    return { key: null, error };
  }
}

/**
 * Paginated variant of `useQuery`: loads `pageSize` rows at a time via
 * `fetchNextPage()`, accumulating them into `data`. Kept live the same way
 * `useQuery` is — a write to `schema`'s table (from any source) reads the
 * loaded rows again, in place: the pages already loaded stay loaded, and a
 * row that did not change keeps its object.
 *
 * A query with an `orderBy` is paged by keyset (the next page starts from the
 * last loaded row), so a deep page costs the same as the first; one without
 * is paged by offset.
 */
export const useInfiniteQuery = <TSchema extends AnySchema>(
  props: IUseInfiniteQueryProps<TSchema>,
): IUseInfiniteQueryResult<Row<TSchema>> => {
  const { schema, queryFn, pageSize, deps = [] } = props;

  const { isReady, isLoading: dbLoading, error: dbError } = useDatabaseReady();
  const depsKey = stableStringify(deps);

  // Compiled on every render, which never touches the database: the pagination restarts when the query itself changes.
  const compiled = isReady ? compile(schema, queryFn, pageSize, depsKey) : NOT_COMPILED;
  const { key } = compiled;

  const latest = useRef({ schema, queryFn, pageSize });
  latest.current = { schema, queryFn, pageSize };

  const [state, setState] = useState<IState<TSchema>>({ key: NO_KEY, rows: [], hasNextPage: true, error: null });

  // Updated synchronously, so two fetchNextPage() calls in the same tick continue from each other.
  const windowRef = useRef<IWindow<TSchema>>({ key: NO_KEY, rows: [], hasNextPage: true, error: null, pageCount: 0 });

  const commit = useCallback((next: IWindow<TSchema>) => {
    const previous = windowRef.current;
    windowRef.current = next;

    // Every change of state goes through here, so the ref is what the state holds or is about to hold.
    const unchanged = previous.key === next.key
      && previous.rows === next.rows
      && previous.hasNextPage === next.hasNextPage
      && previous.error === next.error;
    if (unchanged) return;

    setState({ key: next.key, rows: next.rows, hasNextPage: next.hasNextPage, error: next.error });
  }, []);

  /** Reads up to `limit` rows that follow the `loaded` ones. */
  const readAfter = useCallback((loaded: Row<TSchema>[], limit: number): Row<TSchema>[] => {
    const { schema, queryFn } = latest.current;
    const query = queryFn(Database.select(schema));

    if (query.ordering === undefined) return query.limit(limit).offset(loaded.length).execute();
    return query.startAfter(loaded[loaded.length - 1] as Record<string, unknown> | undefined).limit(limit).execute();
  }, []);

  /** Reads the first `rowCount` rows, in as many statements as the per-read cap asks for. */
  const readWindow = useCallback((rowCount: number): Row<TSchema>[] => {
    const rows: Row<TSchema>[] = [];
    while (rows.length < rowCount) {
      const limit = Math.min(rowCount - rows.length, MAX_SYNC_PAGE_SIZE);
      const chunk = readAfter(rows, limit);
      rows.push(...chunk);
      if (chunk.length < limit) break;
    }
    return rows;
  }, [readAfter]);

  /** Loads the first page of a new query, or reads again the pages already loaded of the current one. */
  const load = useCallback(() => {
    if (key === null) return;

    const { pageSize, schema } = latest.current;
    const current = windowRef.current;
    const sameQuery = current.key === key;
    const pageCount = sameQuery ? Math.max(current.pageCount, 1) : 1;

    try {
      const rowCount = pageCount * pageSize;
      const primaryKey = schema.primaryKey as string;
      const rows = shareRows(
        sameQuery ? current.rows : null,
        readWindow(rowCount),
        (row) => (row as Record<string, unknown>)[primaryKey],
      );
      commit({ key, rows, pageCount, hasNextPage: rows.length === rowCount, error: null });
    } catch (error) {
      // A failed read keeps what is on screen; only a query that never loaded starts empty.
      commit(sameQuery ? { ...current, error } : { key, rows: [], pageCount: 1, hasNextPage: true, error });
    }
  }, [key, readWindow, commit]);

  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    if (!isReady) return;
    load();
  }, [isReady, load]);

  useEffect(() => {
    if (!isReady) return;
    return queryCache.subscribeToTables([schema.name], () => loadRef.current());
  }, [isReady, schema.name]);

  const fetchNextPage = useCallback(() => {
    const current = windowRef.current;
    if (key === null || current.key !== key || !current.hasNextPage) return;

    const { pageSize } = latest.current;
    try {
      const page = readAfter(current.rows, pageSize);
      commit({
        key,
        rows: page.length === 0 ? current.rows : [...current.rows, ...page],
        pageCount: current.pageCount + 1,
        hasNextPage: page.length === pageSize,
        error: null,
      });
    } catch (error) {
      commit({ ...current, error });
    }
  }, [key, readAfter, commit]);

  const isCurrent = key !== null && state.key === key;

  if (!Number.isInteger(pageSize) || pageSize <= 0) {
    throw new Error(`useInfiniteQuery: pageSize must be a positive integer, got ${pageSize}`);
  }

  return {
    data: isCurrent ? state.rows : null,
    error: dbError ?? compiled.error ?? (isCurrent ? state.error : null),
    isLoading: dbLoading || (key !== null && !isCurrent),
    hasNextPage: isCurrent ? state.hasNextPage : true,
    fetchNextPage,
  };
};
