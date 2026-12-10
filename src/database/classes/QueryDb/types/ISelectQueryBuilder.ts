import type { AnySchema } from "../../../../types";
import type { Condition } from "../../../../types/query/Condition";
import type { InferSelectModel } from "../classes";
import type { ICompiledQuery } from "./ICompiledQuery";

export interface ISelectQueryBuilder<TSchema extends AnySchema> {
  where(condition: Condition): this;
  orderBy(column: keyof InferSelectModel<TSchema>, direction?: "asc" | "desc"): this;
  limit(n: number): this;
  offset(n: number): this;

  /** Validates and compiles the query without running it. */
  toSQL(): ICompiledQuery;

  execute(): InferSelectModel<TSchema>[];
}
