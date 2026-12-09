import { describe, it, expect } from 'vitest';
import { createReviewQueue } from './reviewQueue.js';
import type { GroupWithMembers } from '../types.js';

type M = { fileId: number; size: number; prior?: 'keep' | 'delete' };

const group = (id: number, strategy: string, members: M[]): GroupWithMembers => ({
  id, strategy, similarityScore: 1, representativeFingerprint: '', createdAt: 0,
  members: members.map((m, i) => ({
    id: id * 100 + i, groupId: id, fileId: m.fileId, qualityScore: m.size,
    file: { id: m.fileId, path: `/f${m.fileId}`, size: m.size, mtime: 0, mimeType: 'video/mp4', scannedAt: 0, deleted: false },
    metadata: { width: 1920, height: 1080 },
    priorDecision: m.prior,
  })),
}) as GroupWithMembers;

const library = () => [
  group(1, 'exactHash', [{ fileId: 1, size: 700 }, { fileId: 2, size: 700 }]), // frees 700
  group(2, 'videoSequence', [{ fileId: 2, size: 700 }, { fileId: 3, size: 400 }]), // frees 400
  group(3, 'perceptualImage', [{ fileId: 4, size: 90 }, { fileId: 5, size: 50 }]), // frees 50
  group(4, 'videoSequence', [{ fileId: 1, size: 700 }, { fileId: 6, size: 100 }]), // frees 100
];

const ids = (gs: GroupWithMembers[]) => gs.map((g) => g.id);

