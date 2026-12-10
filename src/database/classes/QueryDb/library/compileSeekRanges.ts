import type { SqlValue } from '../../../../specs/types';

export interface ISeekRange {
  sql: string;
  params: SqlValue[];
}

export interface ICompileSeekRangesProps {
  /** The `orderBy()` column. */
  column: string;
  direction: 'asc' | 'desc';
  primaryKey: string;
  /** The last row already read. */
  after: Record<string, unknown>;
}

/**
 * Keyset pagination: the WHERE terms that select the rows after `after` in
 * `ORDER BY column, primaryKey`. One term per index range, in reading order —
 * the caller only reads the second once the first has run out.
 *
 * Each term is a bound on `column` plus a residual for the tie, never a
 * top-level OR, so SQLite seeks the index instead of scanning or sorting.
 * NULLs get a range of their own because no bound includes them; SQLite sorts
 * them below every value, so first when ascending and last when descending.
 */
export const compileSeekRanges = (props: ICompileSeekRangesProps): ISeekRange[] => {
  const { column, direction, primaryKey, after } = props;

  for (const required of [column, primaryKey]) {
    if (!(required in after)) {
      throw new Error(`startAfter(): the row has no "${required}", which its position in the query depends on.`);
    }
  }

  const ascending = direction === 'asc';
  const beyond = ascending ? '>' : '<';
  const key = after[primaryKey] as SqlValue;

  if (column === primaryKey) {
    return [{ sql: `"${primaryKey}" ${beyond} ?`, params: [key] }];
  }

  const value = after[column] as SqlValue | undefined;
  const nullsAfterKey: ISeekRange = { sql: `"${column}" IS NULL AND "${primaryKey}" ${beyond} ?`, params: [key] };

  if (value === null || value === undefined) {
    return ascending ? [nullsAfterKey, { sql: `"${column}" IS NOT NULL`, params: [] }] : [nullsAfterKey];
  }

  const valuesAfter: ISeekRange = {
    sql: `"${column}" ${beyond}= ? AND ("${column}" ${beyond} ? OR "${primaryKey}" ${beyond} ?)`,
    params: [value, value, key],
  };
  return ascending ? [valuesAfter] : [valuesAfter, { sql: `"${column}" IS NULL`, params: [] }];
}
