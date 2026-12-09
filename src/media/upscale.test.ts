import { it, expect, describe } from 'vitest';
import sharp from 'sharp';
import { rowSpectrumDb, estimateNativeHeight, detectBars, measureRollOff, type GrayFrame } from './upscale.js';

/** Smoothed random texture: detail at all scales, like real footage. */
const texture = (w: number, h: number, seed: number): Uint8Array => {
  let s = seed;
  const rnd = () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 2 ** 32);
  const out = new Uint8Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = 128 + (rnd() - 0.5) * 120 + 40 * Math.sin(i / 37);
  return out;
};

const upscale = async (src: Uint8Array, w: number, h: number, W: number, H: number): Promise<GrayFrame> => {
  const data = await sharp(Buffer.from(src), { raw: { width: w, height: h, channels: 1 } })
    .resize(W, H, { kernel: 'lanczos3' }).extractChannel(0).raw().toBuffer();
  return { data: new Uint8Array(data), width: W, height: H };
};

describe('upscale detection', () => {
  it('does not flag genuine full-resolution detail', () => {
    const frames = [1, 2].map((seed) => ({ data: texture(1536, 864, seed), width: 1536, height: 864 }));
    const bands = rowSpectrumDb(frames)!;
    expect(estimateNativeHeight(bands, 864)).toBeUndefined();
  });

  it('estimates the source height of an upscaled picture', async () => {
    const frames = await Promise.all([1, 2].map((seed) => upscale(texture(512, 288, seed), 512, 288, 1536, 864)));
    const bands = rowSpectrumDb(frames)!;
    const r = measureRollOff(bands);
    expect(r.plateauDb - r.floorDb).toBeGreaterThan(15);
    // Exact for the ffmpeg-encoded upscales in calibration; within one standard step here.
    expect([288, 360]).toContain(estimateNativeHeight(bands, 864));
  });

  it('refuses regions too narrow to analyze', () => {
    expect(rowSpectrumDb([{ data: new Uint8Array(200 * 100), width: 200, height: 100 }])).toBeUndefined();
  });
});

describe('detectBars', () => {
  it('finds letterbox bars shared by every frame', () => {
    const W = 320;
    const H = 240;
    const frame = (seed: number): GrayFrame => {
      const data = new Uint8Array(W * H);
      data.set(texture(W, 180, seed), 30 * W);
      return { data, width: W, height: H };
    };
    expect(detectBars([frame(1), frame(2)])).toEqual({ x: 0, y: 30, w: 320, h: 180 });
  });

  it('ignores frames that are entirely dark', () => {
    expect(detectBars([{ data: new Uint8Array(320 * 240), width: 320, height: 240 }])).toBeUndefined();
  });
});
