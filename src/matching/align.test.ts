import { it, expect, describe } from 'vitest';
import { alignPair, unionLength, VIDEO_ALIGN, AUDIO_ALIGN, SEMANTIC_ALIGN } from './align.js';
import { SAMPLE_SKIP, type Sequence } from '../types.js';
import { randomVideo, cutVideo, randomAudio, cutAudio, joinSequences, AUDIO_STEP } from './testSequences.js';

const film = randomVideo(300, 1); // 600 s, a sample every 2 s

describe('video alignment', () => {
  it('locates a jittered, noisy clip and covers all of it', () => {
    const clip = cutVideo(film, { from: 100, to: 130, noise: 2, jitterMs: 500 });
    const r = alignPair(film, clip, [199_000], false, VIDEO_ALIGN)!;
    expect(Math.abs(r.offsetMs - 200_000)).toBeLessThanOrEqual(500);
    expect(r.segments).toHaveLength(1);
    const [s] = r.segments;
    expect(s.bStart).toBe(0);
    expect(s.bEnd).toBeGreaterThanOrEqual(clip.durationMs - 500);
    expect(Math.abs(s.aStart - 200_000)).toBeLessThanOrEqual(500);
  });

  it('matches a mirrored copy only when told it is mirrored', () => {
    const flipped = cutVideo(film, { from: 0, to: 300, mirror: true });
    expect(alignPair(film, flipped, [0], true, VIDEO_ALIGN)!.segments[0].bEnd).toBeGreaterThan(590_000);
    expect(alignPair(film, flipped, [0], false, VIDEO_ALIGN)).toBeUndefined();
  });

  it('rejects unrelated video', () => {
    expect(alignPair(film, randomVideo(300, 2), [0, 50_000], false, VIDEO_ALIGN)).toBeUndefined();
  });

  it('splits around a replaced middle section that keeps the timing', () => {
    const edited = joinSequences([
      cutVideo(film, { from: 0, to: 50 }),
      randomVideo(40, 77),
      cutVideo(film, { from: 90, to: 150 }),
    ]);
    const r = alignPair(film, edited, [0], false, VIDEO_ALIGN)!;
    expect(r.segments.map((s) => [s.bStart, s.bEnd])).toEqual([[0, 100_000], [180_000, 300_000]]);
  });

  it('collects segments from a second offset when one file reuses two parts', () => {
    const reuse = joinSequences([cutVideo(film, { from: 20, to: 60 }), cutVideo(film, { from: 200, to: 240 })]);
    const r = alignPair(film, reuse, [40_000, 320_000], false, VIDEO_ALIGN)!;
    expect(r.segments.map((s) => [s.bStart, s.aStart])).toEqual([[0, 40_000], [80_000, 400_000]]);
  });
});

describe('gaps inside a match', () => {
  const copy = () => cutVideo(film, { from: 0, to: 300 });
  const markSkip = (seq: Sequence, fromMs: number, toMs: number) => {
    seq.times.forEach((t, i) => { if (t >= fromMs && t < toMs) seq.flags[i] |= SAMPLE_SKIP; });
  };
  const spans = (A: Sequence, B: Sequence) => alignPair(A, B, [0], false, VIDEO_ALIGN)!.segments.map((s) => [s.bStart, s.bEnd]);

  it('bridges a long blank stretch both copies share', () => {
    const [a, b] = [copy(), copy()];
    markSkip(a, 100_000, 160_000);
    markSkip(b, 100_000, 160_000);
    expect(spans(a, b)).toEqual([[0, 600_000]]);
  });

  it('splits where one file has content the other cannot confirm', () => {
    const a = copy();
    markSkip(a, 100_000, 160_000);
    expect(spans(a, copy())).toEqual([[0, 100_000], [160_000, 600_000]]);
  });

  it('bridges the spacing of a sparsely sampled copy', () => {
    // One sample every 16 s, like a re-encode with a long keyframe interval.
    const sparse = copy();
    const keep = [...sparse.times.keys()].filter((i) => i % 8 === 0);
    const B: Sequence = {
      ...sparse,
      times: Uint32Array.from(keep, (i) => sparse.times[i]),
      flags: Uint8Array.from(keep, (i) => sparse.flags[i]),
      hashes: Uint32Array.from(keep.flatMap((i) => [...sparse.hashes.subarray(i * 4, i * 4 + 4)])),
    };
    const [seg] = alignPair(film, B, [0], false, VIDEO_ALIGN)!.segments;
    expect(seg.bStart).toBe(0);
    expect(seg.bEnd).toBeGreaterThanOrEqual(590_000);
  });
});

