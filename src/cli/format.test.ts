import { describe, it, expect } from 'vitest';
import { formatBytes } from './format.js';

describe('formatBytes', () => {
  it('formats decimal units', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(999)).toBe('999 B');
    expect(formatBytes(1500)).toBe('1.5 KB');
    expect(formatBytes(42_000_000)).toBe('42 MB');
    expect(formatBytes(3_210_000_000_000)).toBe('3.2 TB');
  });

  it('rounds up to the next unit instead of showing 1000', () => {
    expect(formatBytes(999_999)).toBe('1.0 MB');
    expect(formatBytes(9_960)).toBe('10 KB');
  });
});
