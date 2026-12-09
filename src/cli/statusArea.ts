import { fitWidth } from './format.js';

const CLEAR_LINE = '\x1b[2K';

/**
 * Terminal output that redraws a block of status lines in place. The cursor starts and ends
 * at the start of the block's first line. Lines left over from a taller previous frame
 * (`previous` lines) are blanked. Every line is cut one column short of `width`: a line that
 * wrapped would push the block down and leave a stale copy behind on every redraw.
 */
export const drawFrame = (lines: readonly string[], previous: number, width: number): string => {
  const rows = Math.max(lines.length, previous);
  if (rows === 0) return '';
  let out = '\r';
  for (let i = 0; i < rows; i++) {
    if (i > 0) out += '\n';
    out += CLEAR_LINE + fitWidth(lines[i] ?? '', width - 1);
  }
  if (rows > 1) out += `\x1b[${rows - 1}A`;
  return `${out}\r`;
};
