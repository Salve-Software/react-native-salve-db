import { QueryCache } from '../QueryCache.class';
import { ENTRY_GC_DELAY_MS } from '../constants';

function makeCache(options?: ConstructorParameters<typeof QueryCache>[2]) {
  let capturedListener: ((tables: string[]) => void) | null = null;
  const unsubscribe = jest.fn();
  const subscribe = jest.fn((listener: (tables: string[]) => void) => {
    capturedListener = listener;
    return 42;
  });
  const cache = new QueryCache(subscribe, unsubscribe, options);
  return {
    cache,
    subscribe,
    unsubscribe,
    fireNativeChange: (tables: string[]) => capturedListener?.(tables),
  };
}

// Entries are collected by a timer, so every test runs on a fake clock.
beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

describe('QueryCache — subscribeNative / unsubscribeNative', () => {
  test('subscribes exactly once even if called repeatedly', () => {
    const { cache, subscribe } = makeCache();
    cache.subscribeNative();
    cache.subscribeNative();
    cache.subscribeNative();
    expect(subscribe).toHaveBeenCalledTimes(1);
  });

  test('unsubscribeNative tears down the native subscription and clears entries', () => {
    const { cache, unsubscribe } = makeCache();
    cache.subscribeNative();
    cache.getOrCreateEntry({ key: 'users', tables: ['users'], queryFn: () => [{ id: 1 }] });

    cache.unsubscribeNative();

    expect(unsubscribe).toHaveBeenCalledWith(42);
    expect(cache.getSnapshot('users')).toBeUndefined();
  });
});

