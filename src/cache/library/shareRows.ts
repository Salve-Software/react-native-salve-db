/**
 * Structural sharing between two results of the same query: every row of
 * `next` that is equal to a row of `previous` is replaced by that previous
 * object, and `previous` itself is returned when nothing changed at all (same
 * rows, same order). Consumers can then tell what changed by identity alone —
 * `useSyncExternalStore` skips the render, and a memoized list item whose row
 * kept its object skips its own.
 *
 * @param rowKey Identifies a row across results (the primary key). Without
 * it rows are only matched by position, so an insert at the top would leave
 * every row below it looking new.
 */
export function shareRows<T>(previous: T[] | null, next: T[], rowKey?: (row: T) => unknown): T[] {
  if (previous === null || previous === next) return next;

  let previousByKey: Map<unknown, T> | null = null;
  let identical = previous.length === next.length;

  const shared = next.map((row, index) => {
    let candidate: T | undefined = previous[index];

    if (rowKey !== undefined && (candidate === undefined || !Object.is(rowKey(candidate), rowKey(row)))) {
      // Built only once a row is out of place: an unchanged or append-only result never pays for it.
      if (previousByKey === null) {
        previousByKey = new Map(previous.map((previousRow) => [rowKey(previousRow), previousRow]));
      }
      candidate = previousByKey.get(rowKey(row));
    }

    const reused = candidate !== undefined && isSameRow(candidate, row) ? candidate : row;
    if (reused !== previous[index]) identical = false;
    return reused;
  });

  return identical ? previous : shared;
}

function isSameRow(a: unknown, b: unknown): boolean {
  if (!isRecord(a) || !isRecord(b)) return isSameValue(a, b);

  const columns = Object.keys(b);
  if (columns.length !== Object.keys(a).length) return false;

  return columns.every((column) => column in a && isSameValue(a[column], b[column]));
}

/** Cells are scalars, except blobs, which arrive as a fresh `ArrayBuffer` on every read. */
function isSameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!(a instanceof ArrayBuffer) || !(b instanceof ArrayBuffer) || a.byteLength !== b.byteLength) return false;

  const left = new Uint8Array(a);
  const right = new Uint8Array(b);
  return left.every((byte, index) => byte === right[index]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !(value instanceof ArrayBuffer);
}
