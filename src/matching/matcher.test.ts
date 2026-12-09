import { it, expect } from 'vitest';
import { matchSequences, type SequenceSource } from './matcher.js';
import { randomVideo, cutVideo, randomAudio, cutAudio, joinSequences } from './testSequences.js';
import type { Sequence } from '../types.js';

const sourceOf = (seqs: Record<number, Sequence>): SequenceSource => ({
  iterate: function* (kind) {
    for (const [id, s] of Object.entries(seqs)) if (s.kind === kind) yield { fileId: Number(id), sequence: s };
  },
  get: (id) => seqs[id],
});

it('finds duplicates, contained clips, mirrored copies and partial overlaps in a small library', async () => {
  const film = randomVideo(600, 1); // 20 minutes
  const other = randomVideo(600, 2);
  const lib: Record<number, Sequence> = {
    1: film,
    2: cutVideo(film, { from: 0, to: 600, noise: 1, jitterMs: 600, seed: 3 }), // re-encode
    3: cutVideo(film, { from: 300, to: 330, noise: 1, seed: 4 }), // 1-minute clip
    4: cutVideo(film, { from: 0, to: 600, mirror: true, noise: 1, seed: 5 }), // mirrored copy
    5: other,
    // Shares 3 minutes with `other`, then unrelated material.
    6: joinSequences([cutVideo(other, { from: 100, to: 190 }), randomVideo(300, 9)]),
    7: randomVideo(600, 10),
  };
  const { groups, stats } = await matchSequences(sourceOf(lib), 'video');
  expect(stats.files).toBe(7);

  const dup = groups.find((g) => g.strategy === 'videoSequence')!;
  expect(dup.fileIds.sort()).toEqual([1, 2, 4]);
  expect(dup.details.mirroredFileIds).toEqual([4]);

  const parts = groups.filter((g) => g.strategy === 'sharedVideoParts');
  const clip = parts.find((g) => g.fileIds.includes(3))!;
  expect(clip.details.relation).toMatchObject({ kind: 'contains', fileB: 3 });
  expect(Math.abs(clip.details.relation!.offsetMs - 600_000)).toBeLessThanOrEqual(1000);

  const overlap = parts.find((g) => g.fileIds.includes(6))!;
  expect(overlap.fileIds.sort()).toEqual([5, 6]);
  expect(overlap.details.relation?.kind).toBe('overlap');
  expect(overlap.details.relation!.sharedMs).toBeGreaterThan(170_000);

  // The clip is in 1, 2 and 4 — one group each, never with 7.
  expect(groups.some((g) => g.fileIds.includes(7))).toBe(false);
});

it('matches audio clips', async () => {
  const song = randomAudio(6000, 3);
  const lib: Record<number, Sequence> = {
    1: song,
    2: cutAudio(song, 1000, 2000, 3, 0.5),
    3: randomAudio(6000, 4),
  };
  const { groups } = await matchSequences(sourceOf(lib), 'audio');
  expect(groups.map((g) => [g.strategy, g.fileIds, g.details.relation?.kind])).toEqual([['sharedAudioParts', [1, 2], 'contains']]);
});
