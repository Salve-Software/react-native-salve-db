export interface IQueryCacheOptions {
  /** How long an entry outlives its last listener. Defaults to `ENTRY_GC_DELAY_MS`. */
  gcDelayMs?: number,
  /**
   * Minimum time between two refreshes triggered by table changes, read on
   * every refresh so it can change at runtime. Defaults to no throttling.
   */
  getThrottleMs?: () => number,
}
