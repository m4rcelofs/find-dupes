/**
 * Indices 0..n-1 ordered by `keys` (unsigned 32-bit), stable. LSD radix sort, 4 passes of
 * 8 bits: linear time and no comparator calls, which matters at tens of millions of entries.
 */
export const radixOrder = (keys: Uint32Array, n = keys.length): Uint32Array => {
  let order = new Uint32Array(n);
  let tmp = new Uint32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  const counts = new Uint32Array(256);
  for (let shift = 0; shift < 32; shift += 8) {
    counts.fill(0);
    for (let i = 0; i < n; i++) counts[(keys[order[i]] >>> shift) & 255]++;
    // Skip passes where every key has the same byte: common for small key spaces.
    if (counts.some((c) => c === n)) continue;
    let sum = 0;
    for (let b = 0; b < 256; b++) {
      const c = counts[b];
      counts[b] = sum;
      sum += c;
    }
    for (let i = 0; i < n; i++) {
      const idx = order[i];
      tmp[counts[(keys[idx] >>> shift) & 255]++] = idx;
    }
    [order, tmp] = [tmp, order];
  }
  return order;
};
