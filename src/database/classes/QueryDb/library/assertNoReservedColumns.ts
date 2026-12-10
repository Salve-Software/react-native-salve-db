import type { AnySchema } from '../../../../types';

/** `deletedAt` is added to every table by the migration engine; a schema can't declare its own. */
export function assertNoReservedColumns(schema: AnySchema): void {
  if (schema.columns.deletedAt) {
    throw new Error(`Schema "${schema.name}": 'deletedAt' is a reserved column managed by SalveDb`);
  }
}
