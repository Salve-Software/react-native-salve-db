import type {
  ICacheEntry,
  IGetOrCreateEntryProps,
  IQueryCacheOptions,
  IRunQueryProps,
  ISubscribeToEntryProps,
} from "./types";
import { ENTRY_GC_DELAY_MS } from "./constants";
import { shareRows } from "./library";

/**
 * Module-level singleton backing `useQuery`. Caches the last result per query
 * key and re-runs a query's `queryFn` whenever a table it reads from changes
 * (per-table invalidation, not per-row) — driven by a single native
 * `subscribeToChanges` subscription shared across every cached query,
 * established once by `SalveDbProvider`.
 *
 * Every entry mutation that changes `data`/`error` replaces the entry object
 * with a new reference (see `_runQuery`) — `useSyncExternalStore` compares
 * `getSnapshot()` results with `Object.is`, so mutating a cached entry in
 * place would never be seen as a change and the UI would silently go stale.
 *
 * The reverse also holds: a re-run that returns the same rows keeps the entry
 * it had, and nobody is notified. A write to a table only re-renders the
 * components whose result it actually changed, and inside a changed result
 * the rows that stayed the same keep their objects (see `shareRows`).
 *
 * An entry is only kept fresh while it has listeners. Without any, it is
 * dropped by the first write to one of its tables, or after
 * `ENTRY_GC_DELAY_MS`, whichever comes first — so a render that never
 * commits can't leave a stale entry behind, while a remount shortly after an
 * unmount still reuses the result.
 *
 * Refreshes are throttled: the first change notification refreshes right
 * away, and the ones that arrive within the following window are folded into
 * a single refresh at its end. A burst of small transactions then costs each
 * query one or two runs, not one per transaction.
 *
 * `subscribeToTables` offers the same shared native subscription to callers
 * that don't fit the single-entry-per-key model (e.g. `useInfiniteQuery`,
 * which accumulates pages across multiple query calls).
 */
export class QueryCache {
  private readonly _entries = new Map<string, ICacheEntry<unknown>>();
  private readonly _gcTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly _tableListeners = new Map<object, { tables: string[], listener: () => void }>();
  private readonly _pendingTables = new Set<string>();
  private readonly _gcDelayMs: number;
  private readonly _getThrottleMs: () => number;
  private _throttleTimer: ReturnType<typeof setTimeout> | null = null;
  private _nativeSubscriptionId: number | null = null;

  constructor(
    private readonly _subscribeToChanges: (callback: (tables: string[]) => void) => number,
    private readonly _unsubscribeFromChanges: (id: number) => void,
    options: IQueryCacheOptions = {},
  ) {
    this._gcDelayMs = options.gcDelayMs ?? ENTRY_GC_DELAY_MS;
    this._getThrottleMs = options.getThrottleMs ?? (() => 0);
  }

  /** Establishes the single native subscription. Safe to call more than once. */
  subscribeNative(): void {
    if (this._nativeSubscriptionId !== null) return;
    this._nativeSubscriptionId = this._subscribeToChanges((tables) => this._onTablesChanged(tables));
  }

  /** Tears down the native subscription and clears every cached entry. */
  unsubscribeNative(): void {
    if (this._nativeSubscriptionId !== null) {
      this._unsubscribeFromChanges(this._nativeSubscriptionId);
      this._nativeSubscriptionId = null;
    }
    this._gcTimers.forEach((timer) => clearTimeout(timer));
    this._gcTimers.clear();
    if (this._throttleTimer !== null) {
      clearTimeout(this._throttleTimer);
      this._throttleTimer = null;
    }
    this._pendingTables.clear();
    this._entries.clear();
    this._tableListeners.clear();
  }

  /**
   * Raw table-change notification, bypassing the entry/queryFn cache model —
   * for consumers (e.g. `useInfiniteQuery`) that manage their own data
   * outside a single cached `queryFn()` call. Reuses the one shared native
   * subscription instead of opening another.
   */
  subscribeToTables(tables: string[], listener: () => void): () => void {
    const id = {};
    this._tableListeners.set(id, { tables: [...tables], listener });
    return () => { this._tableListeners.delete(id); };
  }

