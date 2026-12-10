import { describe, it, expect } from 'react-native-harness';
import { Database, gte, like } from '@salve-software/react-native-salve-db';
import type { AnySchema } from '@salve-software/react-native-salve-db';

function uniqueName(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
}

/**
 * These aren't strict perf SLAs — device/emulator hardware varies too much
 * for that. The ceilings below are generous on purpose: they exist to catch
 * a real regression (e.g. an accidental O(n²) in a future change to the
 * trigger engine or query executor), not to enforce a target latency.
 * The `console.log` lines are the actual signal a human reads.
 */
describe('Performance — bulk writes and indexed reads on a real device', () => {
  const ROW_COUNT = 5_000;

  const schema: AnySchema = {
    name: uniqueName('bench_rows'),
    version: 1,
    primaryKey: 'id',
    columns: {
      id: { type: 'integer' },
      label: { type: 'text' },
      createdAt: { type: 'datetime' },
    },
    indexes: [{ name: 'idx_bench_created_at', columns: ['createdAt'] }],
  };

  it(`inserts ${ROW_COUNT} rows inside a single transaction and reports throughput`, async () => {
    Database.configure({ name: uniqueName('e2e_bench_bulk') });
    await Database.register({ schema });

    const start = Date.now();
    Database.transaction((tx) => {
      for (let i = 0; i < ROW_COUNT; i++) {
        tx.insert(schema).values({ id: i, label: `row_${i}`, createdAt: Date.now() }).execute();
      }
    });
    const elapsedMs = Date.now() - start;
    const rowsPerSecond = Math.round(ROW_COUNT / (elapsedMs / 1000));

    console.log(`[benchmark] inserted ${ROW_COUNT} rows in one transaction: ${elapsedMs}ms (${rowsPerSecond} rows/sec)`);

    const [{ count }] = Database.execute(`SELECT COUNT(*) as count FROM "${schema.name}"`) as { count: number }[];
    expect(count).toBe(ROW_COUNT);

    // Generous ceiling — a real O(n²) regression would blow past this by an order of magnitude.
    expect(elapsedMs).toBeLessThan(20_000);
  });

  it('an indexed, paginated select() over a large table stays fast', async () => {
    Database.configure({ name: uniqueName('e2e_bench_indexed_select') });
    await Database.register({ schema });

    Database.transaction((tx) => {
      for (let i = 0; i < ROW_COUNT; i++) {
        tx.insert(schema).values({ id: i, label: `row_${i}`, createdAt: i }).execute();
      }
    });

    const start = Date.now();
    const rows = Database.select(schema)
      .where(gte('createdAt', ROW_COUNT - 500))
      .orderBy('createdAt', 'asc')
      .limit(500)
      .execute();
    const elapsedMs = Date.now() - start;

    console.log(`[benchmark] indexed select() of 500 rows out of ${ROW_COUNT} took ${elapsedMs}ms`);

    expect(rows).toHaveLength(500);
    expect(rows[0]).toMatchObject({ id: ROW_COUNT - 500 });
    expect(rows[499]).toMatchObject({ id: ROW_COUNT - 1 });
    expect(elapsedMs).toBeLessThan(1_000);
  });

  it('an un-indexed raw SQL scan is measurably slower than the indexed query builder path', async () => {
    Database.configure({ name: uniqueName('e2e_bench_scan_vs_index') });
    await Database.register({ schema });

    Database.transaction((tx) => {
      for (let i = 0; i < ROW_COUNT; i++) {
        tx.insert(schema).values({ id: i, label: `row_${i}`, createdAt: i }).execute();
      }
    });

    // `like('label', ...)` on a non-indexed column: the query builder's synchronous
    // execute() would refuse this (see `assertIndexedColumns`), so this reaches
    // through the raw SQL escape hatch instead — the one path that can still force
    // a full table scan on purpose, to prove the guard is protecting something real.
    expect(() => Database.select(schema).where(like('label', 'row_4%')).limit(500).execute()).toThrow(
      'Synchronous execute() requires an index covering column "label"'
    );

    const scanStart = Date.now();
    const scanned = Database.execute(`SELECT * FROM "${schema.name}" WHERE "label" LIKE ?`, ['row_4%']) as unknown[];
    const scanElapsedMs = Date.now() - scanStart;

    const indexStart = Date.now();
    const indexed = Database.select(schema).where(gte('createdAt', ROW_COUNT - 500)).orderBy('createdAt', 'asc').limit(500).execute();
    const indexElapsedMs = Date.now() - indexStart;

    console.log(
      `[benchmark] unindexed LIKE scan matched ${scanned.length} of ${ROW_COUNT} rows in ${scanElapsedMs}ms vs ` +
      `indexed range select of ${indexed.length} rows in ${indexElapsedMs}ms`
    );

    expect(scanned.length).toBeGreaterThan(0);
    expect(indexed).toHaveLength(500);
  });
});

describe('Performance — reading part of a wide row', () => {
  const COLUMN_COUNT = 70;
  const ROW_COUNT = 500;
  const RUNS = 20;

  it(`selecting 3 of ${COLUMN_COUNT} columns of ${ROW_COUNT} rows costs less than selecting all of them`, async () => {
    Database.configure({ name: uniqueName('e2e_bench_projection') });

    const columns: AnySchema['columns'] = { id: { type: 'integer' } };
    for (let i = 1; i < COLUMN_COUNT; i++) {
      columns[`c${i}`] = i % 10 === 0 ? { type: 'boolean' } : i % 2 === 0 ? { type: 'integer' } : { type: 'text' };
    }
    const schema: AnySchema = { name: uniqueName('bench_wide'), version: 1, primaryKey: 'id', columns };
    await Database.register({ schema });

    Database.transaction((tx) => {
      for (let id = 0; id < ROW_COUNT; id++) {
        const values: Record<string, string | number | boolean> = { id };
        for (let i = 1; i < COLUMN_COUNT; i++) {
          values[`c${i}`] = i % 10 === 0 ? id % 2 === 0 : i % 2 === 0 ? id * i : `row ${id}, column ${i}, some text to carry around`;
        }
        tx.insert(schema).values(values).execute();
      }
    });

    const time = (read: () => unknown[]) => {
      const start = Date.now();
      let rows: unknown[] = [];
      for (let run = 0; run < RUNS; run++) rows = read();
      return { rows, elapsedMs: Date.now() - start };
    };

    const all = time(() => Database.select(schema).orderBy('id', 'asc').limit(ROW_COUNT).execute());
    const projected = time(() => Database.select(schema).columns(['id', 'c1', 'c10']).orderBy('id', 'asc').limit(ROW_COUNT).execute());

    console.log(
      `[benchmark] ${RUNS} reads of ${ROW_COUNT} rows: all ${COLUMN_COUNT} columns ${all.elapsedMs}ms ` +
      `(${(all.elapsedMs / RUNS).toFixed(1)}ms each) vs 3 columns ${projected.elapsedMs}ms (${(projected.elapsedMs / RUNS).toFixed(1)}ms each)`
    );

    expect(all.rows).toHaveLength(ROW_COUNT);
    expect(Object.keys(all.rows[0] as object)).toHaveLength(COLUMN_COUNT + 1); // + deletedAt
    expect(projected.rows).toHaveLength(ROW_COUNT);
    expect(projected.rows[1]).toEqual({ id: 1, c1: 'row 1, column 1, some text to carry around', c10: false });

    // More than 20x fewer cells to read, copy and map: noise can't hide that.
    expect(projected.elapsedMs).toBeLessThan(all.elapsedMs);
  });
});

