export interface IState<TRow> {
  key: string;
  /** Every loaded row, in query order. */
  rows: TRow[];
  hasNextPage: boolean;
  error: unknown;
}