describe('semantic alignment', () => {
  // Look-alike footage: every sample is a few bits from one base hash (the same room,
  // the same kind of scene), so any offset matches about as well as any other.
  const lookAlike = (samples: number, seed: number): Sequence => {
    const s = randomVideo(samples, seed, 5000);
    for (let i = 1; i < samples; i++) {
      s.hashes[i * 4] = s.hashes[0] ^ (1 << (i % 7));
      s.hashes[i * 4 + 1] = s.hashes[1] ^ (1 << (i % 5));
    }
    return s;
  };

  it('accepts a copy whose scenes change over time', () => {
    const a = randomVideo(60, 31, 5000);
    const b = cutVideo(a, { from: 0, to: 60, noise: 3 });
    expect(alignPair(a, b, [0], false, SEMANTIC_ALIGN)?.segments[0].bEnd).toBeGreaterThan(290_000);
  });

  it('rejects look-alike footage that matches at every offset', () => {
    const a = lookAlike(60, 41);
    const b = cutVideo(a, { from: 0, to: 60, noise: 1 });
    expect(alignPair(a, b, [0], false, SEMANTIC_ALIGN)).toBeUndefined();
    expect(alignPair(a, b, [0], false, { ...SEMANTIC_ALIGN, offsetContrast: 0 })).toBeDefined();
  });

  it('needs several matching samples, not one or two', () => {
    const a = randomVideo(60, 51, 5000);
    const twoSamples = cutVideo(a, { from: 10, to: 12 });
    expect(alignPair(a, twoSamples, [50_000], false, SEMANTIC_ALIGN)).toBeUndefined();
    expect(alignPair(a, cutVideo(a, { from: 10, to: 16 }), [50_000], false, SEMANTIC_ALIGN)).toBeDefined();
  });
});

describe('audio alignment', () => {
  const song = randomAudio(5000, 3);

  it('finds a clip with noisy values', () => {
    const clip = cutAudio(song, 2000, 2500, 4, 0.6);
    const r = alignPair(song, clip, [2000 * AUDIO_STEP + 600], false, AUDIO_ALIGN)!;
    expect(r.offsetMs).toBe(2000 * AUDIO_STEP);
    expect(r.segments).toHaveLength(1);
    expect(unionLength(r.segments.map((s) => [s.bStart, s.bEnd]))).toBeGreaterThan(0.95 * clip.durationMs);
  });

  it('rejects unrelated audio', () => {
    expect(alignPair(song, randomAudio(1000, 9), [0], false, AUDIO_ALIGN)).toBeUndefined();
  });
});

describe('unionLength', () => {
  it('merges overlapping intervals', () => {
    expect(unionLength([[0, 10], [5, 20], [30, 40], [35, 36]])).toBe(30);
    expect(unionLength([])).toBe(0);
  });
});

describe('audio tail', () => {
  it("covers the seconds after a file's last Chromaprint value", () => {
    const song = randomAudio(2000, 11);
    const clip = cutAudio(song, 500, 600);
    // The real file runs 2.1 s past its last value, as fpcalc output does.
    clip.durationMs = 100 * AUDIO_STEP + 2100;
    const r = alignPair(song, clip, [500 * AUDIO_STEP], false, AUDIO_ALIGN)!;
    expect(r.segments.at(-1)!.bEnd).toBe(clip.durationMs);
  });
});