describe('QueryCache — getOrCreateEntry', () => {
  test('runs the query once on first creation and caches the result', () => {
    const queryFn = jest.fn().mockReturnValue([{ id: 1 }]);
    const { cache } = makeCache();

    const entry = cache.getOrCreateEntry({ key: 'users', tables: ['users'], queryFn });

    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(entry.data).toEqual([{ id: 1 }]);
    expect(entry.error).toBeNull();
  });

  test('returns the same entry reference on a second call with the same key, without re-running the query', () => {
    const queryFn = jest.fn().mockReturnValue([{ id: 1 }]);
    const { cache } = makeCache();

    const first = cache.getOrCreateEntry({ key: 'users', tables: ['users'], queryFn });
    const second = cache.getOrCreateEntry({ key: 'users', tables: ['users'], queryFn });

    expect(second).toBe(first);
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  test('captures an initial query error without throwing', () => {
    const error = new Error('boom');
    const queryFn = jest.fn().mockImplementation(() => { throw error; });
    const { cache } = makeCache();

    const entry = cache.getOrCreateEntry({ key: 'users', tables: ['users'], queryFn });

    expect(entry.data).toBeNull();
    expect(entry.error).toBe(error);
  });
});

describe('QueryCache — per-table invalidation', () => {
  test('re-runs and notifies only entries whose table was touched', () => {
    const { cache, fireNativeChange } = makeCache();
    cache.subscribeNative();

    let usersCallCount = 0;
    const usersQuery = () => {
      usersCallCount++;
      return [{ id: usersCallCount }];
    };
    const usersEntry = cache.getOrCreateEntry({ key: 'users', tables: ['users'], queryFn: usersQuery });
    let postsCallCount = 0;
    const postsQuery = () => {
      postsCallCount++;
      return [{ id: postsCallCount }];
    };
    const postsEntry = cache.getOrCreateEntry({ key: 'posts', tables: ['posts'], queryFn: postsQuery });

    const usersListener = jest.fn();
    const postsListener = jest.fn();
    cache.subscribeToEntry({ key: 'users', tables: ['users'], queryFn: usersQuery, listener: usersListener });
    cache.subscribeToEntry({ key: 'posts', tables: ['posts'], queryFn: postsQuery, listener: postsListener });

    fireNativeChange(['users']);

    expect(usersCallCount).toBe(2);
    expect(postsCallCount).toBe(1); // untouched table, not re-run
    expect(usersListener).toHaveBeenCalledTimes(1);
    expect(postsListener).not.toHaveBeenCalled();

    // A new reference must be produced so useSyncExternalStore detects the change.
    expect(cache.getSnapshot('users')).not.toBe(usersEntry);
    expect(cache.getSnapshot('posts')).toBe(postsEntry);
  });

  test('keeps the previous data and surfaces the error when a re-run throws', () => {
    const { cache, fireNativeChange } = makeCache();
    cache.subscribeNative();

    let shouldThrow = false;
    const queryFn = () => {
      if (shouldThrow) throw new Error('refetch failed');
      return [{ id: 1 }];
    };
    cache.getOrCreateEntry({ key: 'users', tables: ['users'], queryFn });
    cache.subscribeToEntry({ key: 'users', tables: ['users'], queryFn, listener: jest.fn() });

    shouldThrow = true;
    fireNativeChange(['users']);

    const entry = cache.getSnapshot('users');
    expect(entry?.data).toEqual([{ id: 1 }]); // stale data preserved, not blanked
    expect(entry?.error).toBeInstanceOf(Error);
  });

  test('getSnapshot returns the same reference across calls when nothing changed', () => {
    const { cache } = makeCache();
    cache.getOrCreateEntry({ key: 'users', tables: ['users'], queryFn: () => [{ id: 1 }] });

    expect(cache.getSnapshot('users')).toBe(cache.getSnapshot('users'));
  });

  test('drops, without re-running, an entry that was never claimed by a subscriber', () => {
    const { cache, fireNativeChange } = makeCache();
    cache.subscribeNative();

    const queryFn = jest.fn().mockReturnValue([{ id: 1 }]);
    // Simulates getOrCreateEntry() being called during a render that was
    // discarded before its effect could call subscribeToEntry.
    cache.getOrCreateEntry({ key: 'users', tables: ['users'], queryFn });

    fireNativeChange(['users']);
    fireNativeChange(['users']);

    expect(queryFn).toHaveBeenCalledTimes(1); // only the initial creation
    // Its rows predate the write, so nobody may read them again.
    expect(cache.getSnapshot('users')).toBeUndefined();
  });

  test('a write to another table leaves an unclaimed entry alone', () => {
    const { cache, fireNativeChange } = makeCache();
    cache.subscribeNative();

    const entry = cache.getOrCreateEntry({ key: 'users', tables: ['users'], queryFn: () => [{ id: 1 }] });
    fireNativeChange(['posts']);

    expect(cache.getSnapshot('users')).toBe(entry);
  });

  test('a subscriber arriving after an unclaimed entry was dropped gets a fresh result', () => {
    const { cache, fireNativeChange } = makeCache();
    cache.subscribeNative();

    let rows = [{ id: 1 }];
    const queryFn = jest.fn(() => rows);
    cache.getOrCreateEntry({ key: 'users', tables: ['users'], queryFn });

    rows = [{ id: 1 }, { id: 2 }];
    fireNativeChange(['users']);

    cache.subscribeToEntry({ key: 'users', tables: ['users'], queryFn, listener: jest.fn() });

    expect(cache.getSnapshot('users')?.data).toEqual([{ id: 1 }, { id: 2 }]);
    expect(queryFn).toHaveBeenCalledTimes(2);
  });
});

describe('QueryCache — a re-run only counts when the result changed', () => {
  type User = { id: number, name: string };
  const byId = (user: User) => user.id;

  function watchUsers(initial: User[]) {
    const { cache, fireNativeChange } = makeCache();
    cache.subscribeNative();

    const state = { rows: initial };
    // A fresh object per row on every run, like a real read.
    const queryFn = jest.fn(() => state.rows.map((user) => ({ ...user })));
    const listener = jest.fn();
    cache.subscribeToEntry({ key: 'users', tables: ['users'], queryFn, rowKey: byId, listener });

    return { cache, fireNativeChange, state, queryFn, listener };
  }

  test('the same rows keep the entry, and nobody is notified', () => {
    const { cache, fireNativeChange, queryFn, listener } = watchUsers([{ id: 1, name: 'Ana' }, { id: 2, name: 'Bia' }]);
    const before = cache.getSnapshot('users');

    fireNativeChange(['users']);
    fireNativeChange(['users']);

    expect(queryFn).toHaveBeenCalledTimes(3); // the query did run again, twice
    expect(listener).not.toHaveBeenCalled();
    expect(cache.getSnapshot('users')).toBe(before);
  });

  test('one changed row notifies once, and the other rows keep their objects', () => {
    const { cache, fireNativeChange, state, listener } = watchUsers([{ id: 1, name: 'Ana' }, { id: 2, name: 'Bia' }]);
    const before = cache.getSnapshot('users');
    const [ana, bia] = before?.data as User[];

    state.rows = [{ id: 1, name: 'Ana' }, { id: 2, name: 'Beatriz' }];
    fireNativeChange(['users']);

    const after = cache.getSnapshot('users');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(after).not.toBe(before);
    expect(after?.data).toEqual([{ id: 1, name: 'Ana' }, { id: 2, name: 'Beatriz' }]);
    expect((after?.data as User[])[0]).toBe(ana);
    expect((after?.data as User[])[1]).not.toBe(bia);
  });

  test('a row inserted ahead of the others leaves them with their objects', () => {
    const { cache, fireNativeChange, state, listener } = watchUsers([{ id: 1, name: 'Ana' }, { id: 2, name: 'Bia' }]);
    const [ana, bia] = cache.getSnapshot('users')?.data as User[];

    state.rows = [{ id: 0, name: 'Zoe' }, { id: 1, name: 'Ana' }, { id: 2, name: 'Bia' }];
    fireNativeChange(['users']);

    const after = cache.getSnapshot('users')?.data as User[];
    expect(listener).toHaveBeenCalledTimes(1);
    expect(after).toHaveLength(3);
    expect(after[1]).toBe(ana);
    expect(after[2]).toBe(bia);
  });

  test('an error that appears, and one that clears, both notify although the rows are the same', () => {
    const { cache, fireNativeChange, queryFn, listener } = watchUsers([{ id: 1, name: 'Ana' }]);
    const rows = cache.getSnapshot('users')?.data;

    queryFn.mockImplementationOnce(() => { throw new Error('read failed'); });
    fireNativeChange(['users']);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(cache.getSnapshot('users')?.error).toBeInstanceOf(Error);
    expect(cache.getSnapshot('users')?.data).toBe(rows);

    fireNativeChange(['users']);

    expect(listener).toHaveBeenCalledTimes(2);
    expect(cache.getSnapshot('users')?.error).toBeNull();
    expect(cache.getSnapshot('users')?.data).toBe(rows);
  });
});

describe('QueryCache — throttled refreshes', () => {
  const THROTTLE_MS = 16;

  /** A subscribed `users` query on a throttled cache, counting its runs. */
  function watchThrottled(getThrottleMs: () => number = () => THROTTLE_MS) {
    const { cache, fireNativeChange } = makeCache({ getThrottleMs });
    cache.subscribeNative();

    let rowCount = 0;
    const queryFn = jest.fn(() => Array.from({ length: rowCount }, (_, id) => ({ id })));
    const listener = jest.fn();
    cache.subscribeToEntry({ key: 'users', tables: ['users'], queryFn, listener });
    queryFn.mockClear(); // the initial read is not a refresh

    /** One committed transaction that adds a row and notifies. */
    const commitInsert = () => {
      rowCount++;
      fireNativeChange(['users']);
    };

    return { cache, fireNativeChange, queryFn, listener, commitInsert };
  }

  test('the first change refreshes right away', () => {
    const { cache, queryFn, listener, commitInsert } = watchThrottled();

    commitInsert();

    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(cache.getSnapshot('users')?.data).toEqual([{ id: 0 }]);
  });

  test('50 transactions in a row run the query twice, not 50 times, and end on the complete result', () => {
    const { cache, queryFn, listener, commitInsert } = watchThrottled();

    for (let i = 0; i < 50; i++) commitInsert();

    expect(queryFn).toHaveBeenCalledTimes(1); // only the leading refresh so far
    expect(cache.getSnapshot('users')?.data).toHaveLength(1);

    jest.advanceTimersByTime(THROTTLE_MS);

    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(cache.getSnapshot('users')?.data).toHaveLength(50);
  });

  test('a burst that outlasts one window costs one refresh per window', () => {
    const { queryFn, commitInsert } = watchThrottled();

    // One commit every 4 ms for 10 windows.
    for (let elapsed = 0; elapsed < THROTTLE_MS * 10; elapsed += 4) {
      commitInsert();
      jest.advanceTimersByTime(4);
    }
    jest.advanceTimersByTime(THROTTLE_MS);

    expect(queryFn.mock.calls.length).toBeGreaterThanOrEqual(10);
    expect(queryFn.mock.calls.length).toBeLessThanOrEqual(11);
  });

  test('a window that ends with nothing pending runs nothing, and the next change is immediate again', () => {
    const { queryFn, commitInsert } = watchThrottled();

    commitInsert();
    jest.advanceTimersByTime(THROTTLE_MS * 3);
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);

    commitInsert();
    expect(queryFn).toHaveBeenCalledTimes(2);
  });

  test('the deferred refresh covers every table touched during the window', () => {
    const { cache, fireNativeChange } = makeCache({ getThrottleMs: () => THROTTLE_MS });
    cache.subscribeNative();

    const queries = { users: jest.fn(() => [{ id: 1 }]), posts: jest.fn(() => [{ id: 1 }]), tags: jest.fn(() => [{ id: 1 }]) };
    for (const [table, queryFn] of Object.entries(queries)) {
      cache.subscribeToEntry({ key: table, tables: [table], queryFn, listener: jest.fn() });
      queryFn.mockClear();
    }

    fireNativeChange(['users']); // leading: only users
    fireNativeChange(['posts']);
    fireNativeChange(['users', 'posts']);

    expect(queries.users).toHaveBeenCalledTimes(1);
    expect(queries.posts).not.toHaveBeenCalled();

    jest.advanceTimersByTime(THROTTLE_MS);

    expect(queries.users).toHaveBeenCalledTimes(2);
    expect(queries.posts).toHaveBeenCalledTimes(1);
    expect(queries.tags).not.toHaveBeenCalled(); // never touched
  });

  test('raw table listeners are throttled the same way', () => {
    const { cache, fireNativeChange } = makeCache({ getThrottleMs: () => THROTTLE_MS });
    cache.subscribeNative();
    const listener = jest.fn();
    cache.subscribeToTables(['users'], listener);

    for (let i = 0; i < 20; i++) fireNativeChange(['users']);
    expect(listener).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(THROTTLE_MS);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  test('a throttle of 0 refreshes on every change', () => {
    const { queryFn, commitInsert } = watchThrottled(() => 0);

    for (let i = 0; i < 5; i++) commitInsert();

    expect(queryFn).toHaveBeenCalledTimes(5);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('the window is read on every refresh, so it can change while the cache is in use', () => {
    let throttleMs = 0;
    const { queryFn, commitInsert } = watchThrottled(() => throttleMs);

    commitInsert();
    commitInsert();
    expect(queryFn).toHaveBeenCalledTimes(2);

    throttleMs = 100;
    commitInsert(); // leading refresh, opens a 100 ms window
    commitInsert();
    expect(queryFn).toHaveBeenCalledTimes(3);

    jest.advanceTimersByTime(99);
    expect(queryFn).toHaveBeenCalledTimes(3);
    jest.advanceTimersByTime(1);
    expect(queryFn).toHaveBeenCalledTimes(4);
  });

  test('unsubscribeNative() drops the deferred refresh', () => {
    const { cache, queryFn, commitInsert } = watchThrottled();

    commitInsert();
    commitInsert();
    cache.unsubscribeNative();

    jest.advanceTimersByTime(THROTTLE_MS * 2);

    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('QueryCache — subscribeToEntry lifecycle', () => {
  const usersQuery = () => [{ id: 1 }];
  const subscribeToUsers = (cache: QueryCache, queryFn: () => unknown[] = usersQuery, listener: () => void = jest.fn()) =>
    cache.subscribeToEntry({ key: 'users', tables: ['users'], queryFn, listener });

  test('creates the entry when nothing created it before', () => {
    const { cache } = makeCache();
    const queryFn = jest.fn().mockReturnValue([{ id: 1 }]);

    subscribeToUsers(cache, queryFn);

    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(cache.getSnapshot('users')?.data).toEqual([{ id: 1 }]);
  });

  test('reuses the entry created during render instead of running the query again', () => {
    const { cache } = makeCache();
    const queryFn = jest.fn().mockReturnValue([{ id: 1 }]);
    const entry = cache.getOrCreateEntry({ key: 'users', tables: ['users'], queryFn });

    subscribeToUsers(cache, queryFn);

    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(cache.getSnapshot('users')).toBe(entry);
  });

  test('keeps the entry for the grace period after its last listener unsubscribes, then evicts it', () => {
    const { cache } = makeCache();
    const unsubA = subscribeToUsers(cache);
    const unsubB = subscribeToUsers(cache);

    unsubA();
    jest.advanceTimersByTime(ENTRY_GC_DELAY_MS * 2);
    expect(cache.getSnapshot('users')).toBeDefined(); // still one listener left

    unsubB();
    jest.advanceTimersByTime(ENTRY_GC_DELAY_MS - 1);
    expect(cache.getSnapshot('users')).toBeDefined();

    jest.advanceTimersByTime(1);
    expect(cache.getSnapshot('users')).toBeUndefined();
  });

  // What React StrictMode does to every effect: subscribe, unsubscribe, subscribe again.
  test('a re-subscribe within the grace period keeps the same entry and its updates', () => {
    const { cache, fireNativeChange } = makeCache();
    cache.subscribeNative();

    let rows = [{ id: 1 }];
    const queryFn = jest.fn(() => rows);
    const listener = jest.fn();

    const entry = cache.getOrCreateEntry({ key: 'users', tables: ['users'], queryFn });
    subscribeToUsers(cache, queryFn, listener)();
    subscribeToUsers(cache, queryFn, listener);

    expect(cache.getSnapshot('users')).toBe(entry);
    expect(queryFn).toHaveBeenCalledTimes(1);

    // The pending eviction of the first unsubscribe must not fire on the entry that is in use again.
    jest.advanceTimersByTime(ENTRY_GC_DELAY_MS * 2);
    expect(cache.getSnapshot('users')).toBe(entry);

    rows = [{ id: 1 }, { id: 2 }];
    fireNativeChange(['users']);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(cache.getSnapshot('users')?.data).toEqual([{ id: 1 }, { id: 2 }]);
  });

  test('evicts an entry that no subscriber ever claimed once the grace period is over', () => {
    const { cache } = makeCache();
    cache.getOrCreateEntry({ key: 'users', tables: ['users'], queryFn: usersQuery });

    jest.advanceTimersByTime(ENTRY_GC_DELAY_MS - 1);
    expect(cache.getSnapshot('users')).toBeDefined();

    jest.advanceTimersByTime(1);
    expect(cache.getSnapshot('users')).toBeUndefined();
  });

  test('an unsubscribe that arrives after unsubscribeNative() cleared the cache is a no-op', () => {
    const { cache } = makeCache();
    cache.subscribeNative();
    const unsubscribe = subscribeToUsers(cache);

    cache.unsubscribeNative();

    expect(() => unsubscribe()).not.toThrow();
    expect(jest.getTimerCount()).toBe(0);
    expect(cache.getSnapshot('users')).toBeUndefined();
  });

  test('unsubscribeNative() cancels the pending evictions', () => {
    const { cache } = makeCache();
    cache.subscribeNative();
    cache.getOrCreateEntry({ key: 'users', tables: ['users'], queryFn: usersQuery });
    expect(jest.getTimerCount()).toBe(1);

    cache.unsubscribeNative();

    expect(jest.getTimerCount()).toBe(0);
  });

  test('still evicts the entry after a table change replaced it with a new object reference', () => {
    const { cache, fireNativeChange } = makeCache();
    cache.subscribeNative();

    const unsubscribe = subscribeToUsers(cache);

    fireNativeChange(['users']);

    unsubscribe();
    jest.advanceTimersByTime(ENTRY_GC_DELAY_MS);
    expect(cache.getSnapshot('users')).toBeUndefined();
  });
});
