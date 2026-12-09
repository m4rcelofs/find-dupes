import { it, expect, describe } from 'vitest';
import { alignedPoints, compareGroup, type CompareContext, type CompareResult } from './compare.js';
import type { GroupSpec } from './relations.js';
import type { FileInfo, FileMetadata, PairMetrics } from '../types.js';
import type { MeasureOptions } from '../media/compare.js';

const file = (id: number, size: number): FileInfo => ({ id, path: `/v/${id}.mp4`, size, mtime: 1, mimeType: 'video/mp4', scannedAt: 1, deleted: false });

describe('alignedPoints', () => {
  it('maps duplicate-cluster offsets into both files', () => {
    const g: GroupSpec = { strategy: 'videoSequence', fileIds: [1, 2], similarity: 99, representative: '', details: { offsets: { 1: 0, 2: 10_000 } } };
    // File 2 has 10 s more at the start. Shared: ref 0–100 s ↔ other 10–110 s.
    const pts = alignedPoints(g, 1, 2, new Map([[1, 100_000], [2, 110_000]]));
    expect(pts).toHaveLength(3);
    for (const [r, o] of pts) expect(o - r).toBeCloseTo(10);
    expect(pts[2][0] + 4).toBeLessThanOrEqual(100);
  });

  it('uses the longest matched segment of a relation, from either side', () => {
    const g: GroupSpec = {
      strategy: 'sharedVideoParts', fileIds: [1, 2], similarity: 100, representative: '',
      details: { relation: { kind: 'contains', fileA: 1, fileB: 2, offsetMs: 60_000, coverageA: 0.1, coverageB: 1, sharedMs: 30_000,
        segments: [{ aStart: 60_000, aEnd: 90_000, bStart: 0, bEnd: 30_000 }] } },
    };
    const fromA = alignedPoints(g, 1, 2, new Map());
    expect(fromA[0][1] - fromA[0][0]).toBeCloseTo(-60);
    const fromB = alignedPoints(g, 2, 1, new Map());
    expect(fromB[0][1] - fromB[0][0]).toBeCloseTo(60);
  });

  it('returns nothing when the shared stretch is too short', () => {
    const g: GroupSpec = { strategy: 'videoSequence', fileIds: [1, 2], similarity: 99, representative: '', details: { offsets: { 1: 0, 2: 0 } } };
    expect(alignedPoints(g, 1, 2, new Map([[1, 3000], [2, 3000]]))).toEqual([]);
  });
});

