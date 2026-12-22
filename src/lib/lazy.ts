import { createElement, lazy, type ComponentProps, type ComponentType } from 'react';

/**
 * React.lazy remembers a failed download for good, so a screen that failed to load (offline, say)
 * would fail again even once the connection is back. This one can be reset to try again.
 * (The `any` matches React.lazy's own signature.)
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function retryableLazy<T extends ComponentType<any>>(load: () => Promise<{ default: T }>) {
  let Current = lazy(load);
  const Loader = (props: ComponentProps<T>) => createElement(Current as ComponentType<ComponentProps<T>>, props);
  return Object.assign(Loader, {
    reset: () => {
      Current = lazy(load);
    },
  });
}

/**
 * Downloads each of `loads` in turn, one per idle moment, so code fetched ahead of time (to open at
 * once later, and to be kept for offline use) never runs in one long burst just as the app is used.
 * A failure is harmless: that screen tries again when it's opened.
 */
export function warmInTurn(loads: Array<() => Promise<unknown>>, firstDelay = 0) {
  const idle = (fn: () => void) => {
    // No page (any more): nothing to warm. A test's page can be torn down while this is still going,
    // and reaching for `window` then was an unhandled rejection, which failed a deploy's test run.
    if (typeof window === 'undefined') return;
    if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(fn, { timeout: 4000 });
    else setTimeout(fn, 300);
  };
  let i = 0;
  const next = () => {
    const load = loads[i++];
    if (!load) return;
    void load()
      .catch(() => undefined)
      .finally(() => idle(next));
  };
  if (firstDelay > 0) setTimeout(() => idle(next), firstDelay);
  else idle(next);
}
