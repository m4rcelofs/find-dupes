/**
 * Candidate generation for sequence matching: which pairs of files share content, and at
 * which time offset. Runs in roughly O(samples), never comparing every file with every other.
 *
 * Every usable sample becomes an index entry (file, time, hash). For each hash table the
 * entries are sorted by a key derived from the hash, so entries with equal keys sit next to
 * each other in "runs". Two entries in a run from different files are a vote that the files
 * line up at offset = timeA − timeB. True matches pile hundreds of votes onto one offset;
 * chance collisions scatter single votes over millions of (pair, offset) cells.
 *
 * Votes are counted twice. Pass 1 adds them to a fixed-size table of saturating counters
 * indexed by a hash of (pair, orientation, offset bucket): memory stays bounded no matter
 * how many chance collisions there are. Pass 2 repeats the work but keeps a real tally only
 * for cells whose counter reached 2, which is a tiny fraction.
 *
 * Keys:
 * - video/semantic: locality-sensitive hashing on 64-bit hashes. Each table samples a fixed
 *   random subset of bit positions; two hashes a few bits apart agree on all sampled bits of
 *   at least one table with high probability. Lookup tables gather the bits a byte at a time.
 * - audio: the same bit sampling over the 32-bit Chromaprint value. Exact values are not
 *   enough: a clip cut at an arbitrary point sits a fraction of a Chromaprint frame off the
 *   original's grid, and then only ~10% of its values survive exactly while most are within
 *   a few bits. To keep the index small, only values with a few fixed bits all zero are
 *   indexed (a 1-in-N subsample chosen by content, so two copies keep the same samples), and
 *   the tables sample the remaining bits.
 *
 * Mirrored copies: video entries come in two orientations, the frame's hash (tag 0) and its
 * mirror image's hash (tag 1). Tag 0 ↔ tag 0 votes for a normal match, tag 0 ↔ tag 1 for a
 * mirrored one; tag 1 ↔ tag 1 would only repeat the normal match, so it is skipped.
 */
import type { Sequence } from '../types.js';
import { SAMPLE_SKIP } from '../types.js';
import { radixOrder } from './radix.js';
import { createYielder } from '../util/yielder.js';

export type IndexConfig = {
  /** Hash tables (key functions). */
  tables: number;
  /** Bits sampled per table. */
  bitsPerKey: number;
  /** Audio: index one value in `subsample` (a power of two), chosen by fixed bits being zero. */
  subsample: number;
  /** Offset bucket width (ms). */
  bucketMs: number;
  /** Runs longer than this are generic content (black, logos, silence); skipped. */
  maxRun: number;
  /** Runs spanning more files than this are skipped for the same reason. */
  maxRunFiles: number;
  /** Fewest votes (summed over adjacent buckets) for a candidate. Scaled down for short files. */
  minVotes: number;
  /** For short files: votes needed = max(2, min(minVotes, ceil(fraction × entries of the shorter file))). */
  minVoteFraction: number;
  /** Index mirrored hashes too (video only). */
  mirror: boolean;
  /** Most candidates kept per file, best-voted first. */
  maxCandidatesPerFile: number;
};

export const VIDEO_INDEX: IndexConfig = {
  tables: 6, bitsPerKey: 26, subsample: 1, bucketMs: 1000, maxRun: 200, maxRunFiles: 50,
  minVotes: 8, minVoteFraction: 0.25, mirror: true, maxCandidatesPerFile: 50,
};

export const AUDIO_INDEX: IndexConfig = {
  tables: 4, bitsPerKey: 26, subsample: 8, bucketMs: 1000, maxRun: 200, maxRunFiles: 50,
  minVotes: 6, minVoteFraction: 0.25, mirror: false, maxCandidatesPerFile: 50,
};

export const SEMANTIC_INDEX: IndexConfig = {
  tables: 6, bitsPerKey: 22, subsample: 1, bucketMs: 2000, maxRun: 200, maxRunFiles: 50,
  minVotes: 6, minVoteFraction: 0.25, mirror: false, maxCandidatesPerFile: 50,
};

export type Candidate = {
  /** File ids; `a` < `b`. */
  a: number;
  b: number;
  mirrored: boolean;
  /** Offsets (ms) where A's time = B's time + offset, strongest first. */
  offsets: number[];
  votes: number;
};

