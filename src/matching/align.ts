/**
 * Verifies a candidate pair and measures exactly which stretches of time match.
 *
 * Works along B's timeline. For each usable sample of B, decide whether it is *comparable*
 * (A has content at that time under the offset) and whether it *matches*. Matching samples
 * close together form segments; a few non-matching samples inside a segment are tolerated
 * (a dropped frame, a burned-in subtitle), more than that end it.
 *
 * - Video: A's samples rarely sit at the same instants as B's (keyframes fall at different
 *   places in different encodes), so a B sample is compared with every A sample within
 *   ±windowMs of the aligned time and matches if the closest is within maxDistance bits.
 * - Audio: both are sampled on the same fixed grid, so samples pair up one to one; matching
 *   uses the bit error rate over a short sliding window, since single values are noisy.
 *
 * The candidate's offsets come from coarse buckets; each is refined by trying nearby offsets.
 */
import type { Sequence, MatchedSegment } from '../types.js';
import { SAMPLE_SKIP } from '../types.js';
import { hamming64, popcount32 } from '../media/frameHash.js';

export type AlignConfig = {
  /** Video/semantic: largest hash distance counted as a match. */
  maxDistance: number;
  /** Video/semantic: A samples within ± this of the aligned time are compared. */
  windowMs: number;
  /** Offsets tried around each candidate offset: ±refineMs in refineStepMs steps. */
  refineMs: number;
  refineStepMs: number;
  /**
   * Matched samples further apart than this start a new segment. Raised per pair to
   * `gapSpacingFactor` × the sparser file's mean sample spacing, since keyframe-sampled
   * files can have only one sample every 10 s or so.
   */
  maxGapMs: number;
  gapSpacingFactor: number;
  /** Comparable samples in a row that may fail to match inside a segment. */
  maxMissRun: number;
  /** Matched samples a segment needs to count. */
  minSegmentSamples: number;
  /** Matched samples a whole pair needs (at its best offset) to count. */
  minPairSamples: number;
  /** A segment's end is extended to cover its last sample, by at most this much. */
  maxTailMs: number;
  /** Audio: bit error rate under which a window matches. Unrelated audio sits near 0.5. */
  maxBitErrorRate: number;
  /** Audio: window (samples) for the bit error rate. */
  berWindow: number;
  /**
   * Offset specificity (0 = off). A real copy matches far better at its own offset than
   * shifted by tens of seconds; look-alike footage (the same room, the same kind of
   * imagery) matches about as well at any offset. With this set, an offset is rejected
   * when some shift in `contrastShiftsMs` matches more than this fraction of its samples.
   */
  offsetContrast: number;
  contrastShiftsMs: number[];
};

export const VIDEO_ALIGN: AlignConfig = {
  maxDistance: 14, windowMs: 1500, refineMs: 2000, refineStepMs: 250, maxGapMs: 12_000, gapSpacingFactor: 4,
  maxMissRun: 2, minSegmentSamples: 2, minPairSamples: 2, maxTailMs: 10_000, maxBitErrorRate: 0, berWindow: 0,
  offsetContrast: 0, contrastShiftsMs: [],
};

/**
 * CLIP hashes say "looks alike", which also holds for different footage of similar things,
 * so semantic matches must be specific to their offset (see `offsetContrast`).
 */
export const SEMANTIC_ALIGN: AlignConfig = {
  ...VIDEO_ALIGN, maxDistance: 9, windowMs: 3000, maxGapMs: 20_000,
  // Two similar-looking frames prove nothing; several of them in order do.
  minPairSamples: 4,
  offsetContrast: 0.5, contrastShiftsMs: [20_000, 45_000, 90_000],
};

export const AUDIO_ALIGN: AlignConfig = {
  maxDistance: 0, windowMs: 0, refineMs: 1500, refineStepMs: 0, maxGapMs: 3000, gapSpacingFactor: 0,
  // Each Chromaprint value summarises ~2 s of audio from its time onwards, so the last
  // value of a file accounts for its final seconds.
  maxMissRun: 24, minSegmentSamples: 24, minPairSamples: 24, maxTailMs: 2500, maxBitErrorRate: 0.35, berWindow: 16,
  offsetContrast: 0, contrastShiftsMs: [],
};

export type Alignment = {
  /** Dominant offset: A time = B time + offsetMs. */
  offsetMs: number;
  segments: MatchedSegment[];
  mirrored: boolean;
};