describe('review queue', () => {
  it('returns the next groups by space freed, with counts per strategy', () => {
    const q = createReviewQueue(library);
    const page = q.next(null);
    expect(ids(page.groups)).toEqual([1, 2]);
    expect(page.remaining).toBe(4);
    expect(page.strategies).toEqual([
      { strategy: 'exactHash', count: 1, bytes: 700 },
      { strategy: 'videoSequence', count: 2, bytes: 500 },
      { strategy: 'perceptualImage', count: 1, bytes: 50 },
    ]);
  });

  it('filters by strategy but keeps counts for every strategy', () => {
    const q = createReviewQueue(library);
    const page = q.next(['videoSequence', 'perceptualImage'], 3);
    expect(ids(page.groups)).toEqual([2, 4, 3]);
    expect(page.remaining).toBe(3);
    expect(page.strategies).toHaveLength(3);
    expect(q.next([]).groups).toEqual([]);
  });

  it('loads from the database once', () => {
    let loads = 0;
    const q = createReviewQueue(() => { loads++; return library(); });
    q.next(null);
    q.next(['exactHash']);
    q.decide(3, { 4: 'keep', 5: 'delete' });
    q.next(null);
    expect(loads).toBe(1);
  });

  it('drops a decided group and carries its decisions into groups sharing its files', () => {
    const q = createReviewQueue(library);
    q.decide(1, { 1: 'keep', 2: 'delete' });
    // Group 2 is left with one visible file; group 4 still has 6 to decide.
    const page = q.next(null, 5);
    expect(ids(page.groups)).toEqual([4, 3]);
    expect(page.groups[0].members.find((m) => m.fileId === 1)?.priorDecision).toBe('keep');
  });

  it('lets a keep override an earlier delete, but not the reverse', () => {
    const q = createReviewQueue(() => [
      group(1, 'exactHash', [{ fileId: 1, size: 10 }, { fileId: 2, size: 10 }]),
      group(2, 'exactHash', [{ fileId: 2, size: 10 }, { fileId: 3, size: 10 }]),
      group(3, 'exactHash', [{ fileId: 2, size: 10 }, { fileId: 4, size: 10 }, { fileId: 5, size: 10 }]),
    ]);
    q.decide(1, { 1: 'keep', 2: 'keep' });
    q.decide(2, { 2: 'delete', 3: 'keep' });
    const g3 = q.next(null).groups.find((g) => g.id === 3)!;
    expect(g3.members.find((m) => m.fileId === 2)?.priorDecision).toBe('keep');
  });

  it('ignores skips', () => {
    const q = createReviewQueue(library);
    q.decide(1, { 1: 'skip', 2: 'skip' });
    expect(ids(q.next(null, 5).groups)).toEqual([2, 4, 3]);
  });

  it('rebuilds from the database after a reset or a repeat decision', () => {
    let loads = 0;
    const q = createReviewQueue(() => { loads++; return library(); });
    q.next(null);
    q.reset();
    q.next(null);
    expect(loads).toBe(2);
    q.decide(99, { 1: 'delete' });
    q.next(null);
    expect(loads).toBe(3);
  });

  it('cleans up exact matches only, keeping one copy per group', () => {
    const q = createReviewQueue(() => [
      group(1, 'exactHash', [{ fileId: 1, size: 700 }, { fileId: 2, size: 700 }, { fileId: 3, size: 700 }]),
      group(2, 'videoSequence', [{ fileId: 4, size: 900 }, { fileId: 5, size: 100 }]),
      group(3, 'perceptualImage', [{ fileId: 6, size: 90 }, { fileId: 7, size: 50 }]),
    ]);
    const saved: Array<[number, Record<string, string>]> = [];
    const result = q.cleanupExact((entries) => saved.push(...entries), () => true);
    expect(result).toEqual({ groups: 1, files: 2, bytes: 1400, missing: 0 });
    expect(saved).toHaveLength(1);
    const [groupId, decisions] = saved[0];
    expect(groupId).toBe(1);
    expect(Object.values(decisions).filter((d) => d === 'keep')).toHaveLength(1);
    expect(Object.values(decisions).filter((d) => d === 'delete')).toHaveLength(2);
    expect(ids(q.next(null, 5).groups)).toEqual([2, 3]);
  });

  it('never deletes a copy kept elsewhere, and keeps that one', () => {
    const q = createReviewQueue(() => [
      group(1, 'exactHash', [{ fileId: 1, size: 700 }, { fileId: 2, size: 700, prior: 'keep' }, { fileId: 3, size: 700 }]),
      group(2, 'exactHash', [{ fileId: 4, size: 10, prior: 'keep' }, { fileId: 5, size: 10, prior: 'keep' }, { fileId: 6, size: 10 }]),
      group(3, 'exactHash', [{ fileId: 7, size: 10, prior: 'delete' }, { fileId: 8, size: 10 }, { fileId: 9, size: 10 }]),
    ]);
    const saved = new Map<number, Record<string, string>>();
    q.cleanupExact((entries) => entries.forEach(([id, d]) => saved.set(id, d)), () => true);
    expect(saved.get(1)).toEqual({ 1: 'delete', 2: 'keep', 3: 'delete' });
    expect(saved.get(2)).toEqual({ 4: 'keep', 5: 'keep', 6: 'delete' });
    // A copy already marked for deletion elsewhere is left alone; one of the rest is kept.
    expect(Object.keys(saved.get(3)!)).toEqual(['8', '9']);
    expect(Object.values(saved.get(3)!).sort()).toEqual(['delete', 'keep']);
  });

  it('does nothing without exact matches', () => {
    const q = createReviewQueue(() => [group(1, 'videoSequence', [{ fileId: 1, size: 9 }, { fileId: 2, size: 1 }])]);
    let calls = 0;
    expect(q.cleanupExact(() => { calls++; }, () => true)).toEqual({ groups: 0, files: 0, bytes: 0, missing: 0 });
    expect(calls).toBe(0);
  });

  it('keeps a copy that is still on disk, and skips groups with none left', () => {
    const q = createReviewQueue(() => [
      // The usual pick (deepest path wins ties) is gone; file 2 is kept instead.
      group(1, 'exactHash', [{ fileId: 1, size: 700, prior: 'keep' }, { fileId: 2, size: 700 }, { fileId: 3, size: 700 }]),
      group(2, 'exactHash', [{ fileId: 4, size: 10 }, { fileId: 5, size: 10 }]),
    ]);
    const saved = new Map<number, Record<string, string>>();
    const onDisk = new Set(['/f2', '/f3']);
    const result = q.cleanupExact((entries) => entries.forEach(([id, d]) => saved.set(id, d)), (p) => onDisk.has(p));
    expect(result).toEqual({ groups: 1, files: 1, bytes: 700, missing: 1 });
    // The missing copy kept elsewhere stays kept; one copy on disk is kept too.
    expect(saved.get(1)![1]).toBe('keep');
    expect(Object.entries(saved.get(1)!).filter(([id, d]) => id !== '1' && d === 'keep')).toHaveLength(1);
    expect(saved.has(2)).toBe(false);
  });
});
