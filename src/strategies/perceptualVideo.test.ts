import { it, expect, vi, beforeAll, afterAll, describe } from 'vitest';
import sharp from 'sharp';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPerceptualVideoStrategy } from './perceptualVideo.js';
import { renderFilm, makeVariant } from '../testing/media.js';

const FRAME_COUNT = 4;

// Real tiny image buffers — exercises actual dHash code path
let realFrameBuffers: Buffer[];

beforeAll(async () => {
  // Create a 9x8 solid-color PNG in memory (smallest valid sharp input)
  const frameBuffer = await sharp({
    create: { width: 9, height: 8, channels: 3, background: { r: 200, g: 100, b: 50 } },
  })
    .png()
    .toBuffer();
  // Use FRAME_COUNT real frames
  realFrameBuffers = Array(FRAME_COUNT).fill(frameBuffer);
});

const mockExtractFrames = vi.fn(async (_path: string, _count: number) => realFrameBuffers);

it('produces a fingerprint string from real frame buffers', async () => {
  const strategy = createPerceptualVideoStrategy({ extractFrames: mockExtractFrames });
  const result = await strategy.analyze({ path: '/fake/video.mp4', mimeType: 'video/mp4' });
  expect(typeof result.fingerprint).toBe('string');
  expect(result.fingerprint.length).toBeGreaterThan(0);
});

it('fingerprint length is FRAME_COUNT × 16 hex chars', async () => {
  const strategy = createPerceptualVideoStrategy({ extractFrames: mockExtractFrames });
  const result = await strategy.analyze({ path: '/fake/video.mp4', mimeType: 'video/mp4' });
  expect(result.fingerprint.length).toBe(FRAME_COUNT * 16);
});

it('only applies to videos', () => {
  const strategy = createPerceptualVideoStrategy({ extractFrames: mockExtractFrames });
  expect(strategy.supportedMimeTypes.every((m) => m.startsWith('video/'))).toBe(true);
});

it('produces same fingerprint for same input', async () => {
  const strategy = createPerceptualVideoStrategy({ extractFrames: mockExtractFrames });
  const a = await strategy.analyze({ path: '/fake/video.mp4', mimeType: 'video/mp4' });
  const b = await strategy.analyze({ path: '/fake/video.mp4', mimeType: 'video/mp4' });
  expect(a.fingerprint).toBe(b.fingerprint);
});

it('strategy name is perceptualVideo', () => {
  const strategy = createPerceptualVideoStrategy({ extractFrames: mockExtractFrames });
  expect(strategy.name).toBe('perceptualVideo');
});

describe('with ffmpeg', () => {
  let dir: string;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'fd-pv-'));
    await renderFilm(join(dir, 'a.mp4'), dir, { scenes: [5, 5, 5], seed: 3, width: 320, height: 180 });
    await makeVariant(join(dir, 'a.mp4'), join(dir, 'b.mp4'), { vf: 'scale=640:360', crf: 28 });
    await renderFilm(join(dir, 'c.mp4'), dir, { scenes: [5, 5, 5], seed: 4, width: 320, height: 180 });
  }, 120_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const bits = (a: string, b: string) => {
    let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
    let n = 0;
    for (; x; x >>= 1n) n += Number(x & 1n);
    return n;
  };

  it('fingerprints a re-encode close to its source and an unrelated video far from it', async () => {
    const s = createPerceptualVideoStrategy();
    const [a, b, c] = await Promise.all(['a', 'b', 'c'].map((n) => s.analyze({ path: join(dir, `${n}.mp4`), mimeType: 'video/mp4' })));
    expect(a.fingerprint).toHaveLength(64);
    expect(bits(a.fingerprint, b.fingerprint)).toBeLessThanOrEqual(20);
    expect(bits(a.fingerprint, c.fingerprint)).toBeGreaterThan(50);
  }, 60_000);
});
