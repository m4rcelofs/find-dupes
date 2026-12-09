/**
 * Upscale detection from the horizontal power spectrum of a few frames.
 *
 * A picture upscaled from a lower resolution cannot contain detail above the source's
 * Nyquist frequency: the resampling filter cuts it off, so the spectrum falls 15–30 dB
 * around (source width / picture width) of the band and then sits on a flat floor.
 * Genuine high-resolution footage measured a fall of only 5–8 dB across the whole band.
 *
 * Calibrated on synthetic material only (see the design notes): heavily compressed or
 * filtered genuine footage can also lose its high frequencies, so the UI presents the
 * result as a question ("upscaled from ~720p?") and quality scoring only discounts it.
 */

export type GrayFrame = { data: Uint8Array; width: number; height: number };
export type Rect = { x: number; y: number; w: number; h: number };

/** Spectrum bands across 0 … Nyquist. */
export const BANDS = 64;

/** Standard heights a native-resolution estimate snaps to. */
const STANDARD_HEIGHTS = [240, 288, 360, 480, 540, 576, 720, 900, 1080, 1440, 2160];

const fft = (re: Float64Array, im: Float64Array): void => {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const half = len >> 1;
    for (let k = 0; k < half; k++) {
      const wr = Math.cos(ang * k);
      const wi = Math.sin(ang * k);
      for (let i = k; i < n; i += len) {
        const vr = re[i + half] * wr - im[i + half] * wi;
        const vi = re[i + half] * wi + im[i + half] * wr;
        re[i + half] = re[i] - vr;
        im[i + half] = im[i] - vi;
        re[i] += vr;
        im[i] += vi;
      }
    }
  }
};

/**
 * Mean horizontal power spectrum of the cropped region of each frame, in `BANDS` bands,
 * as dB. Uses Hann-windowed row segments of the largest power-of-two width that fits.
 * Returns undefined when the region is too narrow to analyze.
 */
export const rowSpectrumDb = (frames: GrayFrame[], crop?: Rect): Float64Array | undefined => {
  if (!frames.length) return undefined;
  const region = crop ?? { x: 0, y: 0, w: frames[0].width, h: frames[0].height };
  let n = 1;
  while (n * 2 <= region.w) n *= 2;
  if (n < 256) return undefined;
  const hann = Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)));
  const power = new Float64Array(n / 2);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  const starts = region.w - n > 8 ? [region.x, region.x + region.w - n] : [region.x];
  const rowStep = Math.max(1, Math.floor(region.h / 270));
  for (const f of frames) {
    for (let y = region.y; y < region.y + region.h; y += rowStep) {
      for (const x0 of starts) {
        const row = y * f.width + x0;
        let mean = 0;
        for (let i = 0; i < n; i++) mean += f.data[row + i];
        mean /= n;
        for (let i = 0; i < n; i++) {
          re[i] = (f.data[row + i] - mean) * hann[i];
          im[i] = 0;
        }
        fft(re, im);
        for (let k = 0; k < n / 2; k++) power[k] += re[k] * re[k] + im[k] * im[k];
      }
    }
  }
  const per = n / 2 / BANDS;
  const bands = new Float64Array(BANDS);
  for (let b = 0; b < BANDS; b++) {
    let s = 0;
    for (let k = b * per; k < (b + 1) * per; k++) s += power[k];
    bands[b] = 10 * Math.log10(s / per + 1e-9);
  }
  return bands;
};

const mean = (a: ArrayLike<number>, from: number, to: number) => {
  let s = 0;
  for (let i = from; i < to; i++) s += a[i];
  return s / (to - from);
};

export type RollOff = {
  /** Level of the mid-frequency plateau and of the high-frequency floor (dB). */
  plateauDb: number;
  floorDb: number;
  /** Fractions of the band where the fall starts (−3 dB), reaches −6 dB, crosses halfway, and reaches the floor. */
  start: number;
  minus6: number;
  mid: number;
  end: number;
  /** Spread of the floor after the fall (dB): a cut-off leaves it flat. */
  floorSpreadDb: number;
};

