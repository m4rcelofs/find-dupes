/**
 * Turns verified alignments into relations (duplicate / contains / overlap) and groups.
 *
 * Common-segment suppression: series intros, end credits and channel idents appear at the
 * same place in many otherwise different files. Left alone, every pair of episodes would be
 * reported as sharing a minute of video. So, per file, any stretch matched by at least
 * `commonMinFiles` *partial* partners (pairs where neither file is mostly inside the other)
 * is treated as boilerplate: it is cut from that file's matches and left out of its
 * coverage, before classifying. Full copies never count towards this, so a film with ten
 * duplicate copies does not erase itself, and a clip contained in a film is never cut; and
 * partners that are copies or parts of one another count once.
 */
import type { MatchedSegment, PairRelation, GroupDetails } from '../types.js';
import { unionLength, type Alignment } from './align.js';

export type RelationConfig = {
  /** Both files covered at least this much → duplicate. */
  duplicateCoverage: number;
  /** The shorter file covered at least this much → contained in the other. */
  containsCoverage: number;
  /** Partial overlaps must share at least this much… */
  overlapMinMs: number;
  /** …or this fraction of the shorter file, and never less than overlapFloorMs. */
  overlapMinFraction: number;
  overlapFloorMs: number;
  /** Partial partners matching the same stretch of a file for it to count as boilerplate. */
  commonMinFiles: number;
};

export const DEFAULT_RELATIONS: RelationConfig = {
  duplicateCoverage: 0.9,
  containsCoverage: 0.8,
  overlapMinMs: 30_000,
  overlapMinFraction: 0.4,
  overlapFloorMs: 5000,
  commonMinFiles: 3,
};

export type AlignedPair = {
  a: number;
  b: number;
  durA: number;
  durB: number;
  alignment: Alignment;
};

type Interval = [number, number];

const unionIntervals = (xs: Interval[]): Interval[] => {
  const sorted = xs.filter(([s, e]) => e > s).sort((p, q) => p[0] - q[0]);
  const out: Interval[] = [];
  for (const [s, e] of sorted) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
};

/** Parts of [s, e) not covered by `cut` (sorted, disjoint). */
const subtract = (s: number, e: number, cut: Interval[]): Interval[] => {
  const out: Interval[] = [];
  let cur = s;
  for (const [cs, ce] of cut) {
    if (ce <= cur) continue;
    if (cs >= e) break;
    if (cs > cur) out.push([cur, cs]);
    cur = Math.max(cur, ce);
  }
  if (cur < e) out.push([cur, e]);
  return out;
};

/** Stretches of a file matched by at least `min` distinct partners. */
export const commonRegions = (byPartner: Map<number, Interval[]>, min: number): Interval[] => {
  const events: Array<[number, number]> = [];
  for (const intervals of byPartner.values()) {
    for (const [s, e] of unionIntervals(intervals)) events.push([s, 1], [e, -1]);
  }
  events.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out: Interval[] = [];
  let depth = 0;
  let start = 0;
  for (const [t, d] of events) {
    const before = depth;
    depth += d;
    if (before < min && depth >= min) start = t;
    if (before >= min && depth < min && t > start) out.push([start, t]);
  }
  return unionIntervals(out);
};

const coverage = (segs: MatchedSegment[], side: 'a' | 'b', duration: number) =>
  duration > 0 ? unionLength(segs.map((s) => (side === 'a' ? [s.aStart, s.aEnd] : [s.bStart, s.bEnd]))) / duration : 0;

const swap = (r: PairRelation): PairRelation => ({
  ...r,
  fileA: r.fileB,
  fileB: r.fileA,
  offsetMs: -r.offsetMs,
  coverageA: r.coverageB,
  coverageB: r.coverageA,
  segments: r.segments.map((s) => ({ aStart: s.bStart, aEnd: s.bEnd, bStart: s.aStart, bEnd: s.aEnd })),
});

