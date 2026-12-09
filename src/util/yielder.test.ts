import { describe, it, expect } from 'vitest';
import { createYielder } from './yielder.js';

describe('createYielder', () => {
  it('lets timers run during a long loop, without pausing on every call', async () => {
    const pause = createYielder(10);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    const until = Date.now() + 120;
    let calls = 0;
    let pauses = 0;
    while (Date.now() < until) {
      calls++;
      const p = pause();
      if (p) {
        pauses++;
        await p;
      }
    }
    clearInterval(timer);
    // Exact counts depend on machine load; only the shape is checked.
    expect(ticks).toBeGreaterThan(0);
    expect(pauses).toBeGreaterThan(0);
    expect(pauses * 100).toBeLessThan(calls); // most calls return without pausing
  });
});