/** Shape of the spectrum's fall from its mid-frequency plateau to its high-frequency floor. */
export const measureRollOff = (bands: Float64Array): RollOff => {
  const B = bands.length;
  const smooth = Float64Array.from(bands, (_, i) => mean(bands, Math.max(0, i - 1), Math.min(B, i + 2)));
  const plateauBands = Array.from(smooth.subarray(Math.round(B * 0.12), Math.round(B * 0.25))).sort((x, y) => x - y);
  const plateauDb = plateauBands[plateauBands.length >> 1];
  const floorDb = mean(smooth, Math.round(B * 0.9), B);
  const from = Math.round(B * 0.12);
  const firstBelow = (level: number) => {
    for (let b = from; b < B; b++) if (smooth[b] <= level) return b / B;
    return 1;
  };
  const end = firstBelow(floorDb + 3);
  const after = smooth.subarray(Math.min(B - 1, Math.round(end * B)));
  return {
    plateauDb,
    floorDb,
    start: firstBelow(plateauDb - 3),
    minus6: firstBelow(plateauDb - 6),
    mid: firstBelow((plateauDb + floorDb) / 2),
    end,
    floorSpreadDb: Math.max(...after) - Math.min(...after),
  };
};

/** Smallest plateau-to-floor fall (dB) treated as a cut-off. Genuine footage measured 5–8 dB. */
export const MIN_FALL_DB = 15;

/**
 * Native height estimate for a picture `height` lines tall, or undefined when the spectrum
 * shows no clear cut-off.
 *
 * A cut-off is a large fall (≥ MIN_FALL_DB) completed within 60% of the band and followed by
 * a flat floor. Where exactly the source's Nyquist frequency sits inside the fall depends on
 * the upscaler: soft kernels (bicubic) are already −6 dB below it, sharp ones (Lanczos) cross
 * halfway above it. The average of those two points, snapped to the nearest standard
 * height, was right for bicubic, Lanczos and letterboxed test material.
 */
export const estimateNativeHeight = (bands: Float64Array, height: number): number | undefined => {
  const r = measureRollOff(bands);
  if (r.plateauDb - r.floorDb < MIN_FALL_DB) return undefined;
  if (r.end - r.start > 0.6 || r.mid > 0.85 || r.floorSpreadDb > 6) return undefined;
  const raw = ((r.minus6 + r.mid) / 2) * height;
  const nearest = STANDARD_HEIGHTS.reduce((p, c) => (Math.abs(c - raw) < Math.abs(p - raw) ? c : p));
  const estimate = Math.abs(nearest - raw) <= raw * 0.15 ? nearest : Math.round(raw / 8) * 8;
  return estimate < height * 0.9 ? estimate : undefined;
};

/**
 * Black-bar crop shared by all frames: rows/columns whose mean luma stays under `limit` in
 * every frame are trimmed from each edge.
 */
export const detectBars = (frames: GrayFrame[], limit = 24): Rect | undefined => {
  if (!frames.length) return undefined;
  const { width, height } = frames[0];
  const rowDark = (y: number) => frames.every((f) => {
    let s = 0;
    for (let x = 0; x < width; x += 2) s += f.data[y * width + x];
    return s / Math.ceil(width / 2) < limit;
  });
  const colDark = (x: number) => frames.every((f) => {
    let s = 0;
    for (let y = 0; y < height; y += 2) s += f.data[y * width + x];
    return s / Math.ceil(height / 2) < limit;
  });
  let top = 0;
  while (top < height / 2 && rowDark(top)) top++;
  let bottom = height;
  while (bottom > height / 2 && rowDark(bottom - 1)) bottom--;
  let left = 0;
  while (left < width / 2 && colDark(left)) left++;
  let right = width;
  while (right > width / 2 && colDark(right - 1)) right--;
  // A fully dark frame set says nothing about bars.
  if (bottom - top < height * 0.2 || right - left < width * 0.2) return undefined;
  // Round inwards to even sizes, like encoders crop.
  const rect = { x: left, y: top, w: (right - left) & ~1, h: (bottom - top) & ~1 };
  return rect.w === width && rect.h === height ? undefined : rect;
};
