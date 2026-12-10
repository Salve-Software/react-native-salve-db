import { compileSeekRanges } from '../compileSeekRanges';

const after = { id: 7, score: 30, name: null };

describe('compileSeekRanges — ordered by a value column', () => {
  test('ascending: a bound on the column plus a residual for the tie, as one range', () => {
    expect(compileSeekRanges({ column: 'score', direction: 'asc', primaryKey: 'id', after })).toEqual([
      { sql: '"score" >= ? AND ("score" > ? OR "id" > ?)', params: [30, 30, 7] },
    ]);
  });

  test('descending: the same, mirrored, followed by the NULLs, which sort last', () => {
    expect(compileSeekRanges({ column: 'score', direction: 'desc', primaryKey: 'id', after })).toEqual([
      { sql: '"score" <= ? AND ("score" < ? OR "id" < ?)', params: [30, 30, 7] },
      { sql: '"score" IS NULL', params: [] },
    ]);
  });
});

describe('compileSeekRanges — the last row has NULL in the ordered column', () => {
  test('ascending: the NULLs after it, then every value, since NULLs sort first', () => {
    expect(compileSeekRanges({ column: 'name', direction: 'asc', primaryKey: 'id', after })).toEqual([
      { sql: '"name" IS NULL AND "id" > ?', params: [7] },
      { sql: '"name" IS NOT NULL', params: [] },
    ]);
  });

  test('descending: only the NULLs after it are left', () => {
    expect(compileSeekRanges({ column: 'name', direction: 'desc', primaryKey: 'id', after })).toEqual([
      { sql: '"name" IS NULL AND "id" < ?', params: [7] },
    ]);
  });

  test('a column missing its value altogether counts as NULL only if the key is there', () => {
    expect(compileSeekRanges({ column: 'name', direction: 'desc', primaryKey: 'id', after: { id: 7, name: undefined } })).toEqual([
      { sql: '"name" IS NULL AND "id" < ?', params: [7] },
    ]);
  });
});

describe('compileSeekRanges — ordered by the primary key', () => {
  test('a single comparison on the key', () => {
    expect(compileSeekRanges({ column: 'id', direction: 'asc', primaryKey: 'id', after })).toEqual([{ sql: '"id" > ?', params: [7] }]);
    expect(compileSeekRanges({ column: 'id', direction: 'desc', primaryKey: 'id', after })).toEqual([{ sql: '"id" < ?', params: [7] }]);
  });
});

describe('compileSeekRanges — a row that cannot be located', () => {
  test('throws naming the column the position depends on', () => {
    expect(() => compileSeekRanges({ column: 'score', direction: 'asc', primaryKey: 'id', after: { id: 7 } }))
      .toThrow('startAfter(): the row has no "score"');
    expect(() => compileSeekRanges({ column: 'score', direction: 'asc', primaryKey: 'id', after: { score: 30 } }))
      .toThrow('startAfter(): the row has no "id"');
  });
});
