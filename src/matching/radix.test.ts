import { it, expect } from 'vitest';
import { radixOrder } from './radix.js';

it('orders indices by unsigned key, stably', () => {
  const keys = Uint32Array.from([5, 0xffffffff, 5, 0, 1 << 31, 3]);
  expect([...radixOrder(keys)]).toEqual([3, 5, 0, 2, 4, 1]);
});

it('matches a comparator sort on random keys', () => {
  let s = 1;
  const keys = Uint32Array.from({ length: 10_000 }, () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0));
  const expected = [...keys.keys()].sort((a, b) => keys[a] - keys[b] || a - b);
  expect([...radixOrder(keys)]).toEqual(expected);
});

it('handles an empty input and a prefix length', () => {
  expect(radixOrder(new Uint32Array(0))).toHaveLength(0);
  expect([...radixOrder(Uint32Array.from([3, 2, 1]), 2)]).toEqual([1, 0]);
});