  getOrCreateEntry<T>(props: IGetOrCreateEntryProps<T>): ICacheEntry<T> {
    const {
      key,
      tables,
      queryFn,
      rowKey,
    } = props;
    const existing = this._entries.get(key) as ICacheEntry<T> | undefined;
    if (existing) {
      existing.queryFn = queryFn;
      existing.rowKey = rowKey;
      return existing;
    }

    const entry = this._runQuery({ tables, queryFn, rowKey, listeners: new Set(), previousData: null });
    this._entries.set(key, entry as ICacheEntry<unknown>);
    // Nobody listens yet: the caller may be a render that never commits.
    this._scheduleGc(key);
    return entry;
  }

  /** Creates the entry when it is missing, so subscribing never depends on a previous `getOrCreateEntry`. */
  subscribeToEntry<T>(props: ISubscribeToEntryProps<T>): () => void {
    const {
      key,
      tables,
      queryFn,
      rowKey,
      listener,
    } = props;
    const { listeners } = this.getOrCreateEntry({ key, tables, queryFn, rowKey });

    listeners.add(listener);
    this._cancelGc(key);

    return () => {
      listeners.delete(listener);

      // `listeners` is shared by every re-run of the entry, so identity tells whether the key still holds this one.
      if (listeners.size === 0 && this._entries.get(key)?.listeners === listeners) {
        this._scheduleGc(key);
      }
    };
  }

  /** Must return a referentially stable value across calls unless the entry changed (useSyncExternalStore requirement). */
  getSnapshot(key: string): ICacheEntry<unknown> | undefined {
    return this._entries.get(key);
  }

  private _onTablesChanged(tables: string[]): void {
    tables.forEach((table) => this._pendingTables.add(table));

    // A refresh ran less than a window ago; the timer it left behind picks these tables up.
    if (this._throttleTimer !== null) return;
    this._refreshPending();
  }

  private _refreshPending(): void {
    const changed = new Set(this._pendingTables);
    this._pendingTables.clear();

    const throttleMs = this._getThrottleMs();
    if (throttleMs > 0) {
      // Armed before refreshing, so the window is measured from the start of the work, not from its end.
      const timer = setTimeout(() => {
        this._throttleTimer = null;
        if (this._pendingTables.size > 0) this._refreshPending();
      }, throttleMs);
      unrefTimer(timer);
      this._throttleTimer = timer;
    }

    this._refresh(changed);
  }

  private _refresh(changed: Set<string>): void {
    for (const [key, entry] of this._entries) {
      if (!entry.tables.some((table) => changed.has(table))) continue;
      if (entry.listeners.size === 0) {
        // Nobody would see a re-run, and keeping it would hand stale rows to the next reader.
        this._removeEntry(key);
        continue;
      }

      const next = this._runQuery({
        tables: entry.tables,
        queryFn: entry.queryFn,
        rowKey: entry.rowKey,
        listeners: entry.listeners,
        previousData: entry.data,
      });
      // Same rows and same error: the write didn't concern this query, so its subscribers don't hear about it.
      if (next.data === entry.data && next.error === entry.error) continue;

      this._entries.set(key, next as ICacheEntry<unknown>);
      next.listeners.forEach((listener) => listener());
    }

    for (const { tables: watched, listener } of this._tableListeners.values()) {
      if (watched.some((table) => changed.has(table))) listener();
    }
  }

  private _scheduleGc(key: string): void {
    this._cancelGc(key);
    const timer = setTimeout(() => {
      this._gcTimers.delete(key);
      if (this._entries.get(key)?.listeners.size === 0) this._entries.delete(key);
    }, this._gcDelayMs);
    unrefTimer(timer);
    this._gcTimers.set(key, timer);
  }

  private _cancelGc(key: string): void {
    const timer = this._gcTimers.get(key);
    if (timer === undefined) return;
    clearTimeout(timer);
    this._gcTimers.delete(key);
  }

  private _removeEntry(key: string): void {
    this._cancelGc(key);
    this._entries.delete(key);
  }

  private _runQuery<T>(props: IRunQueryProps<T>): ICacheEntry<T> {
    const {
      listeners,
      queryFn,
      rowKey,
      tables,
      previousData,
    } = props;
    try {
      return { data: shareRows(previousData, queryFn(), rowKey), error: null, tables, queryFn, rowKey, listeners };
    } catch (error) {
      return { data: previousData, error, tables, queryFn, rowKey, listeners };
    }
  }
}

/** Node only (e.g. an app's Jest run): a pending timer of the cache must not keep the process alive. */
function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  (timer as { unref?: () => void }).unref?.();
}
