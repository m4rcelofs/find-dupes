import { hammingToSimilarity } from '../strategies/perceptualImage.js';
import { createYielder } from '../util/yielder.js';

// Convert a hex fingerprint to a Uint32Array once, so the O(n²) loop uses
// fast integer arithmetic instead of repeated BigInt string conversions.
const hexToUint32Array = (hex: string): Uint32Array => {
  const arr = new Uint32Array(hex.length / 8);
  for (let i = 0; i < arr.length; i++) {
    arr[i] = parseInt(hex.slice(i * 8, i * 8 + 8), 16);
  }
  return arr;
};

/** Set bits in a 32-bit word (SWAR popcount). */
const popcount = (x: number): number => {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24);
};

/**
 * Hamming distance, but stops counting once it passes `limit`: the result is exact when it
 * is ≤ `limit`, and only known to be > `limit` otherwise. Unrelated files make up nearly all
 * pairs and are told apart within the first few words.
 */
const hammingWithin = (a: Uint32Array, b: Uint32Array, limit: number): number => {
  let count = 0;
  for (let i = 0; i < a.length; i++) {
    count += popcount(a[i] ^ b[i]);
    if (count > limit) return count;
  }
  return count;
};

type FingerprintEntry = { fileId: number; fingerprint: string };

export type MatchCluster = {
  representativeFingerprint: string;
  similarityScore: number;
  fileIds: number[];
};

/**
 * Groups files with identical fingerprints. O(n) via Map.
 * Only emits groups with 2+ members — singletons are not duplicates.
 * Similarity score is always 100.
 */
export const groupExact = (entries: FingerprintEntry[]): MatchCluster[] => {
  const byFingerprint = new Map<string, number[]>();
  for (const { fileId, fingerprint } of entries) {
    const existing = byFingerprint.get(fingerprint) ?? [];
    existing.push(fileId);
    byFingerprint.set(fingerprint, existing);
  }

  const clusters: MatchCluster[] = [];
  for (const [fingerprint, fileIds] of byFingerprint) {
    if (fileIds.length >= 2) {
      clusters.push({ representativeFingerprint: fingerprint, similarityScore: 100, fileIds });
    }
  }
  return clusters;
};

/** Number of ways to choose k of n. */
const choose = (n: number, k: number): number => {
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
};

/** Every 16-bit mask with at most `radius` bits set. */
const masksWithin = (radius: number): number[] => {
  const out: number[] = [];
  for (let m = 0; m < 1 << 16; m++) if (popcount(m) <= radius) out.push(m);
  return out;
};

/** Most bucket probes per piece before the index stops being worth it. */
const MAX_PROBES = 5000;
/** Most 16-bit pieces (tables of 256 KiB each) before the index costs too much memory. */
const MAX_PIECES = 64;

/**
 * For each entry, the later entries (higher index) within `threshold`, ascending; null when
 * the index can't serve these fingerprints and every pair must be compared instead.
 *
 * Multi-index hashing: each fingerprint is cut into 16-bit pieces. Two fingerprints within
 * `threshold` bits of each other differ by at most ⌊threshold / pieces⌋ bits in at least one
 * piece (pigeonhole), so it suffices to look each piece up in its own table, probing every
 * value within that radius, and to check the full distance only for what turns up.
 */
const nearbyLater = async (
  words: Uint32Array[], bits: number, threshold: number, onProgress: (done: number, total: number) => void,
): Promise<number[][] | null> => {
  if (bits % 16 !== 0 || bits / 16 > MAX_PIECES) return null;
  const pieces = bits / 16;
  const radius = Math.floor(threshold / pieces);
  let probes = 0;
  for (let k = 0; k <= radius; k++) probes += choose(16, k);
  if (probes > MAX_PROBES) return null;
  const masks = masksWithin(radius);
  const n = words.length;
  const piece = (i: number, p: number) => (words[i][p >> 1] >>> (p & 1 ? 0 : 16)) & 0xffff;

  // One table per piece: bucket heads plus a next-pointer per entry (a linked list each).
  const heads = Array.from({ length: pieces }, () => new Int32Array(1 << 16).fill(-1));
  const next = Array.from({ length: pieces }, () => new Int32Array(n));
  for (let i = n - 1; i >= 0; i--) {
    for (let p = 0; p < pieces; p++) {
      const v = piece(i, p);
      next[p][i] = heads[p][v];
      heads[p][v] = i;
    }
  }

  const out: number[][] = [];
  const seenBy = new Int32Array(n).fill(-1);
  const pause = createYielder();
  for (let i = 0; i < n; i++) {
    const wait = pause();
    if (wait) {
      onProgress(i, n);
      await wait;
    }
    const found: number[] = [];
    for (let p = 0; p < pieces; p++) {
      const v = piece(i, p);
      for (const m of masks) {
        for (let j = heads[p][v ^ m]; j !== -1; j = next[p][j]) {
          if (j <= i || seenBy[j] === i) continue;
          seenBy[j] = i;
          if (hammingWithin(words[i], words[j], threshold) <= threshold) found.push(j);
        }
      }
    }
    out.push(found.sort((a, b) => a - b));
  }
  return out;
};

