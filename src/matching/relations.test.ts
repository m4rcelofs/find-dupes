import { it, expect, describe } from 'vitest';
import { buildRelations, groupRelations, commonRegions, type AlignedPair } from './relations.js';
import type { MatchedSegment, PairRelation } from '../types.js';

const seg = (aStart: number, aEnd: number, offset = 0): MatchedSegment => ({ aStart, aEnd, bStart: aStart - offset, bEnd: aEnd - offset });
const pair = (a: number, b: number, durA: number, durB: number, segments: MatchedSegment[], offsetMs = 0, mirrored = false): AlignedPair =>
  ({ a, b, durA, durB, alignment: { offsetMs, segments, mirrored } });

const MIN = 60_000;

describe('buildRelations', () => {
  it('classifies near-complete matches as duplicates', () => {
    const [r] = buildRelations([pair(1, 2, 100 * MIN, 99 * MIN, [seg(MIN, 100 * MIN, MIN)], MIN, true)]);
    expect(r).toMatchObject({ kind: 'duplicate', fileA: 1, fileB: 2, mirrored: true });
  });

  it('puts the container first for contained clips, whichever way the pair came in', () => {
    // File 1 is a 2-minute clip found at 10:00 of file 2 (a 90-minute film).
    const clipInFilm: MatchedSegment = { aStart: 0, aEnd: 2 * MIN, bStart: 10 * MIN, bEnd: 12 * MIN };
    const [r] = buildRelations([pair(1, 2, 2 * MIN, 90 * MIN, [clipInFilm], -10 * MIN)]);
    expect(r).toMatchObject({ kind: 'contains', fileA: 2, fileB: 1, offsetMs: 10 * MIN, coverageB: 1 });
    expect(r.segments[0]).toEqual({ aStart: 10 * MIN, aEnd: 12 * MIN, bStart: 0, bEnd: 2 * MIN });
  });

  it('reports partial overlaps above the minimum, and drops tiny ones', () => {
    const rels = buildRelations([
      pair(1, 2, 20 * MIN, 20 * MIN, [seg(5 * MIN, 6.5 * MIN)]),
      pair(3, 4, 20 * MIN, 20 * MIN, [seg(5 * MIN, 5 * MIN + 20_000)]),
    ]);
    expect(rels.map((r) => [r.kind, r.fileA, r.sharedMs])).toEqual([['overlap', 1, 1.5 * MIN]]);
  });

  it('suppresses an intro shared by many episodes but keeps a real duplicate of one', () => {
    const pairs: AlignedPair[] = [];
    const episodes = [1, 2, 3, 4, 5];
    for (const x of episodes) for (const y of episodes) if (x < y) pairs.push(pair(x, y, 22 * MIN, 22 * MIN, [seg(0, 1.5 * MIN)]));
    // Episode 1 also has a re-encoded copy (file 9), which shares the intro and everything else.
    pairs.push(pair(1, 9, 22 * MIN, 22 * MIN, [seg(0, 22 * MIN)]));
    const rels = buildRelations(pairs);
    expect(rels.map((r) => [r.kind, r.fileA, r.fileB])).toEqual([['duplicate', 1, 9]]);
  });

  it('counts copies of one film as a single partner of a compilation', () => {
    // File 1 (a 40 s compilation) holds 20 s of a film that exists in four copies (10–13),
    // plus a trimmed version (14). Five files, one film: not boilerplate.
    const pairs: AlignedPair[] = [];
    const film = [10, 11, 12, 13, 14];
    for (const x of film) for (const y of film) if (x < y) pairs.push(pair(x, y, 150_000, 150_000, [seg(0, 150_000)]));
    for (const f of film) pairs.push(pair(f, 1, 150_000, 40_000, [seg(30_000, 50_000, 30_000)], 30_000));
    const rels = buildRelations(pairs);
    const withCompilation = rels.filter((r) => r.fileA === 1 || r.fileB === 1);
    expect(withCompilation).toHaveLength(5);
    expect(withCompilation.every((r) => r.kind === 'overlap' && r.sharedMs === 20_000)).toBe(true);
  });

  it('keeps a shared stretch when too few files share it', () => {
    const rels = buildRelations([
      pair(1, 2, 22 * MIN, 22 * MIN, [seg(0, 1.5 * MIN)]),
      pair(1, 3, 22 * MIN, 22 * MIN, [seg(0, 1.5 * MIN)]),
    ]);
    expect(rels).toHaveLength(2);
  });
});

