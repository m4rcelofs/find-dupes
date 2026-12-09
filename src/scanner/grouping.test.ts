import { describe, it, expect } from 'vitest';
import { groupExact, groupPerceptual, groupPerceptualAllPairs } from './grouping.js';

type FingerprintEntry = { fileId: number; fingerprint: string };

describe('groupExact', () => {
  it('groups files with identical fingerprints', () => {
    const entries: FingerprintEntry[] = [
      { fileId: 1, fingerprint: 'abc' },
      { fileId: 2, fingerprint: 'abc' },
      { fileId: 3, fingerprint: 'xyz' },
    ];
    const groups = groupExact(entries);
    expect(groups).toHaveLength(1); // only 'abc' group (2+ members)
    expect(groups[0].fileIds).toEqual(expect.arrayContaining([1, 2]));
    expect(groups[0].similarityScore).toBe(100);
  });

  it('ignores unique fingerprints', () => {
    const entries: FingerprintEntry[] = [
      { fileId: 1, fingerprint: 'aaa' },
      { fileId: 2, fingerprint: 'bbb' },
    ];
    expect(groupExact(entries)).toHaveLength(0);
  });

  it('handles empty input', () => {
    expect(groupExact([])).toHaveLength(0);
  });

  it('groups three files with same fingerprint into one cluster', () => {
    const entries: FingerprintEntry[] = [
      { fileId: 1, fingerprint: 'same' },
      { fileId: 2, fingerprint: 'same' },
      { fileId: 3, fingerprint: 'same' },
    ];
    const groups = groupExact(entries);
    expect(groups).toHaveLength(1);
    expect(groups[0].fileIds).toHaveLength(3);
  });
});

describe('groupPerceptual', () => {
  it('clusters hashes within threshold', async () => {
    // All zeros vs one bit difference: distance = 1
    const entries: FingerprintEntry[] = [
      { fileId: 1, fingerprint: '0000000000000000' },
      { fileId: 2, fingerprint: '0000000000000001' },
      { fileId: 3, fingerprint: 'ffffffffffffffff' }, // very different
    ];
    const groups = await groupPerceptual(entries, 10);
    expect(groups).toHaveLength(1);
    expect(groups[0].fileIds).toEqual(expect.arrayContaining([1, 2]));
    expect(groups[0].fileIds).not.toContain(3);
  });

  it('ignores isolated fingerprints with no match', async () => {
    const entries: FingerprintEntry[] = [
      { fileId: 1, fingerprint: '0000000000000000' },
      { fileId: 2, fingerprint: 'ffffffffffffffff' },
    ];
    expect(await groupPerceptual(entries, 10)).toHaveLength(0);
  });

  it('includes similarity score below 100', async () => {
    const entries: FingerprintEntry[] = [
      { fileId: 1, fingerprint: '0000000000000000' },
      { fileId: 2, fingerprint: '0000000000000003' }, // 2-bit diff
    ];
    const groups = await groupPerceptual(entries, 10);
    expect(groups[0].similarityScore).toBeLessThan(100);
    expect(groups[0].similarityScore).toBeGreaterThan(90);
  });

  it('handles empty input', async () => {
    expect(await groupPerceptual([], 10)).toHaveLength(0);
  });

  it('respects the threshold — entries at exactly threshold are included', async () => {
    // Create two hashes with exactly 10 bits different
    const a = '0000000000000000';
    const b = '00000000000003ff'; // bits 0–9 set = 10 bits
    const entries: FingerprintEntry[] = [
      { fileId: 1, fingerprint: a },
      { fileId: 2, fingerprint: b },
    ];
    expect(await groupPerceptual(entries, 10)).toHaveLength(1);
    expect(await groupPerceptual(entries, 9)).toHaveLength(0); // just outside threshold
  });

  it('throws when fingerprint lengths differ', async () => {
    const entries: FingerprintEntry[] = [
      { fileId: 1, fingerprint: '0000000000000000' },       // 16 chars
      { fileId: 2, fingerprint: '00000000000000000000000000000000' }, // 32 chars
    ];
    await expect(groupPerceptual(entries, 10)).rejects.toThrow('fingerprint length mismatch');
  });

  it('complete-linkage: does not chain A→B→C when A and C exceed threshold', async () => {
    // A-B = 5 bits (within threshold 5)
    // B-C = 3 bits (within threshold 5)
    // A-C = 6 bits (over threshold 5)
    // Single-linkage would put all three in one group if B is the pivot.
    // Complete-linkage must reject C when adding it to cluster [A,B] because A-C > threshold.
    const entries: FingerprintEntry[] = [
      { fileId: 1, fingerprint: '0000000000000000' }, // A
      { fileId: 2, fingerprint: '00000000000000f8' }, // B — 5 bits from A (0xF8 = 1111 1000)
      { fileId: 3, fingerprint: '000000000000007e' }, // C — 3 bits from B (0x86 diff), 6 bits from A
    ];
    const groups = await groupPerceptual(entries, 5);
    expect(groups).toHaveLength(1);
    expect(groups[0].fileIds).toHaveLength(2);
    // A and C must never be in the same group
    const groupWithA = groups.find((g) => g.fileIds.includes(1));
    const groupWithC = groups.find((g) => g.fileIds.includes(3));
    expect(groupWithA).not.toBe(groupWithC);
  });

  it('complete-linkage: all three in same group when all pairwise distances are within threshold', async () => {
    const entries: FingerprintEntry[] = [
      { fileId: 1, fingerprint: '0000000000000000' }, // A
      { fileId: 2, fingerprint: '0000000000000001' }, // B — 1 bit from A
      { fileId: 3, fingerprint: '0000000000000003' }, // C — 1 bit from B, 2 bits from A
    ];
    // All pairwise distances ≤ 2, so complete-linkage puts them all together
    const groups = await groupPerceptual(entries, 2);
    expect(groups).toHaveLength(1);
    expect(groups[0].fileIds).toHaveLength(3);
  });
});