/** Growable typed array. */
class U32 {
  data = new Uint32Array(1024);
  length = 0;
  push(v: number) {
    if (this.length === this.data.length) {
      const next = new Uint32Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    this.data[this.length++] = v;
  }
  view() {
    return this.data.subarray(0, this.length);
  }
}

const mix32 = (x: number): number => {
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
};

const seededRandom = (seed: number) => () => (seed = mix32(seed + 0x9e3779b9)) / 2 ** 32;

const shuffled = (xs: number[], rand: () => number): number[] => {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};

/** Audio: the bits that must be zero for a value to be indexed (log2(subsample) of them). */
const audioSubsampleBits = (subsample: number): number[] =>
  shuffled(Array.from({ length: 32 }, (_, i) => i), seededRandom(0xa0d10)).slice(0, Math.round(Math.log2(Math.max(1, subsample))));

/**
 * Fixed-seed bit positions per table, and byte lookup tables that gather them. Positions
 * 0–31 are the lo word, 32–63 the hi word; `pool` limits which positions may be chosen.
 */
const buildBitTables = (tables: number, bits: number, pool: number[] = Array.from({ length: 64 }, (_, i) => i)): Uint32Array[] => {
  const rand = seededRandom(0x5eed);
  const luts: Uint32Array[] = [];
  for (let t = 0; t < tables; t++) {
    const chosen = shuffled(pool, rand).slice(0, Math.min(bits, pool.length));
    // lut[k * 256 + v]: key bits contributed by byte k (0 = lowest byte of lo word) with value v.
    const lut = new Uint32Array(8 * 256);
    chosen.forEach((pos, keyBit) => {
      const k = pos >> 3;
      const bit = pos & 7;
      for (let v = 0; v < 256; v++) if (v & (1 << bit)) lut[k * 256 + v] |= 1 << keyBit;
    });
    luts.push(lut);
  }
  return luts;
};

/** Collects index entries from sequences, then finds candidate pairs. */
export class SequenceIndex {
  private fileIds: number[] = [];
  private entryCounts: number[] = [];
  private entryFile = new U32(); // fileIdx << 1 | tag
  private entryTime = new U32();
  private entryHi = new U32();
  private entryLo = new U32();

  private readonly audioMask: number;
  private readonly audioPool: number[];

  constructor(private readonly cfg: IndexConfig, private readonly kind: Sequence['kind']) {
    const zeroBits = audioSubsampleBits(cfg.subsample);
    this.audioMask = zeroBits.reduce((m, b) => (m | (1 << b)) >>> 0, 0);
    this.audioPool = Array.from({ length: 32 }, (_, i) => i).filter((b) => !zeroBits.includes(b));
  }

  get files(): number {
    return this.fileIds.length;
  }

  get entries(): number {
    return this.entryFile.length;
  }

  add(fileId: number, seq: Sequence): void {
    const fileIdx = this.fileIds.length;
    this.fileIds.push(fileId);
    let count = 0;
    const w = seq.wordsPerSample;
    for (let i = 0; i < seq.times.length; i++) {
      if (seq.flags[i] & SAMPLE_SKIP) continue;
      if (this.kind === 'audio') {
        const v = seq.hashes[i];
        if ((v & this.audioMask) !== 0) continue;
        this.push(fileIdx, 0, seq.times[i], 0, v);
        count++;
      } else {
        this.push(fileIdx, 0, seq.times[i], seq.hashes[i * w], seq.hashes[i * w + 1]);
        count++;
        if (this.cfg.mirror && w >= 4) this.push(fileIdx, 1, seq.times[i], seq.hashes[i * w + 2], seq.hashes[i * w + 3]);
      }
    }
    this.entryCounts.push(count);
  }

  private push(fileIdx: number, tag: number, time: number, hi: number, lo: number) {
    this.entryFile.push((fileIdx << 1) | tag);
    this.entryTime.push(time);
    this.entryHi.push(hi);
    this.entryLo.push(lo);
  }

  private keysFor(table: number, luts: Uint32Array[], out: Uint32Array): void {
    const hi = this.entryHi.view();
    const lo = this.entryLo.view();
    const lut = luts[table];
    for (let i = 0; i < out.length; i++) {
      const l = lo[i];
      const h = hi[i];
      out[i] = (lut[l & 255] | lut[256 + ((l >>> 8) & 255)] | lut[512 + ((l >>> 16) & 255)] | lut[768 + (l >>> 24)]
        | lut[1024 + (h & 255)] | lut[1280 + ((h >>> 8) & 255)] | lut[1536 + ((h >>> 16) & 255)] | lut[1792 + (h >>> 24)]) >>> 0;
    }
  }