describe('commonRegions', () => {
  it('finds stretches matched by enough distinct partners', () => {
    const m = new Map<number, Array<[number, number]>>([
      [1, [[0, 100], [50, 120]]],
      [2, [[10, 90]]],
      [3, [[20, 200]]],
    ]);
    expect(commonRegions(m, 3)).toEqual([[20, 90]]);
    expect(commonRegions(m, 4)).toEqual([]);
  });
});

describe('groupRelations', () => {
  const rel = (kind: PairRelation['kind'], fileA: number, fileB: number, offsetMs = 0, mirrored = false): PairRelation => ({
    kind, fileA, fileB, offsetMs, segments: [seg(0, 1000)], coverageA: 0.95, coverageB: 1, sharedMs: 1000, ...(mirrored ? { mirrored } : {}),
  });

  it('clusters duplicates with offsets on a shared timeline and mirror flags', () => {
    // t1 = t2 + 5000; t2 = t3 − 2000 (mirrored).
    const groups = groupRelations([rel('duplicate', 1, 2, 5000), rel('duplicate', 2, 3, -2000, true)], 'videoSequence', 'sharedVideoParts');
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ strategy: 'videoSequence', similarity: 95 });
    expect(groups[0].details.offsets).toEqual({ 1: 0, 2: -5000, 3: -3000 });
    expect(groups[0].details.mirroredFileIds).toEqual([3]);
  });

  it('makes a two-member group per partial relation, skipping pairs already clustered', () => {
    const groups = groupRelations([
      rel('duplicate', 1, 2),
      rel('contains', 1, 2, 300),
      rel('contains', 1, 7, 42_000, true),
    ], 'videoSequence', 'sharedVideoParts');
    const parts = groups.filter((g) => g.strategy === 'sharedVideoParts');
    expect(parts).toHaveLength(1);
    expect(parts[0].fileIds).toEqual([1, 7]);
    expect(parts[0].details.offsets).toEqual({ 1: 0, 7: -42_000 });
    expect(parts[0].details.relation?.kind).toBe('contains');
    expect(parts[0].details.mirroredFileIds).toEqual([7]);
    expect(parts[0].similarity).toBe(100);
  });
});

describe('merging partial relations across duplicate copies', () => {
  const rel = (kind: PairRelation['kind'], fileA: number, fileB: number, sharedMs = 1000): PairRelation => ({
    kind, fileA, fileB, offsetMs: 0, segments: [seg(0, sharedMs)], coverageA: 0.95, coverageB: 1, sharedMs,
  });

  it('reports a clip once when it is contained in several copies of the same film', () => {
    const groups = groupRelations([
      rel('duplicate', 1, 2), rel('duplicate', 2, 3),
      rel('contains', 1, 9, 30_000), rel('contains', 2, 9, 31_000), rel('contains', 3, 9, 29_000),
      rel('contains', 1, 8, 10_000),
    ], 'videoSequence', 'sharedVideoParts');
    const parts = groups.filter((g) => g.strategy === 'sharedVideoParts');
    expect(parts).toHaveLength(2);
    const clip9 = parts.find((g) => g.fileIds.includes(9))!;
    expect(clip9.fileIds).toEqual([2, 9]);
    expect(clip9.details.alsoIn?.sort()).toEqual([1, 3]);
  });

  it('prefers a containment over an overlap found in another copy', () => {
    const groups = groupRelations([
      rel('duplicate', 1, 2),
      rel('overlap', 2, 9, 25_000),
      rel('contains', 1, 9, 20_000),
    ], 'videoSequence', 'sharedVideoParts');
    const parts = groups.filter((g) => g.strategy === 'sharedVideoParts');
    expect(parts).toHaveLength(1);
    expect(parts[0].details.relation?.kind).toBe('contains');
    expect(parts[0].fileIds).toEqual([1, 9]);
    expect(parts[0].details.alsoIn).toEqual([2]);
  });
});
