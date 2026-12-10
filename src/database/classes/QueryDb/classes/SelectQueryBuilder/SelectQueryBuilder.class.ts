import type { Condition } from '../../../../../types/query/Condition';
import type { ConditionNode } from '../../../../../types/query/ConditionNode';
import type { SalveDatabase } from '../../../../../specs/SalveDatabase.nitro';
import type { SqlValue } from '../../../../../specs/types';
import type { AnySchema } from '../../../../../types';
import type { ICompiledQuery, ISelectQueryBuilder } from '../../types';
import type { InferSelectModel } from './types';
import { assertIndexedColumns, collectConditionColumns, compileCondition, withReservedColumns } from '../../library';
import { MAX_SYNC_PAGE_SIZE } from '../../constants';

export class SelectQueryBuilder<TSchema extends AnySchema>
  implements ISelectQueryBuilder<TSchema>
{
  private _condition?: Condition;
  private _orderByColumn?: string;
  private _orderByDir: 'asc' | 'desc' = 'asc';
  private _limit?: number;
  private _offset?: number;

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

  toSQL(): ICompiledQuery {
    const limit = this._limit === undefined ? MAX_SYNC_PAGE_SIZE : this._limit;
    if (!Number.isInteger(limit) || limit < 0) {
      throw new Error(`execute() limit (${limit}) must be a non-negative integer.`);
    }
    if (limit > MAX_SYNC_PAGE_SIZE) {
      throw new Error(`execute() limit (${limit}) exceeds MAX_SYNC_PAGE_SIZE (${MAX_SYNC_PAGE_SIZE}).`);
    }

    const columnsNeedingIndex: string[] = [];
    if (this._orderByColumn) columnsNeedingIndex.push(this._orderByColumn);
    if (this._condition) columnsNeedingIndex.push(...collectConditionColumns(this._condition as unknown as ConditionNode));
    assertIndexedColumns(this._schema, columnsNeedingIndex);

    const params: SqlValue[] = [];
    let sql = `SELECT * FROM "${this._schema.name}"`;

    const userWhere = this._condition ? compileCondition(this._condition as unknown as ConditionNode, params) : undefined;
    sql += ` WHERE ${['"deletedAt" IS NULL', ...(userWhere ? [userWhere] : [])].join(' AND ')}`;

    if (this._orderByColumn) {
      sql += ` ORDER BY "${this._orderByColumn}" ${this._orderByDir.toUpperCase()}`;
    }

    sql += ` LIMIT ${limit}`;

    if (this._offset !== undefined) {
      sql += ` OFFSET ${this._offset}`;
    }

    return { sql, params };
  }

  execute(): InferSelectModel<TSchema>[] {
    const { sql, params } = this.toSQL();
    const result = this._bridge.execute(sql, params);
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
