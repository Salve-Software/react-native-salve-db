export interface ICacheEntry<T> {
  data: T[] | null;
  error: unknown;
  tables: string[];
  queryFn: () => T[];
  /** Identifies a row across re-runs, so unchanged rows keep their object. */
  rowKey?: (row: T) => unknown;
  listeners: Set<() => void>;
};
