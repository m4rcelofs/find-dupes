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
