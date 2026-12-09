import { createHash } from 'node:crypto';
import type { Strategy, StrategyResult, FileInfo, Sequence } from '../types.js';
import { SAMPLE_SKIP } from '../types.js';
import { memo, type MediaContext } from '../media/context.js';
import { probeMedia, probeDuration, probeStartTime, mainVideoStream, FFMPEG, type ProbeData } from '../media/tools.js';
import { runProcess, mediaTimeoutMs } from '../util/process.js';
import { parseShowinfoTimes } from '../media/keyframes.js';
import { CLIP_SIZE, simHash, ensureClipModel, createClipEmbedder, type Embedder } from '../media/clip.js';
import { sampleFrames } from './videoSequence.js';
import type { Rect } from '../media/frameHash.js';

/** Seconds between embedded frames in long files, and the most frames embedded per file. */
const LONG_INTERVAL = 5;
const SHORT_INTERVAL = 1;
const SHORT_FILE_SECONDS = 120;
const MAX_FRAMES = 600;

type RgbFrames = { frames: Uint8Array[]; times: number[] };
type GrabFn = (path: string, o: { duration?: number; crop?: Rect; startTime: number }) => Promise<RgbFrames>;

/**
 * RGB 224×224 frames for CLIP: picture area only, short side scaled to 224 and centre-cropped
 * (CLIP's own preprocessing). Long files decode keyframes only.
 */
const defaultGrab: GrabFn = async (path, { duration = 0, crop, startTime }) => {
  const short = duration > 0 && duration < SHORT_FILE_SECONDS;
  const interval = Math.max(short ? SHORT_INTERVAL : LONG_INTERVAL, duration / MAX_FRAMES);
  const vf = [
    `select='isnan(prev_selected_t)+gte(t-prev_selected_t\\,${interval})'`,
    crop ? `crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}` : '',
    `scale='if(gt(iw,ih),-2,${CLIP_SIZE})':'if(gt(iw,ih),${CLIP_SIZE},-2)':flags=bicubic`,
    `crop=${CLIP_SIZE}:${CLIP_SIZE}`,
    'format=rgb24',
    'showinfo',
  ].filter(Boolean).join(',');
  const { stdout, stderr } = await runProcess(FFMPEG, [
    '-hide_banner', '-nostdin', '-nostats', ...(short ? [] : ['-skip_frame', 'nokey']),
    '-i', path, '-map', '0:v:0', '-an', '-sn', '-vf', vf, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-',
  ], { timeoutMs: mediaTimeoutMs(duration, short ? 400 : 60), maxStdoutBytes: (MAX_FRAMES * 2 + 8) * CLIP_SIZE * CLIP_SIZE * 3 });
  const size = CLIP_SIZE * CLIP_SIZE * 3;
  const times = parseShowinfoTimes(stderr);
  const n = Math.min(times.length, Math.floor(stdout.length / size));
  return {
    frames: Array.from({ length: n }, (_, i) => new Uint8Array(stdout.buffer, stdout.byteOffset + i * size, size)),
    times: times.slice(0, n).map((t) => Math.max(0, Math.round((t - startTime) * 1000))),
  };
};

/** Luma spread of an RGB frame: flat frames (black, white, solid colour) carry no meaning. */
const lumaStddev = (rgb: Uint8Array): number => {
  let sum = 0;
  let sq = 0;
  const n = rgb.length / 3;
  for (let i = 0; i < rgb.length; i += 3) {
    const y = 0.299 * rgb[i] + 0.587 * rgb[i + 1] + 0.114 * rgb[i + 2];
    sum += y;
    sq += y * y;
  }
  const mean = sum / n;
  return Math.sqrt(Math.max(0, sq / n - mean * mean));
};

let sharedEmbedder: Promise<Embedder> | undefined;
/** One model session per process, created on first use (downloads the model if needed). */
const defaultEmbedder = (): Promise<Embedder> =>
  (sharedEmbedder ??= ensureClipModel(undefined, fetch, (m) => process.stderr.write(`\n${m}\n`)).then((p) => createClipEmbedder(p)));

/**
 * Semantic video strategy: CLIP embeddings of frames every few seconds, as 64-bit SimHashes,
 * matched as a time series like `videoSequence`. Finds copies that perceptual hashes miss:
 * re-graded, watermarked, overlaid, mirrored or re-framed versions. The slowest strategy
 * (needs the model and roughly a second of CPU per ten frames).
 */
export const createSemanticVideoStrategy = (
  { embed, grab = defaultGrab, probe = probeMedia }: { embed?: Embedder; grab?: GrabFn; probe?: (path: string) => Promise<ProbeData> } = {},
): Strategy => ({
  name: 'semanticVideo',
  version: 1,
  supportedMimeTypes: ['video/*'],

  analyze: async (file: Pick<FileInfo, 'path' | 'mimeType'>, ctx?: MediaContext): Promise<StrategyResult> => {
    const probed = await memo(ctx, 'probe', () => probe(file.path));
    if (!mainVideoStream(probed)) return { fingerprint: 'no-video' };
    const duration = probeDuration(probed);
    // Reuse the keyframe pass's black-bar crop (shared with videoSequence through the context).
    const samples = await memo(ctx, 'frameSamples', () => sampleFrames(file.path, probed)).catch(() => undefined);
    const { frames, times } = await grab(file.path, { duration, crop: samples?.sourceCrop, startTime: probeStartTime(probed) });
    if (!frames.length) return { fingerprint: 'no-frames' };

    const embeddings = await (embed ? Promise.resolve(embed) : defaultEmbedder()).then((e) => e(frames));
    const hashes = new Uint32Array(frames.length * 2);
    const flags = new Uint8Array(frames.length);
    embeddings.forEach((e, i) => {
      const [hi, lo] = simHash(e);
      hashes[i * 2] = hi;
      hashes[i * 2 + 1] = lo;
      if (lumaStddev(frames[i]) < 6) flags[i] = SAMPLE_SKIP;
    });
    const sequence: Sequence = {
      kind: 'semantic',
      times: Uint32Array.from(times),
      hashes,
      wordsPerSample: 2,
      flags,
      durationMs: Math.round((duration ?? 0) * 1000) || (times[times.length - 1] ?? 0),
    };
    const digest = createHash('md5').update(Buffer.from(hashes.buffer)).digest('hex').slice(0, 16);
    return { fingerprint: `${times.length}:${digest}`, sequence };
  },
});