  /**
   * Calls `vote(fileIdxA, fileIdxB, mirrored, bucket)` for every cross-file pair in every
   * usable run. Pauses every 50 ms so a big library doesn't freeze the event loop.
   */
  private async forEachVote(vote: (fa: number, fb: number, orient: number, bucket: number) => void): Promise<void> {
    const pause = createYielder();
    const n = this.entries;
    const files = this.entryFile.view();
    const times = this.entryTime.view();
    const tables = this.cfg.tables;
    const luts = buildBitTables(tables, this.cfg.bitsPerKey, this.kind === 'audio' ? this.audioPool : undefined);
    const keys = new Uint32Array(n);
    const runFiles = new Set<number>();

    for (let t = 0; t < tables; t++) {
      this.keysFor(t, luts, keys);
      const order = radixOrder(keys);
      let s = 0;
      while (s < n) {
        const p = pause();
        if (p) await p;
        const k = keys[order[s]];
        let e = s + 1;
        while (e < n && keys[order[e]] === k) e++;
        const len = e - s;
        if (len >= 2 && len <= this.cfg.maxRun) {
          let ok = true;
          if (len > this.cfg.maxRunFiles) {
            runFiles.clear();
            for (let i = s; i < e; i++) runFiles.add(files[order[i]] >>> 1);
            ok = runFiles.size <= this.cfg.maxRunFiles;
          }
          if (ok) {
            for (let x = s; x < e; x++) {
              const ex = order[x];
              const fx = files[ex] >>> 1;
              const tx = files[ex] & 1;
              for (let y = x + 1; y < e; y++) {
                const ey = order[y];
                const fy = files[ey] >>> 1;
                if (fx === fy) continue;
                const ty = files[ey] & 1;
                if (tx & ty) continue;
                // Orient so A is the lower file index; offset = time in A − time in B.
                const [fa, fb, ta, tb] = fx < fy ? [fx, fy, times[ex], times[ey]] : [fy, fx, times[ey], times[ex]];
                vote(fa, fb, tx ^ ty, Math.round((ta - tb) / this.cfg.bucketMs));
              }
            }
          }
        }
        s = e;
      }
    }
  }

  /** Candidate pairs with their dominant offsets. */
  async candidates(): Promise<Candidate[]> {
    const F = this.fileIds.length;
    if (F < 2) return [];

    // Pass 1: saturating counters in a fixed 64 MiB table.
    const COUNTER_BITS = 26;
    const counters = new Uint8Array(1 << COUNTER_BITS);
    const mask = (1 << COUNTER_BITS) - 1;
    const cell = (fa: number, fb: number, o: number, bucket: number) =>
      mix32(mix32(fa * 0x9e3779b1 + fb) ^ (bucket * 2 + o)) & mask;
    await this.forEachVote((fa, fb, o, bucket) => {
      const c = cell(fa, fb, o, bucket);
      if (counters[c] < 255) counters[c]++;
    });

    // Pass 2: exact tallies for cells that saw at least two votes.
    const OFFSET_SPAN = 1 << 16;
    const tallies = new Map<number, number>();
    await this.forEachVote((fa, fb, o, bucket) => {
      if (counters[cell(fa, fb, o, bucket)] < 2) return;
      const b = Math.max(0, Math.min(OFFSET_SPAN - 1, bucket + OFFSET_SPAN / 2));
      const key = ((fa * F + fb) * 2 + o) * OFFSET_SPAN + b;
      tallies.set(key, (tallies.get(key) ?? 0) + 1);
    });

    // Group tallies by (pair, orientation).
    const byPair = new Map<number, Map<number, number>>();
    for (const [key, n] of tallies) {
      const pairKey = Math.floor(key / OFFSET_SPAN);
      const bucket = (key % OFFSET_SPAN) - OFFSET_SPAN / 2;
      let m = byPair.get(pairKey);
      if (!m) byPair.set(pairKey, (m = new Map()));
      m.set(bucket, n);
    }

    const out: Candidate[] = [];
    for (const [pairKey, buckets] of byPair) {
      const o = pairKey % 2;
      const pair = (pairKey - o) / 2;
      const fa = Math.floor(pair / F);
      const fb = pair % F;
      const needed = Math.max(2, Math.min(this.cfg.minVotes,
        Math.ceil(this.cfg.minVoteFraction * Math.min(this.entryCounts[fa], this.entryCounts[fb]))));
      // Score each bucket with its neighbours: keyframe jitter spreads a true offset over ±1.
      const scored = [...buckets.keys()].map((b) => ({
        b,
        score: (buckets.get(b - 1) ?? 0) + (buckets.get(b) ?? 0) + (buckets.get(b + 1) ?? 0),
      })).sort((x, y) => y.score - x.score || Math.abs(x.b) - Math.abs(y.b));
      const peaks: Array<{ b: number; score: number }> = [];
      for (const s of scored) {
        if (s.score < needed || peaks.length >= 3) break;
        if (peaks.every((p) => Math.abs(p.b - s.b) > 2)) peaks.push(s);
      }
      if (!peaks.length) continue;
      out.push({
        a: this.fileIds[fa],
        b: this.fileIds[fb],
        mirrored: o === 1,
        offsets: peaks.map((p) => p.b * this.cfg.bucketMs),
        votes: peaks[0].score,
      });
    }

    // Keep each file's strongest candidates only.
    out.sort((x, y) => y.votes - x.votes);
    const perFile = new Map<number, number>();
    return out.filter((c) => {
      const na = perFile.get(c.a) ?? 0;
      const nb = perFile.get(c.b) ?? 0;
      if (na >= this.cfg.maxCandidatesPerFile || nb >= this.cfg.maxCandidatesPerFile) return false;
      perFile.set(c.a, na + 1);
      perFile.set(c.b, nb + 1);
      return true;
    });
  }
}
