export interface IUseInfiniteQueryResult<TRow> {
  /**
   * Every loaded row, in query order. A write to the table refreshes the rows
   * already loaded instead of going back to the first page, and a row that
   * did not change keeps its object.
   */
  data: TRow[] | null;
  error: unknown;
  /** True until the first page has loaded. */
  isLoading: boolean;
  hasNextPage: boolean;
  /** No-op if `hasNextPage` is false. */
  fetchNextPage: () => void;
}
