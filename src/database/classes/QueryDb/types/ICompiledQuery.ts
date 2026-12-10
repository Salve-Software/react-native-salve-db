import type { SqlValue } from "../../../../specs/types";

/** A query compiled to SQL text plus its positional parameters, not executed. */
export interface ICompiledQuery {
  sql: string;
  params: SqlValue[];
}
