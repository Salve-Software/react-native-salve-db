import type { AnySchema } from '../../../types';
import type { IState } from './IState';

/** The loaded window as the hook tracks it between renders. */
export interface IWindow<TSchema extends AnySchema> extends IState<TSchema> {
  /** Pages requested so far; a refresh reads back `pageCount * pageSize` rows. */
  pageCount: number;
}
