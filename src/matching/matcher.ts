/**
 * Sequence matching over a whole library: index → candidates → alignment → relations → groups.
 */
import type { Sequence, PairRelation } from '../types.js';
import { SequenceIndex, VIDEO_INDEX, AUDIO_INDEX, SEMANTIC_INDEX, type IndexConfig } from './index.js';
import { alignPair, unionLength, VIDEO_ALIGN, AUDIO_ALIGN, SEMANTIC_ALIGN, type AlignConfig } from './align.js';
import { buildRelations, groupRelations, DEFAULT_RELATIONS, type RelationConfig, type GroupSpec, type AlignedPair } from './relations.js';
import { createYielder } from '../util/yielder.js';

export type SequenceKind = Sequence['kind'];

export type MatchProfile = {
  /** Strategy that produced the sequences; duplicate clusters are stored under it. */
  strategy: string;
  /** Strategy name for contains/overlap groups. */
  partsStrategy: string;
  index: IndexConfig;
  align: AlignConfig;
};

export const PROFILES: Record<SequenceKind, MatchProfile> = {
  video: { strategy: 'videoSequence', partsStrategy: 'sharedVideoParts', index: VIDEO_INDEX, align: VIDEO_ALIGN },
  audio: { strategy: 'audioSequence', partsStrategy: 'sharedAudioParts', index: AUDIO_INDEX, align: AUDIO_ALIGN },
  semantic: { strategy: 'semanticVideo', partsStrategy: 'sharedSemanticParts', index: SEMANTIC_INDEX, align: SEMANTIC_ALIGN },
};

/** Strategy name → the kind of sequence it produces. */
export const SEQUENCE_STRATEGIES: Record<string, SequenceKind> = {
  videoSequence: 'video',
  audioSequence: 'audio',
  semanticVideo: 'semantic',
};

/** User-facing knobs (CLI flags). Anything unset keeps the profile default. */
export type MatchTuning = {
  /** Video: hash distance (0–64) counted as the same frame. */
  videoMaxDistance?: number;
  /** Semantic: SimHash distance (0–64) counted as the same scene. */
  semanticMaxDistance?: number;
  /** Audio: bit error rate (0–1) counted as the same audio. */
  audioMaxBitErrorRate?: number;
  /** Files sharing one stretch before it is treated as boilerplate (intro/credits). */
  commonMinFiles?: number;
  /** Shortest partial overlap reported, in seconds. */
  overlapMinSeconds?: number;
};

export type SequenceSource = {
  iterate: (kind: SequenceKind) => Iterable<{ fileId: number; sequence: Sequence }>;
  get: (fileId: number, kind: SequenceKind) => Sequence | undefined;
};

export type MatchStats = { files: number; entries: number; candidates: number; verified: number; relations: number };

export type MatchProgress = (stage: 'indexing' | 'candidates' | 'aligning' | 'done', stats: Partial<MatchStats> & { done?: number }) => void;

/** Small LRU so alignment re-reads each sequence rarely while memory stays flat. */
const lru = <K, V>(max: number, load: (k: K) => V) => {
  const m = new Map<K, V>();
  return (k: K): V => {
    if (m.has(k)) {
      const v = m.get(k)!;
      m.delete(k);
      m.set(k, v);
      return v;
    }
    const v = load(k);
    m.set(k, v);
    if (m.size > max) m.delete(m.keys().next().value as K);
    return v;
  };
};

export const matchSequences = async (
  source: SequenceSource,
  kind: SequenceKind,
  tuning: MatchTuning = {},
  onProgress: MatchProgress = () => {},
): Promise<{ groups: GroupSpec[]; relations: PairRelation[]; stats: MatchStats }> => {
  // Async so a big library doesn't freeze the event loop: the loops pause every 50 ms.
  const pause = createYielder();
  const profile = PROFILES[kind];
  const align: AlignConfig = {
    ...profile.align,
    ...(kind === 'video' && tuning.videoMaxDistance !== undefined ? { maxDistance: tuning.videoMaxDistance } : {}),
    ...(kind === 'semantic' && tuning.semanticMaxDistance !== undefined ? { maxDistance: tuning.semanticMaxDistance } : {}),
    ...(kind === 'audio' && tuning.audioMaxBitErrorRate !== undefined ? { maxBitErrorRate: tuning.audioMaxBitErrorRate } : {}),
  };
  const relCfg: RelationConfig = {
    ...DEFAULT_RELATIONS,
    ...(tuning.commonMinFiles !== undefined ? { commonMinFiles: tuning.commonMinFiles } : {}),
    ...(tuning.overlapMinSeconds !== undefined ? { overlapMinMs: tuning.overlapMinSeconds * 1000 } : {}),
  };

  onProgress('indexing', {});
  const index = new SequenceIndex(profile.index, kind);
  for (const { fileId, sequence } of source.iterate(kind)) {
    index.add(fileId, sequence);
    const p = pause();
    if (p) await p;
  }
  const stats: MatchStats = { files: index.files, entries: index.entries, candidates: 0, verified: 0, relations: 0 };

  const candidates = (await index.candidates()).sort((x, y) => x.a - y.a || x.b - y.b);
  stats.candidates = candidates.length;
  onProgress('candidates', { ...stats });

  const load = lru(256, (id: number) => source.get(id, kind));
  // A pair can verify both ways round when many frames are mirror-symmetric; keep the
  // orientation that matches more of B.
  const byPair = new Map<string, { pair: AlignedPair; shared: number }>();
  for (const [i, c] of candidates.entries()) {
    if (i % 500 === 0) onProgress('aligning', { ...stats, done: i });
    const p = pause();
    if (p) await p;
    const A = load(c.a);
    const B = load(c.b);
    if (!A || !B) continue;
    // Walk the shorter file's timeline, so each part of it maps to its one best place in
    // the longer file rather than to every place that looks alike.
    const flip = B.durationMs > A.durationMs;
    const [a, b, SA, SB] = flip ? [c.b, c.a, B, A] : [c.a, c.b, A, B];
    const alignment = alignPair(SA, SB, flip ? c.offsets.map((o) => -o) : c.offsets, c.mirrored, align);
    if (!alignment) continue;
    const shared = unionLength(alignment.segments.map((s) => [s.bStart, s.bEnd]));
    const key = `${c.a}:${c.b}`;
    const prev = byPair.get(key);
    if (!prev || shared > prev.shared) {
      byPair.set(key, { pair: { a, b, durA: SA.durationMs, durB: SB.durationMs, alignment }, shared });
    }
  }
  const aligned = [...byPair.values()].map((v) => v.pair);
  stats.verified = aligned.length;

  const relations = buildRelations(aligned, relCfg);
  stats.relations = relations.length;
  onProgress('done', { ...stats });
  return { groups: groupRelations(relations, profile.strategy, profile.partsStrategy), relations, stats };
};
