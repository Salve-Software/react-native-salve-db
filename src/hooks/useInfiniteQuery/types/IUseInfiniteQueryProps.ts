import type { SelectQueryBuilder } from "../../../database/classes/QueryDb/classes";
import type { JsonValue } from "../../useQuery/types";
import type { AnySchema } from "../../../types";

export interface IUseInfiniteQueryProps<TSchema extends AnySchema> {
  schema: TSchema,
  /**
   * Apply `where`/`orderBy` here — do not call `.limit()`/`.offset()`, the hook manages paging.
   * With an `orderBy`, the next page is read from the last loaded row on (keyset pagination),
   * so it stays fast deep into the list; without one, pages are read by offset.
   */
  queryFn: (q: SelectQueryBuilder<TSchema>) => SelectQueryBuilder<TSchema>,
  /** Rows fetched per page, forwarded to `.limit()` (subject to `MAX_SYNC_PAGE_SIZE`). */
  pageSize: number,
  /**
   * Optional. Values used in the query already restart the pagination when they change;
   * list here only what must restart it without changing the query's SQL or parameters.
   */
  deps?: readonly JsonValue[],
}
