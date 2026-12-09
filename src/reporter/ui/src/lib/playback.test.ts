import { describe, it, expect } from 'vitest';
import { playWindow, syncTarget, memberOffsets, startPositions } from './playback.js';

describe('playWindow', () => {
  it('plays every video when a group has fewer than the cap', () => {
    expect(playWindow([1, 2], [])).toEqual([1, 2]);
  });

  it('caps concurrent playback at three, in display order', () => {
    expect(playWindow([1, 2, 3, 4, 5], [])).toEqual([1, 2, 3]);
  });

  it('pulls in the next copy when one in the window is marked for deletion', () => {
    expect(playWindow([1, 2, 3, 4, 5], [2])).toEqual([1, 3, 4]);
  });

  it('keeps pulling copies in as more are marked for deletion', () => {
    expect(playWindow([1, 2, 3, 4, 5], [2, 1])).toEqual([3, 4, 5]);
  });

  it('plays nothing when every copy is marked for deletion', () => {
    expect(playWindow([1, 2], [1, 2])).toEqual([]);
  });

  it('ignores deletions for files outside the group', () => {
    expect(playWindow([1, 2, 3, 4], [99])).toEqual([1, 2, 3]);
  });

  it('plays nothing for an empty group', () => {
    expect(playWindow([], [])).toEqual([]);
  });

  it('honours an explicit cap', () => {
    expect(playWindow([1, 2, 3, 4], [], 2)).toEqual([1, 2]);
    expect(playWindow([1, 2, 3, 4], [], 0)).toEqual([]);
  });

  it('dedupes repeated ids', () => {
    expect(playWindow([1, 1, 2, 3], [])).toEqual([1, 2, 3]);
  });

  it('does not mutate its inputs', () => {
    const order = [1, 2, 3, 4];
    const deleted = [2];
    playWindow(order, deleted);
    expect(order).toEqual([1, 2, 3, 4]);
    expect(deleted).toEqual([2]);
  });
});

describe('offset sync', () => {
  it('maps the leader time onto each member through the shared timeline', () => {
    expect(syncTarget(30, 0, -10)).toBe(20);
    expect(syncTarget(30, 5, 0)).toBe(25);
    expect(syncTarget(2, 0, -10)).toBe(0);
  });

  it('starts duplicates where every copy has content', () => {
    const group = { members: [{ fileId: 1 }, { fileId: 2 }], details: { offsets: { 1: 0, 2: -12_000 } } };
    expect(memberOffsets(group)).toEqual(new Map([[1, 0], [2, -12]]));
    expect(startPositions(group)).toEqual(new Map([[1, 12], [2, 0]]));
  });

  it('starts partial matches at their first matched segment', () => {
    const group = {
      members: [{ fileId: 1 }, { fileId: 2 }],
      details: { offsets: { 1: 0, 2: -600_000 }, relation: { fileA: 1, fileB: 2, segments: [{ aStart: 600_000, bStart: 0 }] } },
    };
    expect(startPositions(group)).toEqual(new Map([[1, 600], [2, 0]]));
  });
});