/**
 * Clusters files whose fingerprints are within `threshold` Hamming distance of each other.
 *
 * Algorithm — greedy complete-linkage:
 * 1. Iterate entries in order; skip already-assigned ones.
 * 2. Treat the current entry as a pivot; add any later unassigned entry that is within
 *    `threshold` Hamming distance of ALL current cluster members (not just the pivot).
 * 3. If the cluster has 2+ members, emit it and mark all members assigned.
 *
 * Complete-linkage prevents chaining: A≈B and B≈C does NOT put A and C in the same group
 * unless A≈C as well. Single-linkage would allow arbitrarily dissimilar files to end up
 * together via a chain of pairwise matches.
 *
 * Not a global optimum — a file close to two clusters goes to the first one encountered.
 *
 * Every member is within `threshold` of the pivot, so only the pivot's near neighbours need
 * checking; an index (see `nearbyLater`) finds them without comparing every pair, which for
 * a large library means seconds instead of hours. Fingerprints it can't index fall back to
 * comparing every pair. Both give the same clusters.
 *
 * Throws if fingerprint lengths are inconsistent — this indicates a strategy bug
 * (mixed hash sizes from different algorithm versions).
 *
 * Similarity score is derived from the minimum Hamming distance in the cluster (closest pair),
 * giving the most conservative figure for the group.
 *
 * Async so a large library doesn't freeze the event loop: it pauses briefly every 50 ms and
 * reports `onProgress(done, total)` as it goes.
 */
export const groupPerceptual = (
  entries: FingerprintEntry[],
  threshold: number,
  onProgress: (done: number, total: number) => void = () => {},
): Promise<MatchCluster[]> => cluster(entries, threshold, onProgress, true);

/** `groupPerceptual` comparing every pair, without the index. The reference it must match. */
export const groupPerceptualAllPairs = (
  entries: FingerprintEntry[],
  threshold: number,
  onProgress: (done: number, total: number) => void = () => {},
): Promise<MatchCluster[]> => cluster(entries, threshold, onProgress, false);

const cluster = async (
  entries: FingerprintEntry[],
  threshold: number,
  onProgress: (done: number, total: number) => void,
  useIndex: boolean,
): Promise<MatchCluster[]> => {
  if (entries.length === 0) return [];

  // Validate all fingerprints have the same length to avoid comparing mismatched hashes
  const expectedLen = entries[0].fingerprint.length;
  const mismatch = entries.find((e) => e.fingerprint.length !== expectedLen);
  if (mismatch) {
    throw new Error(
      `groupPerceptual: fingerprint length mismatch — expected ${expectedLen}, got ${mismatch.fingerprint.length} for fileId ${mismatch.fileId}`,
    );
  }

  // Pre-convert all fingerprints once — avoids repeated string conversions in the loops.
  const words = entries.map((e) => hexToUint32Array(e.fingerprint));
  // Each hex char = 4 bits: 64-bit image, 256-bit video, 7680-bit audio.
  const bits = expectedLen * 4;
  const n = entries.length;

  // With the index, its first pass reports the first half of the progress.
  const neighbours = useIndex
    ? await nearbyLater(words, bits, threshold, (done, total) => onProgress(Math.floor(done / 2), total))
    : null;
  const candidatesOf = (i: number): Iterable<number> => {
    if (neighbours) return neighbours[i];
    return (function* () { for (let j = i + 1; j < n; j++) yield j; })();
  };

  const assigned = new Uint8Array(n);
  const clusters: MatchCluster[] = [];
  const pause = createYielder();
  for (let i = 0; i < n; i++) {
    const wait = pause();
    if (wait) {
      onProgress(neighbours ? Math.floor((n + i) / 2) : i, n);
      await wait;
    }
    if (assigned[i]) continue;

    const members: number[] = [i];
    let minDistance = Infinity;

    for (const j of candidatesOf(i)) {
      if (assigned[j]) continue;

      // Complete-linkage: j must be within threshold of every current cluster member.
      let qualifies = true;
      let maxDistToCluster = 0;
      for (const ci of members) {
        const dist = hammingWithin(words[ci], words[j], threshold);
        if (dist > threshold) { qualifies = false; break; }
        if (dist > maxDistToCluster) maxDistToCluster = dist;
      }

      if (qualifies) {
        members.push(j);
        assigned[j] = 1;
        if (maxDistToCluster < minDistance) minDistance = maxDistToCluster;
      }
    }

    if (members.length >= 2) {
      assigned[i] = 1;
      clusters.push({
        representativeFingerprint: entries[i].fingerprint,
        similarityScore: hammingToSimilarity(minDistance === Infinity ? 0 : minDistance, bits),
        fileIds: members.map((m) => entries[m].fileId),
      });
    }
  }

  return clusters;
};
