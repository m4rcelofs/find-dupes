import { it, expect, describe } from 'vitest';
import { SequenceIndex, VIDEO_INDEX, AUDIO_INDEX } from './index.js';
import { randomVideo, cutVideo, randomAudio, cutAudio, AUDIO_STEP } from './testSequences.js';
import { SAMPLE_SKIP } from '../types.js';

describe('video candidates', () => {
  const film = randomVideo(300, 1);

  it('finds a noisy, jittered clip at the right offset', async () => {
    const idx = new SequenceIndex(VIDEO_INDEX, 'video');
    idx.add(10, film);
    idx.add(20, cutVideo(film, { from: 100, to: 160, noise: 1, jitterMs: 400 }));
    idx.add(30, randomVideo(300, 2));
    const cands = (await idx.candidates());
    expect(cands).toHaveLength(1);
    expect(cands[0]).toMatchObject({ a: 10, b: 20, mirrored: false });
    expect(Math.abs(cands[0].offsets[0] - 200_000)).toBeLessThanOrEqual(1000);
  });

  it('finds a mirrored copy and marks it mirrored', async () => {
    const idx = new SequenceIndex(VIDEO_INDEX, 'video');
    idx.add(1, film);
    idx.add(2, cutVideo(film, { from: 0, to: 300, mirror: true, noise: 1 }));
    const cands = (await idx.candidates());
    expect(cands.map((c) => [c.a, c.b, c.mirrored])).toEqual([[1, 2, true]]);
    expect(cands[0].offsets[0]).toBe(0);
  });

  it('reports several offsets when one file reuses two parts of another', async () => {
    const idx = new SequenceIndex(VIDEO_INDEX, 'video');
    idx.add(1, film);
    const partA = cutVideo(film, { from: 20, to: 60 });
    const partB = cutVideo(film, { from: 200, to: 240, shiftMs: 80_000 });
    idx.add(2, { ...partA, times: Uint32Array.from([...partA.times, ...partB.times]), hashes: Uint32Array.from([...partA.hashes, ...partB.hashes]), flags: new Uint8Array(80), durationMs: 160_000 });
    const [c] = (await idx.candidates());
    expect(c.offsets.slice(0, 2).sort((x, y) => x - y)).toEqual([40_000, 320_000]);
  });

  it('finds a 2-second clip with four samples', async () => {
    const dense = randomVideo(200, 7, 500);
    const idx = new SequenceIndex(VIDEO_INDEX, 'video');
    idx.add(1, dense);
    idx.add(2, cutVideo(dense, { from: 50, to: 54 }));
    idx.add(3, randomVideo(200, 8, 500));
    expect((await idx.candidates()).map((c) => [c.a, c.b])).toEqual([[1, 2]]);
  });

  it('ignores skipped samples and generic runs shared by many files', async () => {
    const idx = new SequenceIndex(VIDEO_INDEX, 'video');
    const generic = randomVideo(5, 42);
    for (let f = 0; f < 60; f++) {
      const own = randomVideo(30, 100 + f);
      // Every file opens with the same 5 frames (a studio logo).
      own.hashes.set(generic.hashes, 0);
      idx.add(f, own);
    }
    const skipped = randomVideo(30, 5);
    skipped.flags.fill(SAMPLE_SKIP);
    idx.add(999, skipped);
    idx.add(1000, { ...skipped });
    expect((await idx.candidates())).toEqual([]);
  });
});

describe('audio candidates', () => {
  it('finds a clip whose values are partly corrupted', async () => {
    const song = randomAudio(4000, 3);
    const idx = new SequenceIndex(AUDIO_INDEX, 'audio');
    idx.add(1, song);
    idx.add(2, cutAudio(song, 1000, 1500, 3, 0.5));
    idx.add(3, randomAudio(4000, 4));
    const cands = (await idx.candidates());
    expect(cands.map((c) => [c.a, c.b])).toEqual([[1, 2]]);
    expect(Math.abs(cands[0].offsets[0] - 1000 * AUDIO_STEP)).toBeLessThanOrEqual(1000);
  });

  it('finds a 30 s clip when no value survives exactly (cut between Chromaprint frames)', async () => {
    const song = randomAudio(4000, 3);
    const idx = new SequenceIndex(AUDIO_INDEX, 'audio');
    idx.add(1, song);
    // ~242 values, every one 2 bits off: a bit error rate of 6%, as measured on a real cut.
    idx.add(2, cutAudio(song, 2000, 2242, 2, 1));
    const cands = (await idx.candidates());
    expect(cands.map((c) => [c.a, c.b])).toEqual([[1, 2]]);
    expect(Math.abs(cands[0].offsets[0] - 2000 * AUDIO_STEP)).toBeLessThanOrEqual(1000);
  });
});
