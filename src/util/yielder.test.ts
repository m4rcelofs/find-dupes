import { describe, it, expect } from 'vitest';
import { createYielder } from './yielder.js';

describe('createYielder', () => {
  it('lets timers run during a long loop, without pausing on every call', async () => {
    const pause = createYielder(10);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    const until = Date.now() + 120;
    let calls = 0;
    while (Date.now() < until) {
      calls++;
      await pause();
    }
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(3);
    expect(calls).toBeGreaterThan(1000); // most calls return without pausing
  });
});
