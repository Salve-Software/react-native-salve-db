import { shareRows } from '../shareRows';

type Row = { id: number, label: string | null };

const byId = (row: Row) => row.id;
const rows = (...items: Array<[number, string | null]>): Row[] => items.map(([id, label]) => ({ id, label }));

describe('shareRows — nothing changed', () => {
  test('returns the previous array itself when every row is equal, in the same order', () => {
    const previous = rows([1, 'a'], [2, 'b']);

    expect(shareRows(previous, rows([1, 'a'], [2, 'b']), byId)).toBe(previous);
    expect(shareRows(previous, rows([1, 'a'], [2, 'b']))).toBe(previous);
  });

  test('two empty results are the same result', () => {
    const previous: Row[] = [];

    expect(shareRows(previous, [], byId)).toBe(previous);
  });

  test('returns next untouched when there is no previous result', () => {
    const next = rows([1, 'a']);

    expect(shareRows(null, next, byId)).toBe(next);
  });
});

describe('shareRows — something changed', () => {
  test('a changed row is the only new object', () => {
    const previous = rows([1, 'a'], [2, 'b'], [3, 'c']);
    const next = rows([1, 'a'], [2, 'B'], [3, 'c']);

    const shared = shareRows(previous, next, byId);

    expect(shared).not.toBe(previous);
    expect(shared).toEqual(next);
    expect(shared[0]).toBe(previous[0]);
    expect(shared[1]).toBe(next[1]);
    expect(shared[2]).toBe(previous[2]);
  });

  test('a row inserted at the top leaves every existing row with its previous object', () => {
    const previous = rows([1, 'a'], [2, 'b']);
    const next = rows([0, 'new'], [1, 'a'], [2, 'b']);

    const shared = shareRows(previous, next, byId);

    expect(shared).toEqual(next);
    expect(shared[1]).toBe(previous[0]);
    expect(shared[2]).toBe(previous[1]);
  });

  test('a removed row leaves the remaining rows with their previous objects', () => {
    const previous = rows([1, 'a'], [2, 'b'], [3, 'c']);

    const shared = shareRows(previous, rows([1, 'a'], [3, 'c']), byId);

    expect(shared).not.toBe(previous);
    expect(shared).toHaveLength(2);
    expect(shared[0]).toBe(previous[0]);
    expect(shared[1]).toBe(previous[2]);
  });

  test('the same rows in another order are a new array of the previous objects', () => {
    const previous = rows([1, 'a'], [2, 'b']);

    const shared = shareRows(previous, rows([2, 'b'], [1, 'a']), byId);

    expect(shared).not.toBe(previous);
    expect(shared[0]).toBe(previous[1]);
    expect(shared[1]).toBe(previous[0]);
  });

  test('a truncated result is not mistaken for the previous one', () => {
    const previous = rows([1, 'a'], [2, 'b']);

    const shared = shareRows(previous, rows([1, 'a']), byId);

    expect(shared).not.toBe(previous);
    expect(shared).toEqual(rows([1, 'a']));
  });

  test('without a row key, rows are only matched by position', () => {
    const previous = rows([1, 'a'], [2, 'b']);
    const next = rows([0, 'new'], [1, 'a'], [2, 'b']);

    const shared = shareRows(previous, next);

    expect(shared).toEqual(next);
    expect(shared[1]).toBe(next[1]);
    expect(shared[2]).toBe(next[2]);
  });
});

describe('shareRows — row equality', () => {
  test('null and a value, or two different types that print alike, are different', () => {
    expect(shareRows(rows([1, null]), rows([1, 'null']), byId)[0]).toEqual({ id: 1, label: 'null' });
    const previous = [{ id: 1, flag: 1 as unknown }];
    expect(shareRows(previous, [{ id: 1, flag: true as unknown }], (row) => row.id)).not.toBe(previous);
  });

  test('a row that gained or lost a column is a different row', () => {
    const previous: Array<Record<string, unknown>> = [{ id: 1, a: 1 }];

    expect(shareRows(previous, [{ id: 1, a: 1, b: undefined }], (row) => row.id)).not.toBe(previous);
    expect(shareRows(previous, [{ id: 1 }], (row) => row.id)).not.toBe(previous);
    expect(shareRows(previous, [{ id: 1, b: 1 }], (row) => row.id)).not.toBe(previous);
  });

  test('blobs are compared by their bytes, since every read allocates a new buffer', () => {
    const blob = (...bytes: number[]) => new Uint8Array(bytes).buffer;
    const previous = [{ id: 1, photo: blob(1, 2, 3) }];

    expect(shareRows(previous, [{ id: 1, photo: blob(1, 2, 3) }], (row) => row.id)).toBe(previous);
    expect(shareRows(previous, [{ id: 1, photo: blob(1, 2, 4) }], (row) => row.id)).not.toBe(previous);
    expect(shareRows(previous, [{ id: 1, photo: blob(1, 2) }], (row) => row.id)).not.toBe(previous);
  });

  test('NaN equals NaN, so a row holding it is not rebuilt on every read', () => {
    const previous = [{ id: 1, score: NaN }];

    expect(shareRows(previous, [{ id: 1, score: NaN }], (row) => row.id)).toBe(previous);
  });
});
