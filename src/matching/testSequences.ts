/** Synthetic sequences for matcher tests. */
import type { Sequence } from '../types.js';

export const prng = (seed: number) => {
  let s = seed >>> 0 || 1;
  return () => (s = (Math.imul(s ^ (s >>> 15), 2246822519) + 0x9e3779b9) >>> 0);
};

/** Flip `bits` random bits of a 32-bit word. */
export const flipBits = (w: number, bits: number, rnd: () => number): number => {
  for (let i = 0; i < bits; i++) w ^= 1 << (rnd() % 32);
  return w >>> 0;
};

/** A video sequence with random 64-bit hashes, one sample every `stepMs`. Mirrored words are random too. */
export const randomVideo = (samples: number, seed: number, stepMs = 2000): Sequence => {
  const rnd = prng(seed);
  const hashes = new Uint32Array(samples * 4);
  for (let i = 0; i < hashes.length; i++) hashes[i] = rnd();
  return {
    kind: 'video', wordsPerSample: 4, durationMs: samples * stepMs,
    times: Uint32Array.from({ length: samples }, (_, i) => i * stepMs),
    hashes, flags: new Uint8Array(samples),
  };
};

type CutOptions = {
  from: number;
  to: number;
  /** Shift added to times in the copy, e.g. a different intro length. */
  shiftMs?: number;
  /** Bits flipped per 32-bit word (re-encoding noise). */
  noise?: number;
  /** Swap normal and mirrored hashes, as a horizontally flipped copy would. */
  mirror?: boolean;
  /** Jitter sample times by up to ± this many ms (different keyframe positions). */
  jitterMs?: number;
  seed?: number;
};

/** Samples [from, to) of `src`, re-timed to start at `shiftMs`, with optional noise and mirroring. */
export const cutVideo = (src: Sequence, o: CutOptions): Sequence => {
  const rnd = prng(o.seed ?? 99);
  const n = o.to - o.from;
  const hashes = new Uint32Array(n * 4);
  const times = new Uint32Array(n);
  const t0 = src.times[o.from];
  for (let i = 0; i < n; i++) {
    const s = (o.from + i) * 4;
    const words = o.mirror
      ? [src.hashes[s + 2], src.hashes[s + 3], src.hashes[s], src.hashes[s + 1]]
      : [src.hashes[s], src.hashes[s + 1], src.hashes[s + 2], src.hashes[s + 3]];
    words.forEach((w, k) => (hashes[i * 4 + k] = flipBits(w, o.noise ?? 0, rnd)));
    const jitter = o.jitterMs ? (rnd() % (2 * o.jitterMs)) - o.jitterMs : 0;
    times[i] = Math.max(0, src.times[o.from + i] - t0 + (o.shiftMs ?? 0) + (i ? jitter : 0));
  }
  return { kind: 'video', wordsPerSample: 4, durationMs: n ? times[n - 1] + 2000 : 0, times, hashes, flags: new Uint8Array(n) };
};

export const AUDIO_STEP = 124;

export const randomAudio = (samples: number, seed: number): Sequence => {
  const rnd = prng(seed);
  return {
    kind: 'audio', wordsPerSample: 1, durationMs: samples * AUDIO_STEP,
    times: Uint32Array.from({ length: samples }, (_, i) => i * AUDIO_STEP),
    hashes: Uint32Array.from({ length: samples }, () => rnd()),
    flags: new Uint8Array(samples),
  };
};

/** Audio samples [from, to), with `noisyFraction` of values given `noise` bit flips. */
export const cutAudio = (src: Sequence, from: number, to: number, noise = 0, noisyFraction = 0, seed = 5): Sequence => {
  const rnd = prng(seed);
  const n = to - from;
  return {
    kind: 'audio', wordsPerSample: 1, durationMs: n * AUDIO_STEP,
    times: Uint32Array.from({ length: n }, (_, i) => i * AUDIO_STEP),
    hashes: Uint32Array.from({ length: n }, (_, i) =>
      (rnd() % 1000) / 1000 < noisyFraction ? flipBits(src.hashes[from + i], noise, rnd) : src.hashes[from + i]),
    flags: new Uint8Array(n),
  };
};

/** Concatenate sequences of the same kind end to end. */
export const joinSequences = (parts: Sequence[]): Sequence => {
  let offset = 0;
  const times: number[] = [];
  const hashes: number[] = [];
  const flags: number[] = [];
  for (const p of parts) {
    p.times.forEach((t) => times.push(t + offset));
    hashes.push(...p.hashes);
    flags.push(...p.flags);
    offset += p.durationMs;
  }
  return { ...parts[0], times: Uint32Array.from(times), hashes: Uint32Array.from(hashes), flags: Uint8Array.from(flags), durationMs: offset };
};
