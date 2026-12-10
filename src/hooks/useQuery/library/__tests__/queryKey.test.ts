import { queryKey } from '../queryKey';

describe('queryKey', () => {
  test('is the same for the same SQL, parameters and deps', () => {
    expect(queryKey('SELECT 1 WHERE a = ?', [1], '[]')).toBe(queryKey('SELECT 1 WHERE a = ?', [1], '[]'));
  });

  test('changes with the SQL, with a parameter and with deps', () => {
    const base = queryKey('SELECT 1 WHERE a = ?', [1], '[]');

    expect(queryKey('SELECT 1 WHERE b = ?', [1], '[]')).not.toBe(base);
    expect(queryKey('SELECT 1 WHERE a = ?', [2], '[]')).not.toBe(base);
    expect(queryKey('SELECT 1 WHERE a = ?', [1], '["x"]')).not.toBe(base);
  });

  test('tells apart parameters of different types that print alike', () => {
    expect(queryKey('s', [1], '[]')).not.toBe(queryKey('s', ['1'], '[]'));
    expect(queryKey('s', [true], '[]')).not.toBe(queryKey('s', ['true'], '[]'));
    expect(queryKey('s', [null], '[]')).not.toBe(queryKey('s', ['null'], '[]'));
  });

  test('does not let a value move between the SQL, the parameters and the deps', () => {
    expect(queryKey('s', ['a', 'b'], '[]')).not.toBe(queryKey('s', ['a'], '["b"]'));
    expect(queryKey('s', [], '["a"]')).not.toBe(queryKey('s', ['a'], '[]'));
  });

  test('tells blobs apart by their bytes', () => {
    const blob = (...bytes: number[]) => new Uint8Array(bytes).buffer;

    expect(queryKey('s', [blob(1, 2)], '[]')).toBe(queryKey('s', [blob(1, 2)], '[]'));
    expect(queryKey('s', [blob(1, 2)], '[]')).not.toBe(queryKey('s', [blob(1, 3)], '[]'));
    expect(queryKey('s', [blob()], '[]')).not.toBe(queryKey('s', [null], '[]'));
  });

  test('tells non-finite numbers apart from null and from each other', () => {
    const keys = [NaN, Infinity, -Infinity, null].map((value) => queryKey('s', [value], '[]'));

    expect(new Set(keys).size).toBe(4);
  });
});
