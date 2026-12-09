import { it, expect, describe } from 'vitest';
import { hashFrame, hamming64, isLowInformation, popcount32, resampleRegion } from './frameHash.js';

/** Deterministic test picture: a few soft blobs on a gradient, seeded. */
const picture = (w: number, h: number, seed: number): Uint8Array => {
  let s = seed;
  const rnd = () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 2 ** 32);
  const blobs = Array.from({ length: 6 }, () => ({ x: rnd(), y: rnd(), r: 0.08 + rnd() * 0.2, v: rnd() * 200 - 100 }));
  const img = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const fx = x / w;
      const fy = y / h;
      let v = 60 + 80 * fx * (seed % 2 ? 1 : -0.5) + 40 * fy;
      for (const b of blobs) {
        const d = Math.hypot(fx - b.x, (fy - b.y) * (h / w));
        if (d < b.r) v += b.v * (1 - d / b.r);
      }
      img[y * w + x] = Math.max(0, Math.min(255, Math.round(v)));
    }
  }
  return img;
};

const flipH = (img: Uint8Array, w: number, h: number): Uint8Array => {
  const out = new Uint8Array(img.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[y * w + x] = img[y * w + (w - 1 - x)];
  return out;
};

const dist = (a: [number, number], b: [number, number]) => hamming64(a[0], a[1], b[0], b[1]);

describe('hashFrame', () => {
  it('is stable across resolutions', () => {
    const big = picture(192, 108, 7);
    const small = new Uint8Array(96 * 54);
    for (let y = 0; y < 54; y++) for (let x = 0; x < 96; x++) {
      small[y * 96 + x] = Math.round((big[2 * y * 192 + 2 * x] + big[2 * y * 192 + 2 * x + 1] + big[(2 * y + 1) * 192 + 2 * x] + big[(2 * y + 1) * 192 + 2 * x + 1]) / 4);
    }
    expect(dist(hashFrame(big, 192, 108).hash, hashFrame(small, 96, 54).hash)).toBeLessThanOrEqual(4);
  });

  it('separates different pictures', () => {
    const a = hashFrame(picture(96, 54, 1), 96, 54).hash;
    const b = hashFrame(picture(96, 54, 2), 96, 54).hash;
    expect(dist(a, b)).toBeGreaterThan(16);
  });

  it('computes the mirrored hash without a second transform', () => {
    const img = picture(96, 54, 3);
    const direct = hashFrame(img, 96, 54);
    const ofFlipped = hashFrame(flipH(img, 96, 54), 96, 54);
    expect(dist(direct.mirrored, ofFlipped.hash)).toBeLessThanOrEqual(1);
    expect(dist(direct.hash, ofFlipped.mirrored)).toBeLessThanOrEqual(1);
    expect(dist(direct.hash, ofFlipped.hash)).toBeGreaterThan(10);
  });

  it('hashes only the cropped picture area, ignoring black bars', () => {
    const content = picture(96, 40, 4);
    const boxed = new Uint8Array(96 * 54);
    boxed.set(content, 7 * 96);
    const cropped = hashFrame(boxed, 96, 54, { x: 0, y: 7, w: 96, h: 40 }).hash;
    expect(dist(cropped, hashFrame(content, 96, 40).hash)).toBe(0);
    expect(dist(hashFrame(boxed, 96, 54).hash, cropped)).toBeGreaterThan(0);
  });

  it('flags flat frames as low-information', () => {
    expect(isLowInformation(hashFrame(new Uint8Array(96 * 54).fill(16), 96, 54))).toBe(true);
    expect(isLowInformation(hashFrame(picture(96, 54, 5), 96, 54))).toBe(false);
  });

  it('keeps dim, low-contrast shots but not noisy black', () => {
    // A soft horizontal gradient spanning 18 grey levels: stddev ≈ 5.
    const dim = Uint8Array.from({ length: 96 * 54 }, (_, i) => 150 + Math.round(((i % 96) / 95) * 18));
    expect(isLowInformation(hashFrame(dim, 96, 54))).toBe(false);
    // Black with ±2 levels of compression noise.
    let seed = 7;
    const noisyBlack = Uint8Array.from({ length: 96 * 54 }, () => 16 + ((seed = (seed * 1103515245 + 12345) >>> 0) % 5) - 2);
    expect(isLowInformation(hashFrame(noisyBlack, 96, 54))).toBe(true);
  });
});

describe('helpers', () => {
  it('counts bits', () => {
    expect(popcount32(0)).toBe(0);
    expect(popcount32(0xffffffff)).toBe(32);
    expect(popcount32(0b1011)).toBe(3);
  });

  it('area-resamples fractional regions', () => {
    const img = new Uint8Array([0, 100, 200, 100]);
    const out = resampleRegion(img, 2, 2, { x: 0, y: 0, w: 2, h: 2 }, 1);
    expect(out[0]).toBeCloseTo(100);
  });
});
