import { afterEach, describe, expect, it, vi } from 'vitest';
import { warmInTurn } from '../../src/lib/lazy';

const g = globalThis as { window?: unknown };

afterEach(() => {
  vi.useRealTimers();
  delete g.window;
});

describe('warmInTurn', () => {
  it('fetches each in turn, one per idle moment, going on past one that fails', async () => {
    vi.useFakeTimers();
    g.window = {};
    const order: string[] = [];
    warmInTurn([
      async () => void order.push('a'),
      async () => {
        order.push('b');
        throw new Error('offline');
      },
      async () => void order.push('c'),
    ]);
    expect(order).toEqual([]);
    await vi.advanceTimersByTimeAsync(300);
    expect(order).toEqual(['a']);
    await vi.advanceTimersByTimeAsync(600);
    expect(order).toEqual(['a', 'b', 'c']);
  });

  // Workers Builds failed a deploy on this: the app's page (a test's jsdom) was torn down while its
  // warm-up was still going, and the next turn reached for `window`, an unhandled rejection.
  it('stops, with no error, once there is no page left', async () => {
    vi.useFakeTimers();
    g.window = {};
    let release!: () => void;
    const first = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));
    const second = vi.fn(async () => {});
    warmInTurn([first, second]);
    await vi.advanceTimersByTimeAsync(300);
    expect(first).toHaveBeenCalledTimes(1);
    delete g.window;
    release();
    await vi.advanceTimersByTimeAsync(1000);
    expect(second).not.toHaveBeenCalled();
  });

  it('does nothing where there is no page at all', async () => {
    vi.useFakeTimers();
    const load = vi.fn(async () => {});
    expect(() => warmInTurn([load], 50)).not.toThrow();
    expect(() => warmInTurn([load])).not.toThrow();
    await vi.advanceTimersByTimeAsync(1000);
    expect(load).not.toHaveBeenCalled();
  });
});
