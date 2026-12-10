import type { AnySchema } from "../../../../types";
import type { Condition } from "../../../../types/query/Condition";
import type { InferSelectModel } from "../classes";
import type { ICompiledQuery } from "./ICompiledQuery";

/**
 * @typeParam TRow The row `execute()` returns: every column of the schema,
 * or only the ones picked with `columns()`.
 */
export interface ISelectQueryBuilder<TSchema extends AnySchema, TRow = InferSelectModel<TSchema>> {
  /**
   * Reads only these columns instead of every column of the table, and
   * narrows the returned rows to them. Worth it on a wide table, or one with
   * large text or blob columns the caller doesn't show.
   */
  columns<TColumn extends keyof InferSelectModel<TSchema>>(
    columns: readonly TColumn[],
  ): ISelectQueryBuilder<TSchema, Pick<InferSelectModel<TSchema>, TColumn>>;

  where(condition: Condition): this;
  orderBy(column: keyof InferSelectModel<TSchema>, direction?: "asc" | "desc"): this;
  limit(n: number): this;
  offset(n: number): this;

  /** Validates and compiles the query without running it. */
  toSQL(): ICompiledQuery;

  execute(): TRow[];
}