/** `score` = matched samples; `error` breaks ties between offsets that match equally many (lower is better). */
type Flags = { comparable: Uint8Array; matched: Uint8Array; score: number; error: number };

const better = (x: Flags, y: Flags) => x.score > y.score || (x.score === y.score && x.error < y.error);

const isSkip = (s: Sequence, i: number) => (s.flags[i] & SAMPLE_SKIP) !== 0;

const flagsVideo = (A: Sequence, B: Sequence, offset: number, mirrored: boolean, cfg: AlignConfig): Flags => {
  const nB = B.times.length;
  const comparable = new Uint8Array(nB);
  const matched = new Uint8Array(nB);
  const wA = A.wordsPerSample;
  const wB = B.wordsPerSample;
  const bw = mirrored ? 2 : 0;
  let lo = 0;
  let score = 0;
  let error = 0;
  for (let j = 0; j < nB; j++) {
    if (isSkip(B, j)) continue;
    const t = B.times[j] + offset;
    while (lo < A.times.length && A.times[lo] < t - cfg.windowMs) lo++;
    let best = 65;
    let bestDt = 0;
    for (let i = lo; i < A.times.length && A.times[i] <= t + cfg.windowMs; i++) {
      if (isSkip(A, i)) continue;
      const d = hamming64(A.hashes[i * wA], A.hashes[i * wA + 1], B.hashes[j * wB + bw], B.hashes[j * wB + bw + 1]);
      const dt = Math.abs(A.times[i] - t);
      if (d < best || (d === best && dt < bestDt)) [best, bestDt] = [d, dt];
    }
    if (best === 65) continue;
    comparable[j] = 1;
    if (best <= cfg.maxDistance) {
      matched[j] = 1;
      score++;
      // Hash distance first, then how far off in time the matching frame sits.
      error += best * 10_000 + bestDt;
    }
  }
  return { comparable, matched, score, error };
};

const flagsAudio = (A: Sequence, B: Sequence, shift: number, cfg: AlignConfig): Flags => {
  const nB = B.times.length;
  const comparable = new Uint8Array(nB);
  const matched = new Uint8Array(nB);
  const errors = new Float64Array(nB).fill(-1);
  for (let j = 0; j < nB; j++) {
    const i = j + shift;
    if (i < 0 || i >= A.hashes.length || isSkip(B, j) || isSkip(A, i)) continue;
    errors[j] = popcount32((A.hashes[i] ^ B.hashes[j]) >>> 0);
  }
  // Sliding window mean over comparable samples.
  const half = cfg.berWindow >> 1;
  let sum = 0;
  let count = 0;
  let score = 0;
  let error = 0;
  const add = (j: number, sign: number) => {
    if (j >= 0 && j < nB && errors[j] >= 0) {
      sum += sign * errors[j];
      count += sign;
    }
  };
  for (let j = -half; j < half; j++) add(j, 1);
  for (let j = 0; j < nB; j++) {
    add(j + half, 1);
    add(j - half - 1, -1);
    if (errors[j] < 0 || count < 4) continue;
    comparable[j] = 1;
    if (sum / (count * 32) < cfg.maxBitErrorRate) {
      matched[j] = 1;
      score++;
      error += errors[j];
    }
  }
  return { comparable, matched, score, error };
};

/** Mean time between samples (0 for fewer than two). */
export const meanSpacing = (s: Sequence): number => {
  const n = s.times.length;
  return n < 2 ? 0 : (s.times[n - 1] - s.times[0]) / (n - 1);
};

