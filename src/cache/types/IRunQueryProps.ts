export interface IRunQueryProps<T> {
  tables: string[],
  queryFn: () => T[],
  rowKey?: (row: T) => unknown,
  listeners: Set<() => void>,
  previousData: T[] | null,
}
