const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

/** Human-readable size in decimal units (1 GB = 10^9 bytes), as Finder shows them. */
export const formatBytes = (bytes: number): string => {
  let value = bytes;
  let unit = 0;
  // Compare the value as it will be printed, so 999_999 B shows as 1.0 MB, not 1000 KB.
  const shown = (v: number) => (v < 10 ? Math.round(v * 10) / 10 : Math.round(v));
  while (unit > 0 ? shown(value) >= 1000 : value >= 1000) {
    if (unit === UNITS.length - 1) break;
    value /= 1000;
    unit++;
  }
  if (unit === 0) return `${bytes} B`;
  return `${value < 9.95 ? value.toFixed(1) : Math.round(value)} ${UNITS[unit]}`;
};

/** Throughput such as "125 MB/s"; empty when nothing has been measured yet. */
export const formatRate = (bytes: number, elapsedMs: number): string =>
  bytes > 0 && elapsedMs > 0 ? `${formatBytes(Math.round((bytes * 1000) / elapsedMs))}/s` : '';

/** Wall-clock duration: "4s", "2m 05s", "3h 07m". */
export const formatElapsed = (ms: number): string => {
  const s = Math.round(ms / 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${pad(s % 60)}s`;
  return `${Math.floor(s / 3600)}h ${pad(Math.floor((s % 3600) / 60))}m`;
};

const PARTIAL = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉'];

/** A `width`-character progress bar for `done` of `total`, with eighth-block precision. */
export const formatBar = (done: number, total: number, width: number): string => {
  const fraction = total > 0 ? Math.min(1, Math.max(0, done / total)) : 1;
  const eighths = Math.round(fraction * width * 8);
  const full = Math.floor(eighths / 8);
  const partial = PARTIAL[eighths % 8];
  return ('█'.repeat(full) + partial).padEnd(width, '░');
};

/** Screen columns a code point takes: 0 for combining marks, 2 for wide (CJK, emoji), else 1. */
const columns = (cp: number): number => {
  if ((cp >= 0x0300 && cp <= 0x036f) || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd)
  ) return 2;
  return 1;
};

/**
 * Cuts `text` to at most `width` screen columns. A status line that wraps breaks the
 * redraw-in-place, so this counts what the terminal shows, not string length.
 */
export const fitWidth = (text: string, width: number): string => {
  let used = 0;
  let out = '';
  for (const ch of text) {
    const w = columns(ch.codePointAt(0)!);
    if (used + w > width) break;
    used += w;
    out += ch;
  }
  return out;
};

/**
 * A path in double quotes, for a command the user copies: paths often contain spaces.
 * On POSIX shells `"`, `$`, `` ` `` and `\` are escaped; Windows paths use `\` as the
 * separator, so there only the quotes are added.
 */
export const quotePath = (path: string, platform: NodeJS.Platform = process.platform): string =>
  platform === 'win32' ? `"${path}"` : `"${path.replace(/["$`\\]/g, '\\$&')}"`;
