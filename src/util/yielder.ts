import { setImmediate as nextTurn } from 'node:timers/promises';

/**
 * For long CPU-bound loops: returns a function to await often, which pauses for one turn of
 * the event loop once `everyMs` have passed since the last pause, and otherwise returns at
 * once. Pausing lets timers (the scan's status redraw) and I/O run, so the loop does not
 * freeze the terminal; between pauses the loop runs at full speed.
 */
export const createYielder = (everyMs = 50): (() => Promise<void> | undefined) => {
  let last = performance.now();
  return () => {
    const now = performance.now();
    if (now - last < everyMs) return undefined;
    last = now;
    return nextTurn().then(() => { last = performance.now(); });
  };
};