describe('compareGroup', () => {
  const files = new Map([[1, file(1, 4_000_000_000)], [2, file(2, 1_000_000_000)], [3, file(3, 900_000_000)]]);
  const metadata = new Map<number, FileMetadata>([
    [1, { width: 3840, height: 2160, duration: 600 }],
    [2, { width: 1920, height: 1080, duration: 600 }],
    [3, { width: 1280, height: 720, duration: 600 }],
  ]);
  const group = (): GroupSpec => ({
    strategy: 'videoSequence', fileIds: [1, 2, 3], similarity: 99, representative: '',
    details: { offsets: { 1: 0, 2: 0, 3: 0 }, mirroredFileIds: [3] },
  });

  const ctx = (over: Partial<CompareContext> = {}): { ctx: CompareContext; calls: MeasureOptions[]; cache: Map<string, PairMetrics> } => {
    const calls: MeasureOptions[] = [];
    const cache = new Map<string, PairMetrics>();
    return {
      calls,
      cache,
      ctx: {
        files, metadata,
        qualityOf: (id) => (id === 1 ? 3 : id === 2 ? 2 : 1),
        getCached: (a, b) => cache.get(`${a}:${b}`),
        putCached: (m) => cache.set(`${m.referenceFileId}:${m.fileId}`, m),
        measure: async (o) => {
          calls.push(o);
          return o.distorted.path.endsWith('2.mp4') ? { ssim: 0.99, vmaf: 97 } : { ssim: 0.9, vmaf: 80 };
        },
        vmaf: true,
        deadline: Infinity,
        ...over,
      },
    };
  };

  it('measures every copy against the best-scoring one and prefers a smaller identical copy', async () => {
    const { ctx: c, calls, cache } = ctx();
    const g = group();
    const tally: CompareResult = { measured: 0, cached: 0, skipped: 0, failed: 0 };
    const preferred = await compareGroup(g, c, tally);
    expect(tally.measured).toBe(2);
    expect(calls).toHaveLength(6);
    expect(calls[0]).toMatchObject({ width: 1920, height: 1080, vmaf: true });
    expect(calls.find((x) => x.distorted.path.endsWith('3.mp4'))!.distorted.mirrored).toBe(true);
    expect(g.details.metrics).toEqual([
      { referenceFileId: 1, fileId: 2, ssim: 0.99, vmaf: 97 },
      { referenceFileId: 1, fileId: 3, ssim: 0.9, vmaf: 80 },
    ]);
    expect(preferred).toBe(2);
    expect(cache.size).toBe(2);
  });

  it('reuses cached measurements and stops at the deadline', async () => {
    const { ctx: c, calls } = ctx({ deadline: 0, now: () => 1 });
    c.putCached({ referenceFileId: 1, fileId: 2, ssim: 0.98, vmaf: 96 });
    const tally: CompareResult = { measured: 0, cached: 0, skipped: 0, failed: 0 };
    await compareGroup(group(), c, tally);
    expect(calls).toHaveLength(0);
    expect(tally).toEqual({ measured: 0, cached: 1, skipped: 1, failed: 0 });
  });

  it('counts failures without throwing', async () => {
    const { ctx: c } = ctx({ measure: async () => { throw new Error('boom'); } });
    const tally: CompareResult = { measured: 0, cached: 0, skipped: 0, failed: 0 };
    expect(await compareGroup(group(), c, tally)).toBeUndefined();
    expect(tally.failed).toBe(2);
  });

  it('remembers failures and retries them only when asked', async () => {
    let attempts = 0;
    const { ctx: c, cache } = ctx({ measure: async () => { attempts++; throw new Error('boom'); } });
    await compareGroup(group(), c, { measured: 0, cached: 0, skipped: 0, failed: 0 });
    expect(attempts).toBe(2);
    expect(cache.get('1:2')).toEqual({ referenceFileId: 1, fileId: 2, failed: true });

    const again: CompareResult = { measured: 0, cached: 0, skipped: 0, failed: 0 };
    await compareGroup(group(), c, again);
    expect(attempts).toBe(2);
    expect(again.failed).toBe(2);

    await compareGroup(group(), { ...c, retryFailed: true }, { measured: 0, cached: 0, skipped: 0, failed: 0 });
    expect(attempts).toBe(4);
  });

  it('keeps an earlier reference and measures only the copy new to the group', async () => {
    // An earlier scan measured 3 against 2; the 4K file 1 is new and scores higher.
    const calls: MeasureOptions[] = [];
    const { ctx: c } = ctx({
      measure: async (o) => {
        calls.push(o);
        return o.distorted.path.endsWith('1.mp4') ? { ssim: 0.99, vmaf: 97 } : { ssim: 0.9, vmaf: 80 };
      },
    });
    c.putCached({ referenceFileId: 2, fileId: 3, ssim: 0.9, vmaf: 80 });
    const tally: CompareResult = { measured: 0, cached: 0, skipped: 0, failed: 0 };
    const g = group();
    const preferred = await compareGroup(g, c, tally);
    expect(tally).toEqual({ measured: 1, cached: 1, skipped: 0, failed: 0 });
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.reference.path).toBe('/v/2.mp4');
      expect(call.distorted.path).toBe('/v/1.mp4');
    }
    // The 4K file looks the same as the 1080p one it was made from: keep the smaller.
    expect(preferred).toBe(2);
    expect(g.details.metrics).toEqual([
      { referenceFileId: 2, fileId: 1, ssim: 0.99, vmaf: 97 },
      { referenceFileId: 2, fileId: 3, ssim: 0.9, vmaf: 80 },
    ]);
  });

  it('recommends nothing when the best-scoring copy differs from the reference', async () => {
    const { ctx: c } = ctx({ measure: async () => ({ ssim: 0.9, vmaf: 80 }) });
    c.putCached({ referenceFileId: 2, fileId: 3, ssim: 0.99, vmaf: 99 });
    expect(await compareGroup(group(), c, { measured: 0, cached: 0, skipped: 0, failed: 0 })).toBeUndefined();
  });
});
