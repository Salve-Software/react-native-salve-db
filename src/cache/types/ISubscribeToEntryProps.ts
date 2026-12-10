export interface ISubscribeToEntryProps<T> {
  key: string,
  tables: string[],
  queryFn: () => T[],
  rowKey?: (row: T) => unknown,
  listener: () => void,
}
