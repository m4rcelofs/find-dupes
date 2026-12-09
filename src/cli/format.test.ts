import { describe, it, expect } from 'vitest';
import { formatBytes, formatRate, formatElapsed, formatBar, fitWidth, quotePath } from './format.js';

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

describe('formatRate', () => {
  it('shows bytes per second', () => {
    expect(formatRate(250_000_000, 2000)).toBe('125 MB/s');
    expect(formatRate(3_000_000_000, 1000)).toBe('3.0 GB/s');
  });

  it('is empty until there is something to measure', () => {
    expect(formatRate(0, 5000)).toBe('');
    expect(formatRate(1_000_000, 0)).toBe('');
  });
});

describe('formatElapsed', () => {
  it('shows seconds, minutes or hours', () => {
    expect(formatElapsed(4_200)).toBe('4s');
    expect(formatElapsed(125_000)).toBe('2m 05s');
    expect(formatElapsed(3 * 3600_000 + 7 * 60_000 + 30_000)).toBe('3h 07m');
  });
});

describe('formatBar', () => {
  it('fills in proportion, with eighth-block precision', () => {
    expect(formatBar(0, 100, 10)).toBe('░░░░░░░░░░');
    expect(formatBar(50, 100, 10)).toBe('█████░░░░░');
    expect(formatBar(100, 100, 10)).toBe('██████████');
    expect(formatBar(55, 100, 10)).toBe('█████▌░░░░');
  });

  it('copes with nothing to do and with overshoot', () => {
    expect(formatBar(0, 0, 4)).toBe('████');
    expect(formatBar(150, 100, 4)).toBe('████');
  });
});

describe('fitWidth', () => {
  it('leaves short lines alone', () => {
    expect(fitWidth('abc', 10)).toBe('abc');
  });

  it('cuts by screen columns, counting wide characters as two', () => {
    expect(fitWidth('abcdef', 4)).toBe('abcd');
    expect(fitWidth('ab日本語', 5)).toBe('ab日'); // 日 is 2 columns; 本 would make 6
    expect(fitWidth('a🎬b', 3)).toBe('a🎬');
  });

  it('counts combining accents (as in macOS file names) as zero columns', () => {
    const nfd = 'cafés';
    expect(fitWidth(nfd, 5)).toBe(nfd);
    expect(fitWidth(nfd, 4)).toBe('café');
  });
});

describe('quotePath', () => {
  it('wraps paths in double quotes, escaping shell characters on POSIX', () => {
    expect(quotePath('/Volumes/My Share/Videos', 'darwin')).toBe('"/Volumes/My Share/Videos"');
    expect(quotePath('/a/$HOME "x"', 'linux')).toBe('"/a/\\$HOME \\"x\\""');
    expect(quotePath('C:\\My Videos', 'win32')).toBe('"C:\\My Videos"');
  });
});
