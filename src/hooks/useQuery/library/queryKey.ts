import type { SqlValue } from '../../../specs/types';

/**
 * Cache key of a compiled query: the SQL text, its parameters and the
 * caller's `deps`. Two queries share a cache entry only when all three match,
 * so the key never depends on the caller listing every input in `deps`.
 *
 * @param depsKey `deps` already serialized with `stableStringify`.
 */
export const queryKey = (sql: string, params: readonly SqlValue[], depsKey: string): string => {
  return JSON.stringify([sql, params.map(encodeParam)]) + depsKey;
}

/** `JSON.stringify` would collapse every blob to `{}` and every non-finite number to `null`. */
function encodeParam(param: SqlValue): unknown {
  if (param instanceof ArrayBuffer) return { blob: Array.from(new Uint8Array(param)) };
  if (typeof param === 'number' && !Number.isFinite(param)) return { number: String(param) };
  return param;
}
