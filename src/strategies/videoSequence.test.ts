import { it, expect, describe, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVideoSequenceStrategy, sequenceFromSamples, VIDEO_WORDS } from './videoSequence.js';
import { SAMPLE_W, SAMPLE_H } from '../media/keyframes.js';
import { hamming64 } from '../media/frameHash.js';
import { renderFilm, makeVariant } from '../testing/media.js';
import { SAMPLE_SKIP, type Sequence } from '../types.js';

const frame = (fill: (x: number, y: number) => number) => {
  const f = new Uint8Array(SAMPLE_W * SAMPLE_H);
  for (let y = 0; y < SAMPLE_H; y++) for (let x = 0; x < SAMPLE_W; x++) f[y * SAMPLE_W + x] = fill(x, y);
  return f;
};

describe('sequenceFromSamples', () => {
  it('hashes each frame, flags black frames, and records black intervals', () => {
    const black = frame(() => 5);
    const ramp = frame((x, y) => (x * 2 + y) % 256);
    const blobs = frame((x, y) => ((Math.floor(x / 12) + Math.floor(y / 9)) % 2 ? 200 : 40));
    const pixels = new Uint8Array(4 * black.length);
    [black, black, ramp, blobs].forEach((f, i) => pixels.set(f, i * f.length));
    const seq = sequenceFromSamples({ pixels, times: [0, 1000, 2000, 3000], mode: 'keyframes' }, 4000);
    expect(seq.wordsPerSample).toBe(VIDEO_WORDS);
    expect(seq.hashes.length).toBe(16);
    expect([...seq.flags]).toEqual([SAMPLE_SKIP, SAMPLE_SKIP, 0, 0]);
    expect(seq.extra?.black).toEqual([[0, 1000]]);
    expect(seq.extra?.cuts).toEqual([3000]);
    expect(seq.durationMs).toBe(4000);
  });
});

describe('videoSequence on real video', () => {
  let dir: string;
  const s = createVideoSequenceStrategy();
  let original: Sequence;
  let mirrored: Sequence;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'fd-vseq-'));
    await renderFilm(join(dir, 'film.mp4'), dir, { scenes: [5, 5, 5, 5], seed: 3, width: 320, height: 180 });
    await makeVariant(join(dir, 'film.mp4'), join(dir, 'mirror.mp4'), { vf: 'hflip,scale=640:360,pad=640:480:0:60' });
    original = (await s.analyze({ path: join(dir, 'film.mp4'), mimeType: 'video/mp4' })).sequence!;
    mirrored = (await s.analyze({ path: join(dir, 'mirror.mp4'), mimeType: 'video/mp4' })).sequence!;
  }, 60_000);

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('samples short files densely and detects letterboxing', () => {
    expect(original.times.length).toBeGreaterThanOrEqual(35);
    expect(original.extra?.crop).toBeUndefined();
    expect(mirrored.extra?.crop).toMatchObject({ x: 0, w: 96 });
  });

  it("matches the mirrored copy's flipped hashes, not its plain ones", () => {
    let flippedClose = 0;
    let plainClose = 0;
    const n = Math.min(original.times.length, mirrored.times.length);
    for (let i = 0; i < n; i++) {
      const a = original.hashes.subarray(i * 4);
      const b = mirrored.hashes.subarray(i * 4);
      if (hamming64(a[0], a[1], b[2], b[3]) <= 10) flippedClose++;
      if (hamming64(a[0], a[1], b[0], b[1]) <= 10) plainClose++;
    }
    expect(flippedClose / n).toBeGreaterThan(0.8);
    // Some generated scenes (gradients) are nearly mirror-symmetric and match either way.
    expect(plainClose / n).toBeLessThan(0.4);
    expect(flippedClose).toBeGreaterThan(plainClose * 2);
  });

  it('reports files without a video stream instead of failing', async () => {
    const audioOnly = createVideoSequenceStrategy({ probe: async () => ({ streams: [{ index: 0, codec_type: 'audio' }], format: {} }) });
    expect(await audioOnly.analyze({ path: '/x.mp4', mimeType: 'video/mp4' })).toEqual({ fingerprint: 'no-video' });
  });
});