/** Classify verified pairs into relations, after removing boilerplate shared by many files. */
export const buildRelations = (pairs: AlignedPair[], cfg: RelationConfig = DEFAULT_RELATIONS): PairRelation[] => {
  // 1. Which stretches of each file do partial partners match?
  const partial = new Map<number, Map<number, Interval[]>>();
  const note = (file: number, partner: number, iv: Interval) => {
    let m = partial.get(file);
    if (!m) partial.set(file, (m = new Map()));
    const list = m.get(partner) ?? [];
    list.push(iv);
    m.set(partner, list);
  };
  // Files where one is mostly inside the other (copies, trims, clips) form one family, and a
  // family counts as a single partner: a compilation holding a scene from a film with seven
  // copies shares it with one film, not seven files.
  const parent = new Map<number, number>();
  const find = (x: number): number => {
    let r = x;
    while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!;
    parent.set(x, r);
    return r;
  };
  const partialPairs: AlignedPair[] = [];
  for (const p of pairs) {
    const segs = p.alignment.segments;
    const covA = coverage(segs, 'a', p.durA);
    const covB = coverage(segs, 'b', p.durB);
    if (covA >= cfg.containsCoverage || covB >= cfg.containsCoverage) {
      const [ra, rb] = [find(p.a), find(p.b)];
      if (ra !== rb) parent.set(Math.max(ra, rb), Math.min(ra, rb));
    } else partialPairs.push(p);
  }
  for (const p of partialPairs) {
    for (const s of p.alignment.segments) {
      note(p.a, find(p.b), [s.aStart, s.aEnd]);
      note(p.b, find(p.a), [s.bStart, s.bEnd]);
    }
  }
  const common = new Map<number, Interval[]>();
  for (const [file, byPartner] of partial) {
    const regions = commonRegions(byPartner, cfg.commonMinFiles);
    if (regions.length) common.set(file, regions);
  }

  // 2. Cut boilerplate out of each pair and classify what is left.
  const relations: PairRelation[] = [];
  for (const p of pairs) {
    const cutA = common.get(p.a) ?? [];
    const cutB = common.get(p.b) ?? [];
    const segments: MatchedSegment[] = [];
    for (const s of p.alignment.segments) {
      const off = s.aStart - s.bStart;
      const cutBinA = cutB.map(([cs, ce]) => [cs + off, ce + off] as Interval);
      for (const [as, ae] of subtract(s.aStart, s.aEnd, unionIntervals([...cutA, ...cutBinA]))) {
        segments.push({ aStart: as, aEnd: ae, bStart: as - off, bEnd: ae - off });
      }
    }
    if (!segments.length) continue;
    const effA = p.durA - unionLength(cutA);
    const effB = p.durB - unionLength(cutB);
    if (effA <= 0 || effB <= 0) continue;
    const covA = Math.min(1, coverage(segments, 'a', effA));
    const covB = Math.min(1, coverage(segments, 'b', effB));
    const sharedMs = unionLength(segments.map((s) => [s.bStart, s.bEnd]));
    const base: PairRelation = {
      kind: 'overlap', fileA: p.a, fileB: p.b, offsetMs: p.alignment.offsetMs, segments,
      coverageA: covA, coverageB: covB, sharedMs, ...(p.alignment.mirrored ? { mirrored: true } : {}),
    };
    if (covA >= cfg.duplicateCoverage && covB >= cfg.duplicateCoverage) {
      relations.push({ ...base, kind: 'duplicate' });
    } else if (covB >= cfg.containsCoverage || covA >= cfg.containsCoverage) {
      // A is always the container.
      const r = covB >= covA ? base : swap(base);
      relations.push({ ...r, kind: 'contains' });
    } else if (sharedMs >= cfg.overlapMinMs
      || sharedMs >= Math.max(cfg.overlapFloorMs, cfg.overlapMinFraction * Math.min(effA, effB))) {
      relations.push(base);
    }
  }
  return relations;
};

export type GroupSpec = {
  strategy: string;
  fileIds: number[];
  similarity: number;
  representative: string;
  details: GroupDetails;
};

/**
 * Duplicate relations become clusters (connected components) under `duplicateStrategy`;
 * contains/overlap relations become two-member groups under `partsStrategy`, unless both
 * files already share a duplicate cluster.
 *
 * Every group carries per-file offsets lining its members up on one timeline
 * (time in file f = time in the first member + offsets[f]) for synced playback, and which
 * members are mirror images of the first.
 */
