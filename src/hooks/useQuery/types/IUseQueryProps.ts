import type { SelectQueryBuilder } from "../../../database/classes/QueryDb/classes";
import type { JsonValue } from "./JsonValue";
import type { AnySchema } from "../../../types";

export interface IUseQueryProps<TSchema extends AnySchema> {
  schema: TSchema,
  /** Compiled on every render to key the cache, so keep it to builder calls. */
  queryFn: (q: SelectQueryBuilder<TSchema>) => SelectQueryBuilder<TSchema>,
  /**
   * Optional. Values used in the query are already part of its cache key;
   * list here only what must re-run it without changing its SQL or parameters.
   */
  deps?: readonly JsonValue[],
}
