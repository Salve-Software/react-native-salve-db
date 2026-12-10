import type { QueryResult } from '../../../../specs/types';

const NO_COLUMNS: ReadonlySet<string> = new Set();

/**
 * Reassembles the columns+rows matrix a native query returns into one plain object per row.
 *
 * @param booleanColumns Columns declared as `boolean`. The native side already
 * returns them as booleans for a registered schema, so they are only converted
 * here when they still arrive as 0/1 — and nothing is looked up per cell.
 */
export function mapQueryResultToRows(
  result: QueryResult,
  booleanColumns: ReadonlySet<string> = NO_COLUMNS,
): Record<string, unknown>[] {
  const { columns, rows } = result;
  const columnCount = columns.length;

  const booleanIndexes: number[] = [];
  if (booleanColumns.size > 0) {
    for (let index = 0; index < columnCount; index++) {
      if (booleanColumns.has(columns[index] as string)) booleanIndexes.push(index);
    }
  }

  const mapped: Record<string, unknown>[] = new Array(rows.length);
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex] as QueryResult['rows'][number];
    const obj: Record<string, unknown> = {};

    for (let index = 0; index < columnCount; index++) {
      obj[columns[index] as string] = row[index];
    }
    for (const index of booleanIndexes) {
      const value = row[index];
      if (typeof value === 'number') obj[columns[index] as string] = value !== 0;
    }

    mapped[rowIndex] = obj;
  }
  return mapped;
}
