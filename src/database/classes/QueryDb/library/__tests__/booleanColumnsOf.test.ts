import { booleanColumnsOf } from '../booleanColumnsOf';
import type { AnySchema } from '../../../../../types';

const schema: AnySchema = {
  name: 'users',
  version: 1,
  primaryKey: 'id',
  columns: {
    id: { type: 'integer' },
    active: { type: 'boolean' },
    name: { type: 'text' },
    verified: { type: 'boolean', nullable: true },
  },
};

describe('booleanColumnsOf', () => {
  test('lists the columns declared as boolean, and only those', () => {
    expect([...booleanColumnsOf(schema)].sort()).toEqual(['active', 'verified']);
  });

  test('is computed once per schema object', () => {
    expect(booleanColumnsOf(schema)).toBe(booleanColumnsOf(schema));
  });

  test('a schema without boolean columns has none', () => {
    const plain: AnySchema = { name: 'logs', version: 1, primaryKey: 'id', columns: { id: { type: 'integer' } } };

    expect(booleanColumnsOf(plain).size).toBe(0);
  });
});
