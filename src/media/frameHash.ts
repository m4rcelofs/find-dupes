/**
 * Perceptual hashing of small grayscale frames, for video sequence matching.
 *
 * Frames arrive as tiny 8-bit grayscale rasters (the keyframe pass scales to 96×54). Each is
 * cropped to the picture area (black bars removed), area-resampled to 32×32, and hashed with
 * a DCT pHash: the 8×8 lowest-frequency coefficients, one bit each for "above the median".
 *
 * The same coefficients also give the hash of the horizontally mirrored frame for free:
 * flipping a row left↔right negates every odd horizontal frequency of the DCT-II, so the
 * mirrored hash is computed from (-1)^u · C(u, v) with no second transform.
 */

export type Rect = { x: number; y: number; w: number; h: number };

/** Edge length of the square the frame is resampled to before the DCT. */
const N = 32;
/** Low-frequency block kept from the DCT. 8×8 = 64 bits. */
const K = 8;

// COS[u * N + x] = cos((2x + 1) · u · π / 2N), for the K lowest frequencies.
const COS = (() => {
  const t = new Float64Array(K * N);
  for (let u = 0; u < K; u++) {
    for (let x = 0; x < N; x++) t[u * N + x] = Math.cos(((2 * x + 1) * u * Math.PI) / (2 * N));
  }
  return t;
})();

/**
 * Area-average resample of `rect` (in source pixels, may be fractional) of an 8-bit grayscale
 * raster to an N×N float grid. Box filtering keeps the result stable across source sizes.
 */
export const resampleRegion = (src: Uint8Array, srcW: number, srcH: number, rect: Rect, size = N): Float64Array => {
  const out = new Float64Array(size * size);
  const x0 = Math.max(0, rect.x);
  const y0 = Math.max(0, rect.y);
  const x1 = Math.min(srcW, rect.x + rect.w);
  const y1 = Math.min(srcH, rect.y + rect.h);
  const cw = (x1 - x0) / size;
  const ch = (y1 - y0) / size;
  for (let oy = 0; oy < size; oy++) {
    const sy0 = y0 + oy * ch;
    const sy1 = sy0 + ch;
    for (let ox = 0; ox < size; ox++) {
      const sx0 = x0 + ox * cw;
      const sx1 = sx0 + cw;
      let sum = 0;
      let area = 0;
      for (let y = Math.floor(sy0); y < Math.ceil(sy1) && y < srcH; y++) {
        const wy = Math.min(sy1, y + 1) - Math.max(sy0, y);
        if (wy <= 0) continue;
        const row = y * srcW;
        for (let x = Math.floor(sx0); x < Math.ceil(sx1) && x < srcW; x++) {
          const wx = Math.min(sx1, x + 1) - Math.max(sx0, x);
          if (wx <= 0) continue;
          sum += src[row + x] * wx * wy;
          area += wx * wy;
        }
      }
      out[oy * size + ox] = area > 0 ? sum / area : 0;
    }
  }
  return out;
};

/** The K×K lowest DCT-II coefficients of an N×N grid, as coef[v * K + u] (u horizontal). */
const lowDct = (g: Float64Array): Float64Array => {
  // Separable: rows first (horizontal frequencies), then columns.
  const rows = new Float64Array(N * K);
  for (let y = 0; y < N; y++) {
    for (let u = 0; u < K; u++) {
      let s = 0;
      for (let x = 0; x < N; x++) s += g[y * N + x] * COS[u * N + x];
      rows[y * K + u] = s;
    }
  }
  const coef = new Float64Array(K * K);
  for (let v = 0; v < K; v++) {
    for (let u = 0; u < K; u++) {
      let s = 0;
      for (let y = 0; y < N; y++) s += rows[y * K + u] * COS[v * N + y];
      coef[v * K + u] = s;
    }
  }
  return coef;
};

/** 64 bits: bit i set when coef[i] exceeds the median of the AC coefficients. Returned as [hi, lo]. */
const bitsAboveMedian = (coef: Float64Array): [number, number] => {
  const ac = Array.from(coef.subarray(1)).sort((a, b) => a - b);
  const median = (ac[31] + ac[32]) / 2;
  let hi = 0;
  let lo = 0;
  for (let i = 0; i < 64; i++) {
    if (coef[i] > median) {
      if (i < 32) lo |= 1 << i;
      else hi |= 1 << (i - 32);
    }
  }
  return [hi >>> 0, lo >>> 0];
};

export type FrameHash = {
  /** pHash of the frame, as two 32-bit words [hi, lo]. */
  hash: [number, number];
  /** pHash of the horizontally mirrored frame. */
  mirrored: [number, number];
  mean: number;
  stddev: number;
};

/** Hash one region of a grayscale raster. */
export const hashFrame = (src: Uint8Array, srcW: number, srcH: number, rect: Rect = { x: 0, y: 0, w: srcW, h: srcH }): FrameHash => {
  const g = resampleRegion(src, srcW, srcH, rect);
  let sum = 0;
  let sq = 0;
  for (let i = 0; i < g.length; i++) {
    sum += g[i];
    sq += g[i] * g[i];
  }
  const mean = sum / g.length;
  const stddev = Math.sqrt(Math.max(0, sq / g.length - mean * mean));

  const coef = lowDct(g);
  const flipped = new Float64Array(coef);
  for (let v = 0; v < K; v++) {
    for (let u = 1; u < K; u += 2) flipped[v * K + u] = -flipped[v * K + u];
  }
  return { hash: bitsAboveMedian(coef), mirrored: bitsAboveMedian(flipped), mean, stddev };
};

/**
 * True for frames that carry too little picture to identify anything: black, white or flat.
 * Their hashes are noise around the median and would match every other flat frame.
 * The cut-off is low on purpose: black with compression noise sits under 3, while dim,
 * low-contrast shots (night, fog, soft gradients) at 4–6 still hash stably.
 */
export const isLowInformation = (h: Pick<FrameHash, 'mean' | 'stddev'>): boolean => h.stddev < 3;

export const popcount32 = (x: number): number => {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  x = (x + (x >>> 4)) & 0x0f0f0f0f;
  return Math.imul(x, 0x01010101) >>> 24;
};

export const hamming64 = (aHi: number, aLo: number, bHi: number, bLo: number): number =>
  popcount32((aHi ^ bHi) >>> 0) + popcount32((aLo ^ bLo) >>> 0);
