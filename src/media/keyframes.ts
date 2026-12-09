import { FFMPEG } from './tools.js';
import { runProcess, mediaTimeoutMs, type RunOptions, type ProcessResult } from '../util/process.js';
import type { Rect } from './frameHash.js';

/** Size every sampled frame is scaled to. Tiny on purpose: hashes only need 32×32. */
export const SAMPLE_W = 96;
export const SAMPLE_H = 54;
const FRAME_BYTES = SAMPLE_W * SAMPLE_H;

/** Most samples kept per file. A 3h film at one keyframe per 2.7s stays under this. */
export const MAX_SAMPLES = 4000;

/** Files shorter than this are fully decoded: cheap, and short clips need dense samples. */
const SHORT_FILE_SECONDS = 120;
/** Keyframe pass is redone with full decoding when it yields fewer samples than one per this many seconds. */
const SPARSE_KEYFRAME_SECONDS = 15;

export type FrameSamples = {
  /** Concatenated SAMPLE_W×SAMPLE_H grayscale frames. */
  pixels: Uint8Array;
  /** Presentation time of each frame, milliseconds from the start of the file. */
  times: number[];
  /** Picture area without black bars, in sample (96×54) coordinates. Undefined when there are no bars. */
  crop?: Rect;
  /** The same area in source pixels. */
  sourceCrop?: Rect;
  /** How the frames were obtained: keyframes only, or decoding every frame. */
  mode: 'keyframes' | 'decode';
};

export type RunFn = (cmd: string, args: string[], opts?: RunOptions) => Promise<ProcessResult>;

type ExtractOptions = {
  durationSec?: number;
  /** Source picture size, used to map cropdetect's pixel box into sample coordinates. */
  sourceWidth?: number;
  sourceHeight?: number;
  /** Seconds the container's timestamps start at; subtracted so times start near 0. */
  startTime?: number;
  run?: RunFn;
};

const ffmpegArgs = (path: string, keyframesOnly: boolean, minIntervalSec: number): string[] => [
  '-hide_banner', '-nostdin', '-nostats',
  ...(keyframesOnly ? ['-skip_frame', 'nokey'] : []),
  '-i', path,
  '-map', '0:v:0', '-an', '-sn', '-dn',
  '-vf', [
    // At most one frame per interval: intra-only codecs (ProRes, MJPEG, DV) make every frame a keyframe.
    `select='isnan(prev_selected_t)+gte(t-prev_selected_t\\,${minIntervalSec})'`,
    // Per-frame black-bar detection; reported on stderr, does not alter the frame.
    'cropdetect=limit=0.1:round=2:reset=1:skip=0',
    `scale=${SAMPLE_W}:${SAMPLE_H}:flags=area`,
    'format=gray',
    'showinfo',
  ].join(','),
  '-fps_mode', 'passthrough',
  '-f', 'rawvideo', '-',
];

/** Frame timestamps from showinfo, in output order. */
export const parseShowinfoTimes = (stderr: string): number[] => {
  const times: number[] = [];
  const re = /Parsed_showinfo[^\n]*?\bn:\s*\d+[^\n]*?pts_time:\s*(-?[\d.eE+-]+)/g;
  for (let m = re.exec(stderr); m; m = re.exec(stderr)) times.push(Number(m[1]));
  return times;
};

/**
 * The most common crop box reported by cropdetect, in source pixels. Takes the mode rather
 * than the union so a single bright title card does not undo the crop for the whole film,
 * and ignores boxes covering under 20% of the frame (dark scenes look like all border).
 */
