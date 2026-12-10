import { mapQueryResultToRows } from '../mapQueryResultToRows';

describe('mapQueryResultToRows', () => {
  test('zips columns with each row into a plain object', () => {
    const rows = mapQueryResultToRows({
      columns: ['id', 'name'],
      rows: [
        [1, 'Ana'],
        [2, 'Bruno'],
      ],
    });

    expect(rows).toEqual([
      { id: 1, name: 'Ana' },
      { id: 2, name: 'Bruno' },
    ]);
  });

  test('empty result produces an empty array', () => {
    expect(mapQueryResultToRows({ columns: ['id'], rows: [] })).toEqual([]);
  });

  test('null cells map to null values', () => {
    const rows = mapQueryResultToRows({ columns: ['id', 'deletedAt'], rows: [[1, null]] });
    expect(rows).toEqual([{ id: 1, deletedAt: null }]);
  });

  test('a boolean column that still arrives as 0/1 is converted', () => {
    const rows = mapQueryResultToRows(
      { columns: ['id', 'active'], rows: [[1, 1], [2, 0]] },
      new Set(['active']),
    );

    expect(rows).toEqual([{ id: 1, active: true }, { id: 2, active: false }]);
  });

  test('a boolean column the native side already converted is left as it is', () => {
    const rows = mapQueryResultToRows(
      { columns: ['id', 'active'], rows: [[1, true], [2, false], [3, null]] },
      new Set(['active']),
    );

    expect(rows).toEqual([{ id: 1, active: true }, { id: 2, active: false }, { id: 3, active: null }]);
  });

  test('only the columns listed as boolean are converted', () => {
    const rows = mapQueryResultToRows(
      { columns: ['count', 'active', 'flag'], rows: [[1, 1, 0]] },
      new Set(['active']),
    );

    expect(rows).toEqual([{ count: 1, active: true, flag: 0 }]);
  });

  test('a boolean column that is not in the result is ignored', () => {
    const rows = mapQueryResultToRows({ columns: ['id'], rows: [[1]] }, new Set(['active']));

    expect(rows).toEqual([{ id: 1 }]);
  });

  test('keeps the column order of the result in every row', () => {
    const rows = mapQueryResultToRows({ columns: ['b', 'a', 'c'], rows: [[1, 2, 3], [4, 5, 6]] });

    expect(rows.map((row) => Object.keys(row))).toEqual([['b', 'a', 'c'], ['b', 'a', 'c']]);
  });
});
