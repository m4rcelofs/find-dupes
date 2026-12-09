import { describe, it, expect } from 'vitest';
import { drawFrame } from './statusArea.js';

const CLEAR = '\x1b[2K';

describe('drawFrame', () => {
  it('draws one line in place', () => {
    expect(drawFrame(['hello'], 0, 80)).toBe(`\r${CLEAR}hello\r`);
  });

  it('draws several lines and returns the cursor to the first', () => {
    expect(drawFrame(['a', 'b', 'c'], 0, 80)).toBe(`\r${CLEAR}a\n${CLEAR}b\n${CLEAR}c\x1b[2A\r`);
  });

  it('blanks lines left over from a taller previous frame', () => {
    expect(drawFrame(['a'], 3, 80)).toBe(`\r${CLEAR}a\n${CLEAR}\n${CLEAR}\x1b[2A\r`);
  });

  it('clears everything when given no lines', () => {
    expect(drawFrame([], 2, 80)).toBe(`\r${CLEAR}\n${CLEAR}\x1b[1A\r`);
  });

  it('cuts lines to the width so none wraps', () => {
    expect(drawFrame(['abcdef'], 0, 4)).toBe(`\r${CLEAR}abc\r`);
  });
});
