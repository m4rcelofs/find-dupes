import { it, expect, describe } from 'vitest';
import { describeRelation, timelineFor, isMirrored, metricLabel, isPartsGroup } from './relation.js';
import type { GroupWithMembers, MemberWithFile } from '../../../../types.js';

const member = (fileId: number, path: string, duration: number): MemberWithFile => ({
  id: fileId, groupId: 1, fileId, qualityScore: 1,
  file: { id: fileId, path, size: 1, mtime: 1, mimeType: 'video/mp4', scannedAt: 1, deleted: false },
  metadata: { duration },
});

const group = (details: GroupWithMembers['details'], strategy = 'sharedVideoParts'): GroupWithMembers => ({
  id: 1, strategy, representativeFingerprint: '', similarityScore: 100, createdAt: 1, details,
  members: [member(1, '/m/film.mkv', 5400), member(2, '/m/clip.mp4', 120)],
});

const contains = group({
  relation: {
    kind: 'contains', fileA: 1, fileB: 2, offsetMs: 750_000, coverageA: 0.02, coverageB: 0.98, sharedMs: 118_000,
    segments: [{ aStart: 750_000, aEnd: 868_000, bStart: 0, bEnd: 118_000 }],
  },
  mirrored: true,
  mirroredFileIds: [2],
  metrics: [{ referenceFileId: 1, fileId: 2, vmaf: 91.4, ssim: 0.9712 }],
});

describe('describeRelation', () => {
  it('describes a contained clip with its position', () => {
    expect(describeRelation(contains)).toBe('clip.mp4 is contained in film.mkv at 12:30–14:28 (98% of it matches). One copy is mirrored.');
  });

  it('mentions other copies the same clip was found in', () => {
    const g = group({ ...contains.details, mirrored: false, alsoIn: [7, 8] });
    expect(describeRelation(g)).toBe('clip.mp4 is contained in film.mkv at 12:30–14:28 (98% of it matches). Also found in 2 other copies of the same video.');
  });

  it('describes partial overlaps', () => {
    const g = group({ relation: { kind: 'overlap', fileA: 1, fileB: 2, offsetMs: 0, coverageA: 0.1, coverageB: 0.5, sharedMs: 60_000,
      segments: [{ aStart: 60_000, aEnd: 120_000, bStart: 0, bEnd: 60_000 }] } });
    expect(describeRelation(g)).toBe('film.mkv and clip.mp4 share 1:00: 1:00–2:00 of the first, 0:00–1:00 of the second.');
  });

  it('describes aligned duplicates and leaves plain groups alone', () => {
    expect(describeRelation(group({ offsets: { 1: 0, 2: -5000 } }, 'videoSequence'))).toBe('Same content, starting at different times (playback is lined up).');
    expect(describeRelation(group({}, 'exactHash'))).toBeNull();
  });
});

it('places matched segments on each member timeline', () => {
  expect(timelineFor(contains, 1)).toEqual([[750 / 5400, 868 / 5400]]);
  expect(timelineFor(contains, 2)).toEqual([[0, 118 / 120]]);
});

it('reports mirroring, metrics and group kind', () => {
  expect(isMirrored(contains, 2)).toBe(true);
  expect(isMirrored(contains, 1)).toBe(false);
  expect(metricLabel(contains, 2)).toBe('VMAF 91 · SSIM 0.971 vs best');
  expect(metricLabel(contains, 1)).toBe('quality reference');
  expect(isPartsGroup('sharedAudioParts')).toBe(true);
  expect(isPartsGroup('videoSequence')).toBe(false);
});
