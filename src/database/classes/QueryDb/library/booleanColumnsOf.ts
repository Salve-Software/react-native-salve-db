import type { AnySchema } from '../../../../types';

const cache = new WeakMap<AnySchema, ReadonlySet<string>>();

/** The schema's `boolean` columns, computed once per schema object. */
export function booleanColumnsOf(schema: AnySchema): ReadonlySet<string> {
  const cached = cache.get(schema);
  if (cached !== undefined) return cached;

  const columns = new Set<string>();
  for (const [name, definition] of Object.entries(schema.columns)) {
    if (definition.type === 'boolean') columns.add(name);
  }
  cache.set(schema, columns);
  return columns;
}
