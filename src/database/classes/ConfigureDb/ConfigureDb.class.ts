import type { SalveDatabase } from '../../../specs/SalveDatabase.nitro';
import type { IConfigureProps, IRegisterProps } from './types';
import { registerAppOpenSync } from './library/registerAppOpenSync';
import { mapCredentials } from './library/mapCredentials';
import { registerSyncBridge } from '../../../sync';
import { StudioAgent } from '../../../studio';
import { DEFAULT_LIVE_QUERY_THROTTLE_MS } from './constants';

export class ConfigureDb {
  private static _configured = false;
  private static _syncOnAppOpen = true;
  private static _liveQueryThrottleMs = DEFAULT_LIVE_QUERY_THROTTLE_MS;

  private readonly _studioAgent: StudioAgent;

  constructor(private readonly _bridge: SalveDatabase) {
    this._studioAgent = new StudioAgent(_bridge);
  }

  configure(props: IConfigureProps): void {
    if (!props.name || props.name.trim() === '') {
      throw new Error("Database.configure: 'name' is required");
    }

    const syncOnAppOpen = props.syncOnAppOpen ?? true;
    const liveQueryThrottleMs = props.liveQueryThrottleMs ?? DEFAULT_LIVE_QUERY_THROTTLE_MS;
    if (typeof liveQueryThrottleMs !== 'number' || !Number.isFinite(liveQueryThrottleMs) || liveQueryThrottleMs < 0) {
      throw new Error(
        `Database.configure: 'liveQueryThrottleMs' must be a non-negative number of milliseconds, got ${String(liveQueryThrottleMs)}`
      );
    }

    this._bridge.configure({
      name: props.name,
      baseUrl: props.baseUrl,
      network: props.network,
      credentials: props.credentials !== undefined
        ? mapCredentials(props.credentials)
        : undefined,
      walMode: props.walMode ?? true,
      syncOnAppOpen,
      background: props.background,
    });

    ConfigureDb._configured = true;
    ConfigureDb._syncOnAppOpen = syncOnAppOpen;
    ConfigureDb._liveQueryThrottleMs = liveQueryThrottleMs;
    registerAppOpenSync(this._bridge, () => ConfigureDb._syncOnAppOpen);
    registerSyncBridge(this._bridge);

    if (__DEV__) {
      this._studioAgent.start(undefined, props.name);
    }
  }

  register(props: IRegisterProps): Promise<void> {
    const { schema } = props;

    this._assertConfigured('register');

    if (!schema.name || typeof schema.version !== 'number' || !schema.primaryKey) {
      throw new Error(
        "Database.register: schema must have 'name', 'version', and 'primaryKey'"
      );
    }

    if (!(schema.primaryKey in schema.columns)) {
      throw new Error(
        `Database.register: primaryKey '${String(schema.primaryKey)}' must exist in schema.columns`
      );
    }

    return this._bridge.registerSchema(JSON.stringify(schema));
  }

  /** Wipes all local data and credentials; `register()` per schema resumes local use, `configure()` again is only needed to restore sync. */
  reset(): Promise<void> {
    return this._bridge.reset();
  }

  /** Clears only the stored credential tokens; local data, schemas, and config are untouched. Use for a normal sign-out. */
  logout(): void {
    this._bridge.logout();
  }

  static isConfigured(): boolean {
    return ConfigureDb._configured;
  }

  /** The `liveQueryThrottleMs` of the last `configure()`, or its default before any. */
  static liveQueryThrottleMs = (): number => {
    return ConfigureDb._liveQueryThrottleMs;
  }

  private _assertConfigured(method: string): void {
    if (!ConfigureDb._configured) {
      throw new Error(`Database.${method}: call Database.configure() first`);
    }
  }
}
