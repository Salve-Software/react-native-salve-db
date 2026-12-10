import type { IState } from './IState';

/** The loaded window as the hook tracks it between renders. */
export interface IWindow<TRow> extends IState<TRow> {
  /** Pages requested so far; a refresh reads back `pageCount * pageSize` rows. */
  pageCount: number;
}