export const groupRelations = (relations: PairRelation[], duplicateStrategy: string, partsStrategy: string): GroupSpec[] => {
  const adj = new Map<number, Array<{ to: number; offset: number; mirrored: boolean; sim: number }>>();
  const link = (from: number, to: number, offset: number, mirrored: boolean, sim: number) => {
    const list = adj.get(from) ?? [];
    list.push({ to, offset, mirrored, sim });
    adj.set(from, list);
  };
  for (const r of relations) {
    if (r.kind !== 'duplicate') continue;
    const sim = Math.min(r.coverageA, r.coverageB) * 100;
    // tA = tB + offset, so going A → B subtracts it and B → A adds it.
    link(r.fileA, r.fileB, -r.offsetMs, !!r.mirrored, sim);
    link(r.fileB, r.fileA, r.offsetMs, !!r.mirrored, sim);
  }

  const groups: GroupSpec[] = [];
  const component = new Map<number, number>();
  for (const root of [...adj.keys()].sort((x, y) => x - y)) {
    if (component.has(root)) continue;
    const offsets: Record<string, number> = { [root]: 0 };
    const mirroredSet = new Set<number>();
    let similarity = 100;
    const queue = [root];
    component.set(root, root);
    while (queue.length) {
      const f = queue.shift()!;
      for (const e of adj.get(f) ?? []) {
        similarity = Math.min(similarity, e.sim);
        if (component.has(e.to)) continue;
        component.set(e.to, root);
        offsets[e.to] = offsets[f] + e.offset;
        if (mirroredSet.has(f) !== e.mirrored) mirroredSet.add(e.to);
        queue.push(e.to);
      }
    }
    const fileIds = Object.keys(offsets).map(Number);
    groups.push({
      strategy: duplicateStrategy,
      fileIds,
      similarity: Math.round(similarity * 10) / 10,
      representative: `dup:${root}`,
      details: {
        offsets,
        ...(mirroredSet.size ? { mirrored: true, mirroredFileIds: [...mirroredSet] } : {}),
      },
    });
  }

  // A clip contained in three copies of a film is one finding, not three: partial relations
  // are merged when their files fall in the same duplicate clusters, keeping the strongest
  // (a containment over an overlap, then the most shared time). A weaker copy can see only
  // part of the clip (a sparser keyframe grid, say); that is still the same finding.
  const rank = (r: PairRelation) => (r.kind === 'contains' ? 1 : 0);
  const partial = relations
    .filter((r) => r.kind !== 'duplicate')
    .sort((x, y) => rank(y) - rank(x) || y.sharedMs - x.sharedMs
      || Math.max(y.coverageA, y.coverageB) - Math.max(x.coverageA, x.coverageB));
  const clusterOf = (f: number) => component.get(f) ?? f;
  const seen = new Map<string, GroupSpec>();
  for (const r of partial) {
    const ca = component.get(r.fileA);
    if (ca !== undefined && ca === component.get(r.fileB)) continue;
    const key = [clusterOf(r.fileA), clusterOf(r.fileB)].sort((x, y) => x - y).join(':');
    const existing = seen.get(key);
    if (existing) {
      const alsoIn = new Set(existing.details.alsoIn ?? []);
      for (const f of [r.fileA, r.fileB]) if (!existing.fileIds.includes(f)) alsoIn.add(f);
      existing.details.alsoIn = [...alsoIn];
      continue;
    }
    const similarity = r.kind === 'contains' ? r.coverageB * 100 : Math.max(r.coverageA, r.coverageB) * 100;
    const g: GroupSpec = {
      strategy: partsStrategy,
      fileIds: [r.fileA, r.fileB],
      similarity: Math.round(similarity * 10) / 10,
      representative: `${r.kind}:${r.fileA}:${r.fileB}`,
      details: {
        relation: r,
        offsets: { [r.fileA]: 0, [r.fileB]: -r.offsetMs },
        ...(r.mirrored ? { mirrored: true, mirroredFileIds: [r.fileB] } : {}),
      },
    };
    seen.set(key, g);
    groups.push(g);
  }
  return groups;
};
