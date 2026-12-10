jest.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: jest.fn() },
  Platform: { OS: 'ios' },
}));

import { ConfigureDb } from '../ConfigureDb.class';
import { DEFAULT_LIVE_QUERY_THROTTLE_MS } from '../constants';
import type { SalveDatabase } from '../../../../specs/SalveDatabase.nitro';

function makeBridge() {
  return { configure: jest.fn() } as unknown as SalveDatabase;
}

describe('Database.configure({ liveQueryThrottleMs })', () => {
  test('defaults to one frame', () => {
    new ConfigureDb(makeBridge()).configure({ name: 'db' });

    expect(DEFAULT_LIVE_QUERY_THROTTLE_MS).toBe(16);
    expect(ConfigureDb.liveQueryThrottleMs()).toBe(DEFAULT_LIVE_QUERY_THROTTLE_MS);
  });

  test('keeps the configured value, and 0 turns the throttle off', () => {
    new ConfigureDb(makeBridge()).configure({ name: 'db', liveQueryThrottleMs: 250 });
    expect(ConfigureDb.liveQueryThrottleMs()).toBe(250);

    new ConfigureDb(makeBridge()).configure({ name: 'db', liveQueryThrottleMs: 0 });
    expect(ConfigureDb.liveQueryThrottleMs()).toBe(0);
  });

  test('a later configure() without the option goes back to the default', () => {
    new ConfigureDb(makeBridge()).configure({ name: 'db', liveQueryThrottleMs: 250 });
    new ConfigureDb(makeBridge()).configure({ name: 'db' });

    expect(ConfigureDb.liveQueryThrottleMs()).toBe(DEFAULT_LIVE_QUERY_THROTTLE_MS);
  });

  test.each([
    ['a negative number', -1],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['a string', '16' as unknown as number],
  ])('rejects %s before touching the native side, and keeps the previous value', (_label, value) => {
    new ConfigureDb(makeBridge()).configure({ name: 'db', liveQueryThrottleMs: 40 });
    const bridge = makeBridge();

    expect(() => new ConfigureDb(bridge).configure({ name: 'db', liveQueryThrottleMs: value }))
      .toThrow(/'liveQueryThrottleMs' must be a non-negative number of milliseconds/);

    expect(bridge.configure).not.toHaveBeenCalled();
    expect(ConfigureDb.liveQueryThrottleMs()).toBe(40);
  });

  test('is a JS-side setting: it is not sent to the native configure()', () => {
    const bridge = makeBridge();

    new ConfigureDb(bridge).configure({ name: 'db', liveQueryThrottleMs: 250 });

    const [params] = (bridge.configure as jest.Mock).mock.calls[0];
    expect(params).not.toHaveProperty('liveQueryThrottleMs');
  });
});