describe('groupPerceptual with an index', () => {
  /** Seeded random fingerprints, with families of near-copies (a few flipped bits each). */
  const library = (bits: number, families: number, perFamily: number, loners: number, maxFlips: number) => {
    // mulberry32: a simple LCG repeats too soon and would make most 'random' entries equal.
    let seed = 42;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    const words = () => Array.from({ length: bits / 32 }, () => Math.floor(rand() * 2 ** 32) >>> 0);
    const hex = (w: number[]) => w.map((x) => x.toString(16).padStart(8, '0')).join('');
    const entries: FingerprintEntry[] = [];
    let id = 1;
    for (let f = 0; f < families; f++) {
      const base = words();
      for (let k = 0; k < perFamily; k++) {
        const copy = [...base];
        const flips = Math.floor(rand() * (maxFlips + 1));
        for (let b = 0; b < flips; b++) {
          const bit = Math.floor(rand() * bits);
          copy[bit >> 5] = (copy[bit >> 5] ^ (1 << (bit & 31))) >>> 0;
        }
        entries.push({ fileId: id++, fingerprint: hex(copy) });
      }
    }
    for (let l = 0; l < loners; l++) entries.push({ fileId: id++, fingerprint: hex(words()) });
    // Shuffle, so families are spread through the list.
    for (let i = entries.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [entries[i], entries[j]] = [entries[j], entries[i]];
    }
    return entries;
  };

  for (const [bits, threshold] of [[64, 10], [256, 10], [64, 20], [7680, 500]] as const) {
    it(`gives exactly the all-pairs result (${bits}-bit, threshold ${threshold})`, async () => {
      const entries = library(bits, 40, 4, bits > 1000 ? 100 : 600, Math.ceil(threshold * 0.8));
      const expected = await groupPerceptualAllPairs(entries, threshold);
      // The planted families are found (some may split where copies drift apart). Random
      // loners stay out, except at a loose 64-bit threshold where chance matches are common.
      expect(expected.length).toBeGreaterThanOrEqual(35);
      if (!(bits === 64 && threshold > 10)) expect(expected.flatMap((g) => g.fileIds).length).toBeLessThanOrEqual(160);
      expect(await groupPerceptual(entries, threshold)).toEqual(expected);
    });
  }
});
