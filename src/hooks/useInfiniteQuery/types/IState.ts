import type { AnySchema } from '../../../types';
import type { Row } from './Row';

export interface IState<TSchema extends AnySchema> {
  key: string;
  /** Every loaded row, in query order. */
  rows: Row<TSchema>[];
  hasNextPage: boolean;
  error: unknown;
}
