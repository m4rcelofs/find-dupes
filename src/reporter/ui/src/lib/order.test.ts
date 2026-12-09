import { describe, it, expect } from 'vitest';
import { recommendedKeeperId, reclaimableBytes, sortByGain } from './order.js';
import type { GroupWithMembers } from '../../../../types.js';

type M = { fileId: number; size: number; quality?: number; res?: boolean; prior?: 'keep' | 'delete' };

const group = (id: number, strategy: string, members: M[], similarityScore = 1): GroupWithMembers => ({
  id, strategy, similarityScore, representativeFingerprint: '', createdAt: 0,
  members: members.map((m) => ({
    id: m.fileId, groupId: id, fileId: m.fileId, qualityScore: m.quality ?? 0,
    file: { id: m.fileId, path: `/f${m.fileId}`, size: m.size, mtime: 0, mimeType: 'video/mp4', scannedAt: 0, deleted: false },
    metadata: m.res === false ? undefined : { width: 1920, height: 1080 },
    priorDecision: m.prior,
  })),
}) as GroupWithMembers;

describe('recommendedKeeperId', () => {
  it('picks the highest quality score when every member has a resolution', () => {
    const g = group(1, 'videoSequence', [{ fileId: 1, size: 900, quality: 5 }, { fileId: 2, size: 100, quality: 9 }]);
    expect(recommendedKeeperId(g)).toBe(2);
  });

  it('picks the largest file when a member lacks a resolution', () => {
    const g = group(1, 'videoSequence', [{ fileId: 1, size: 900, quality: 5, res: false }, { fileId: 2, size: 100, quality: 9 }]);
    expect(recommendedKeeperId(g)).toBe(1);
  });

  it('ignores members already deleted in another group', () => {
    const g = group(1, 'videoSequence', [{ fileId: 1, size: 900, quality: 9, prior: 'delete' }, { fileId: 2, size: 100, quality: 5 }, { fileId: 3, size: 100, quality: 1 }]);
    expect(recommendedKeeperId(g)).toBe(2);
  });

  it('has no keeper for groups of files sharing only parts', () => {
    expect(recommendedKeeperId(group(1, 'sharedVideoParts', [{ fileId: 1, size: 900 }, { fileId: 2, size: 100 }]))).toBeNull();
  });
});

describe('reclaimableBytes', () => {
  it('counts every visible member except the keeper', () => {
    const g = group(1, 'videoSequence', [{ fileId: 1, size: 900, quality: 9 }, { fileId: 2, size: 300, quality: 5 }, { fileId: 3, size: 200, quality: 1 }]);
    expect(reclaimableBytes(g)).toBe(500);
  });

  it('counts identical copies of an exact group minus one', () => {
    expect(reclaimableBytes(group(1, 'exactHash', [{ fileId: 1, size: 400 }, { fileId: 2, size: 400 }, { fileId: 3, size: 400 }]))).toBe(800);
  });

  it('is null without a recommended keeper', () => {
    expect(reclaimableBytes(group(1, 'sharedAudioParts', [{ fileId: 1, size: 900 }, { fileId: 2, size: 100 }]))).toBeNull();
  });
});

describe('sortByGain', () => {
  it('orders by space freed, falling back to total size, then similarity', () => {
    const groups = [
      group(1, 'videoSequence', [{ fileId: 1, size: 5000, quality: 9 }, { fileId: 2, size: 100, quality: 1 }]), // frees 100
      group(2, 'exactHash', [{ fileId: 3, size: 700 }, { fileId: 4, size: 700 }]), // frees 700
      group(3, 'sharedVideoParts', [{ fileId: 5, size: 150 }, { fileId: 6, size: 100 }]), // no keeper: total 250
      group(4, 'perceptualVideo', [{ fileId: 7, size: 600, quality: 9 }, { fileId: 8, size: 300, quality: 1 }], 0.8), // frees 300
      group(5, 'perceptualImage', [{ fileId: 9, size: 600, quality: 9 }, { fileId: 10, size: 300, quality: 1 }], 0.95), // frees 300
    ];
    expect(sortByGain(groups).map((g) => g.id)).toEqual([2, 5, 4, 3, 1]);
  });

  it('does not mutate its input', () => {
    const groups = [group(1, 'exactHash', [{ fileId: 1, size: 1 }, { fileId: 2, size: 1 }]), group(2, 'exactHash', [{ fileId: 3, size: 9 }, { fileId: 4, size: 9 }])];
    sortByGain(groups);
    expect(groups.map((g) => g.id)).toEqual([1, 2]);
  });
});