export const parseCropMode = (stderr: string, sourceWidth?: number, sourceHeight?: number): Rect | undefined => {
  const counts = new Map<string, number>();
  const re = /crop=(\d+):(\d+):(\d+):(\d+)/g;
  for (let m = re.exec(stderr); m; m = re.exec(stderr)) {
    const [w, h] = [Number(m[1]), Number(m[2])];
    if (w <= 0 || h <= 0) continue;
    if (sourceWidth && sourceHeight && w * h < 0.2 * sourceWidth * sourceHeight) continue;
    counts.set(`${m[1]}:${m[2]}:${m[3]}:${m[4]}`, (counts.get(`${m[1]}:${m[2]}:${m[3]}:${m[4]}`) ?? 0) + 1);
  }
  let best: string | undefined;
  let bestCount = 0;
  for (const [k, c] of counts) if (c > bestCount) [best, bestCount] = [k, c];
  if (!best) return undefined;
  const [w, h, x, y] = best.split(':').map(Number);
  return { x, y, w, h };
};

/** Map a source-pixel crop box into sample coordinates; undefined when it removes (almost) nothing. */
export const cropToSample = (crop: Rect | undefined, sourceWidth?: number, sourceHeight?: number): Rect | undefined => {
  if (!crop || !sourceWidth || !sourceHeight) return undefined;
  if (crop.w >= sourceWidth * 0.98 && crop.h >= sourceHeight * 0.98) return undefined;
  const sx = SAMPLE_W / sourceWidth;
  const sy = SAMPLE_H / sourceHeight;
  return { x: crop.x * sx, y: crop.y * sy, w: crop.w * sx, h: crop.h * sy };
};

const runPass = async (path: string, keyframesOnly: boolean, interval: number, opts: ExtractOptions) => {
  const run = opts.run ?? runProcess;
  const { stdout, stderr } = await run(FFMPEG, ffmpegArgs(path, keyframesOnly, interval), {
    // Keyframe-only passes are fast; full decodes get far more time.
    timeoutMs: mediaTimeoutMs(opts.durationSec, keyframesOnly ? 50 : 400),
    maxStdoutBytes: (MAX_SAMPLES * 2 + 16) * FRAME_BYTES,
  });
  const times = parseShowinfoTimes(stderr);
  const count = Math.min(times.length, Math.floor(stdout.length / FRAME_BYTES));
  const start = opts.startTime ?? 0;
  return {
    pixels: new Uint8Array(stdout.buffer, stdout.byteOffset, count * FRAME_BYTES),
    times: times.slice(0, count).map((t) => Math.max(0, Math.round((t - start) * 1000))),
    crop: parseCropMode(stderr, opts.sourceWidth, opts.sourceHeight),
  };
};

/**
 * Samples small grayscale frames across a whole video with one ffmpeg run.
 *
 * Long files decode keyframes only (`-skip_frame nokey`), which skips 95–99% of the decoding
 * work: encoders put keyframes every few seconds and at scene cuts, which is where matching
 * needs them. (Not `nointra`: with it ffmpeg attaches wrong timestamps to the frames it keeps,
 * so samples land seconds away from where they really are.) Short files, and files whose keyframes are too sparse to match on, are fully
 * decoded and sampled at a fixed interval instead.
 */
export const extractFrameSamples = async (path: string, opts: ExtractOptions = {}): Promise<FrameSamples> => {
  const duration = opts.durationSec ?? 0;
  const capInterval = duration / MAX_SAMPLES;

  const finish = (r: Awaited<ReturnType<typeof runPass>>, mode: FrameSamples['mode']): FrameSamples => {
    const crop = cropToSample(r.crop, opts.sourceWidth, opts.sourceHeight);
    return { pixels: r.pixels, times: r.times, mode, ...(crop ? { crop, sourceCrop: r.crop } : {}) };
  };

  if (duration > 0 && duration < SHORT_FILE_SECONDS) {
    return finish(await runPass(path, false, Math.max(0.5, capInterval), opts), 'decode');
  }

  const r = await runPass(path, true, Math.max(1, capInterval), opts);
  if (duration > 0 && r.times.length < duration / SPARSE_KEYFRAME_SECONDS) {
    return finish(await runPass(path, false, Math.max(2, capInterval), opts), 'decode');
  }
  return finish(r, 'keyframes');
};
