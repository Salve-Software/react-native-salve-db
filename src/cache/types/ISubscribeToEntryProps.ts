export interface ISubscribeToEntryProps<T> {
  key: string,
  tables: string[],
  queryFn: () => T[],
  listener: () => void,
}
