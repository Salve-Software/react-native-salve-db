import type { Condition } from '../../../../../types/query/Condition';
import type { ConditionNode } from '../../../../../types/query/ConditionNode';
import type { SalveDatabase } from '../../../../../specs/SalveDatabase.nitro';
import type { SqlValue } from '../../../../../specs/types';
import type { AnySchema } from '../../../../../types';
import type { ICompiledQuery, ISelectQueryBuilder } from '../../types';
import type { InferSelectModel } from './types';
import type { ISeekRange } from '../../library';
import {
  assertIndexedColumns,
  assertNoReservedColumns,
  booleanColumnsOf,
  collectConditionColumns,
  compileCondition,
  compileSeekRanges,
  mapQueryResultToRows,
} from '../../library';
import { MAX_SYNC_PAGE_SIZE } from '../../constants';

export class SelectQueryBuilder<TSchema extends AnySchema, TRow = InferSelectModel<TSchema>>
  implements ISelectQueryBuilder<TSchema, TRow>
{
  private _columns?: string[];
  private _condition?: Condition;
  private _orderByColumn?: string;
  private _orderByDir: 'asc' | 'desc' = 'asc';
  private _limit?: number;
  private _offset?: number;
  private _seek?: { after: Record<string, unknown> | undefined };

  constructor(
    private readonly _schema: TSchema,
    private readonly _bridge: SalveDatabase,
  ) { }

  columns<TColumn extends keyof InferSelectModel<TSchema>>(
    columns: readonly TColumn[],
  ): SelectQueryBuilder<TSchema, Pick<InferSelectModel<TSchema>, TColumn>> {
    this._columns = [...new Set(columns as readonly string[])];
    return this as unknown as SelectQueryBuilder<TSchema, Pick<InferSelectModel<TSchema>, TColumn>>;
  }

  where(condition: Condition): this {
    this._condition = condition;
    return this;
  }

  orderBy(column: keyof InferSelectModel<TSchema>, direction: 'asc' | 'desc' = 'asc'): this {
    this._orderByColumn = column as string;
    this._orderByDir = direction;
    return this;
  }

  limit(n: number): this {
    this._limit = n;
    return this;
  }

  offset(n: number): this {
    this._offset = n;
    return this;
  }

  /** @internal The order declared with `orderBy()`, if any. */
  get ordering(): { column: string, direction: 'asc' | 'desc' } | undefined {
    if (this._orderByColumn === undefined) return undefined;
    return { column: this._orderByColumn, direction: this._orderByDir };
  }

  /**
   * @internal Keyset pagination: `execute()` returns the rows that follow
   * `row`, a row this same query returned, instead of skipping rows with
   * `offset()`. `undefined` starts from the beginning. Requires `orderBy()`;
   * rows that tie on the ordered column are ordered by primary key, so every
   * page of a paginated read has to go through here, the first one included.
   */
  startAfter(row: Record<string, unknown> | undefined): this {
    this._seek = { after: row };
    return this;
  }

  toSQL(): ICompiledQuery {
    if (this._seek !== undefined) {
      throw new Error('toSQL() cannot describe a startAfter() query: it can take more than one statement.');
    }
    return this._compile(this._validatedLimit());
  }

  execute(): TRow[] {
    if (this._seek === undefined) return this._run(this.toSQL());

    const limit = this._validatedLimit();
    const column = this._orderByColumn;
    if (column === undefined) {
      throw new Error('startAfter() requires orderBy(): keyset pagination needs a declared order.');
    }
    if (this._offset !== undefined) {
      throw new Error('startAfter() cannot be combined with offset().');
    }

    const { after } = this._seek;
    if (after === undefined) return this._run(this._compile(limit));

    const ranges = compileSeekRanges({
      column,
      direction: this._orderByDir,
      primaryKey: String(this._schema.primaryKey),
      after,
    });

    // The next range only holds rows that sort after every row of the one before it.
    const rows: TRow[] = [];
    for (const range of ranges) {
      if (rows.length === limit) break;
      rows.push(...this._run(this._compile(limit - rows.length, range)));
    }
    return rows;
  }

  private _validatedLimit(): number {
    const limit = this._limit === undefined ? MAX_SYNC_PAGE_SIZE : this._limit;
    if (!Number.isInteger(limit) || limit < 0) {
      throw new Error(`execute() limit (${limit}) must be a non-negative integer.`);
    }
    if (limit > MAX_SYNC_PAGE_SIZE) {
      throw new Error(`execute() limit (${limit}) exceeds MAX_SYNC_PAGE_SIZE (${MAX_SYNC_PAGE_SIZE}).`);
    }
    return limit;
  }

  private _compile(limit: number, seekRange?: ISeekRange): ICompiledQuery {
    assertNoReservedColumns(this._schema);

    const columnsNeedingIndex: string[] = [];
    if (this._orderByColumn) columnsNeedingIndex.push(this._orderByColumn);
    if (this._condition) columnsNeedingIndex.push(...collectConditionColumns(this._condition as unknown as ConditionNode));
    assertIndexedColumns(this._schema, columnsNeedingIndex);

    const params: SqlValue[] = [];
    let sql = `SELECT ${this._compileProjection()} FROM "${this._schema.name}"`;

    const where = ['"deletedAt" IS NULL'];
    if (this._condition) where.push(compileCondition(this._condition as unknown as ConditionNode, params));
    if (seekRange !== undefined) {
      where.push(seekRange.sql);
      params.push(...seekRange.params);
    }
    sql += ` WHERE ${where.join(' AND ')}`;

    if (this._orderByColumn) {
      const direction = this._orderByDir.toUpperCase();
      sql += ` ORDER BY "${this._orderByColumn}" ${direction}`;
      // A page boundary has to fall on one exact row, so ties on the ordered column need an order of their own.
      if (this._seek !== undefined && this._orderByColumn !== this._schema.primaryKey) {
        sql += `, "${String(this._schema.primaryKey)}" ${direction}`;
      }
    }

    sql += ` LIMIT ${limit}`;

    if (this._offset !== undefined) {
      sql += ` OFFSET ${this._offset}`;
    }

    return { sql, params };
  }

  private _compileProjection(): string {
    if (this._columns === undefined) return '*';
    if (this._columns.length === 0) {
      throw new Error('columns() needs at least one column.');
    }

    const selected = [...this._columns];
    for (const column of selected) {
      if (column !== 'deletedAt' && !(column in this._schema.columns)) {
        throw new Error(`columns(): "${column}" is not a column of schema "${this._schema.name}".`);
      }
    }

    // A keyset page is located by these two, so they are read even when the caller left them out.
    if (this._seek !== undefined) {
      for (const required of [String(this._schema.primaryKey), this._orderByColumn]) {
        if (required !== undefined && !selected.includes(required)) selected.push(required);
      }
    }

    return selected.map((column) => `"${column}"`).join(', ');
  }

  private _run(query: ICompiledQuery): TRow[] {
    const result = this._bridge.execute(query.sql, query.params);
    return mapQueryResultToRows(result, booleanColumnsOf(this._schema)) as TRow[];
  }
}
