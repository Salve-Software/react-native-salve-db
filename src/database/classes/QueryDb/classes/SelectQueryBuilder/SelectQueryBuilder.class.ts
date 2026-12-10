import type { Condition } from '../../../../../types/query/Condition';
import type { ConditionNode } from '../../../../../types/query/ConditionNode';
import type { SalveDatabase } from '../../../../../specs/SalveDatabase.nitro';
import type { SqlValue } from '../../../../../specs/types';
import type { AnySchema } from '../../../../../types';
import type { ICompiledQuery, ISelectQueryBuilder } from '../../types';
import type { InferSelectModel } from './types';
import type { ISeekRange } from '../../library';
import { assertIndexedColumns, collectConditionColumns, compileCondition, compileSeekRanges, withReservedColumns } from '../../library';
import { MAX_SYNC_PAGE_SIZE } from '../../constants';

export class SelectQueryBuilder<TSchema extends AnySchema>
  implements ISelectQueryBuilder<TSchema>
{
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

  execute(): InferSelectModel<TSchema>[] {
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
    const rows: InferSelectModel<TSchema>[] = [];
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
    const columnsNeedingIndex: string[] = [];
    if (this._orderByColumn) columnsNeedingIndex.push(this._orderByColumn);
    if (this._condition) columnsNeedingIndex.push(...collectConditionColumns(this._condition as unknown as ConditionNode));
    assertIndexedColumns(this._schema, columnsNeedingIndex);

    const params: SqlValue[] = [];
    let sql = `SELECT * FROM "${this._schema.name}"`;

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

  private _run(query: ICompiledQuery): InferSelectModel<TSchema>[] {
    const result = this._bridge.execute(query.sql, query.params);
    const schema = withReservedColumns(this._schema);

    return result.rows.map((row) => {
      const obj: Record<string, unknown> = {};

      result.columns.forEach((col, i) => {
        const colDef = schema.columns[col]
        let value: unknown = row[i]
        if (colDef?.type === 'boolean' && typeof value === 'number') {
          value = value !== 0
        }
        obj[col] = value
      });

      return obj as InferSelectModel<TSchema>;
    })
  }
}