/** Turn per-sample flags into segments on B's timeline (A side = B + offset). */
export const segmentsFromFlags = (
  A: Sequence, B: Sequence, f: Flags, offset: number, cfg: AlignConfig,
): MatchedSegment[] => {
  const out: MatchedSegment[] = [];
  const maxGap = Math.max(cfg.maxGapMs, cfg.gapSpacingFactor * Math.max(meanSpacing(A), meanSpacing(B)));
  let first = -1;
  let last = -1;
  let count = 0;
  let missRun = 0;
  const close = () => {
    if (first >= 0 && count >= cfg.minSegmentSamples) {
      const nextT = last + 1 < B.times.length ? B.times[last + 1] : B.durationMs;
      const bStart = B.times[first];
      const bEnd = Math.min(B.durationMs || Infinity, B.times[last] + Math.min(cfg.maxTailMs, Math.max(0, nextT - B.times[last])));
      const aStart = Math.max(0, bStart + offset);
      const aEnd = Math.min(A.durationMs || Infinity, bEnd + offset);
      if (aEnd > aStart && bEnd > bStart) out.push({ aStart, aEnd, bStart: aStart - offset, bEnd: aEnd - offset });
    }
    first = -1;
    count = 0;
  };
  // Informative samples of B since the last match that could not be checked (A had nothing
  // usable nearby). A long gap made only of uninformative samples (black, flat frames) or of
  // no samples at all says nothing against the match, so it does not split the segment.
  let unverified = false;
  for (let j = 0; j < B.times.length; j++) {
    if (!f.comparable[j]) {
      if (!isSkip(B, j)) unverified = true;
      continue;
    }
    if (f.matched[j]) {
      if (first >= 0 && unverified && B.times[j] - B.times[last] > maxGap) close();
      unverified = false;
      if (first < 0) first = j;
      last = j;
      count++;
      missRun = 0;
    } else if (first >= 0 && ++missRun > cfg.maxMissRun) {
      close();
    }
  }
  close();
  return out;
};

const overlapLen = (s0: number, e0: number, s1: number, e1: number) => Math.max(0, Math.min(e0, e1) - Math.max(s0, s1));

/** Total length of the union of [start, end) intervals. */
export const unionLength = (intervals: Array<[number, number]>): number => {
  const sorted = intervals.filter(([s, e]) => e > s).sort((x, y) => x[0] - y[0]);
  let total = 0;
  let curS = -Infinity;
  let curE = -Infinity;
  for (const [s, e] of sorted) {
    if (s > curE) {
      if (curE > curS) total += curE - curS;
      [curS, curE] = [s, e];
    } else curE = Math.max(curE, e);
  }
  if (curE > curS) total += curE - curS;
  return total;
};

/**
 * Align B against A at the candidate offsets. Returns undefined when nothing verifies.
 * Each offset is refined independently; segments from weaker offsets are kept only where
 * they cover parts of B the stronger ones did not.
 */
export const alignPair = (
  A: Sequence, B: Sequence, offsets: number[], mirrored: boolean, cfg: AlignConfig,
): Alignment | undefined => {
  const audio = A.kind === 'audio';
  const step = audio && A.times.length > 1 ? A.times[1] - A.times[0] : 1;

  const tryOffset = (offset: number): { offset: number; flags: Flags } => {
    if (audio) {
      const shift = Math.round(offset / step);
      return { offset: shift * step, flags: flagsAudio(A, B, shift, cfg) };
    }
    return { offset, flags: flagsVideo(A, B, offset, mirrored, cfg) };
  };

  const specific = (offset: number, score: number) => cfg.contrastShiftsMs.every((shift) =>
    [offset - shift, offset + shift].every((o) => tryOffset(o).flags.score <= cfg.offsetContrast * score));

  const results: Array<{ offset: number; segments: MatchedSegment[]; score: number }> = [];
  for (const candidate of offsets) {
    let best = tryOffset(candidate);
    const stepMs = audio ? step : cfg.refineStepMs;
    for (let d = stepMs; d <= cfg.refineMs; d += stepMs) {
      for (const o of [candidate - d, candidate + d]) {
        const r = tryOffset(o);
        if (better(r.flags, best.flags)) best = r;
      }
    }
    if (best.flags.score < cfg.minPairSamples) continue;
    if (cfg.offsetContrast > 0 && !specific(best.offset, best.flags.score)) continue;
    const segments = segmentsFromFlags(A, B, best.flags, best.offset, cfg);
    if (segments.length) results.push({ offset: best.offset, segments, score: best.flags.score });
  }
  if (!results.length) return undefined;

  results.sort((x, y) => y.score - x.score);
  const segments: MatchedSegment[] = [...results[0].segments];
  for (const r of results.slice(1)) {
    for (const s of r.segments) {
      const covered = segments.reduce((acc, k) => acc + overlapLen(k.bStart, k.bEnd, s.bStart, s.bEnd), 0);
      if (covered < 0.5 * (s.bEnd - s.bStart)) segments.push(s);
    }
  }
  segments.sort((x, y) => x.bStart - y.bStart);
  return { offsetMs: results[0].offset, segments, mirrored };
};
