import { createHash } from 'node:crypto';
import type { Strategy, StrategyResult, FileInfo, FileMetadata } from '../types.js';
import { memo, type MediaContext } from '../media/context.js';
import { probeMedia, probeDuration, mainVideoStream, FFMPEG, type ProbeData } from '../media/tools.js';
import { runProcess } from '../util/process.js';
import { rowSpectrumDb, estimateNativeHeight, detectBars, type GrayFrame } from '../media/upscale.js';

/** Frames sampled per file, spread across its length. */
const FRAME_POSITIONS = [0.12, 0.3, 0.5, 0.7, 0.88];
/** Below this height upscale detection is not attempted (nothing meaningful to find). */
const MIN_ANALYZED_HEIGHT = 480;

type GrabFn = (path: string, seconds: number, width: number, height: number) => Promise<GrayFrame | undefined>;

/** One full-resolution grayscale frame at `seconds`, via a fast input seek. */
const defaultGrab: GrabFn = async (path, seconds, width, height) => {
  const { stdout } = await runProcess(FFMPEG, [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-ss', seconds.toFixed(3), '-i', path, '-map', '0:v:0', '-frames:v', '1',
    // Force the stream's own size: some files carry a display aspect ratio that would rescale.
    '-vf', `scale=${width}:${height}:flags=neighbor,format=gray`, '-f', 'rawvideo', '-',
  ], { timeoutMs: 120_000, maxStdoutBytes: width * height + 1024 });
  return stdout.length >= width * height ? { data: new Uint8Array(stdout.buffer, stdout.byteOffset, width * height), width, height } : undefined;
};

/**
 * Picture analysis: how much of the frame is picture (black bars removed), and whether the
 * picture looks upscaled from a lower resolution (see `src/media/upscale.ts`).
 *
 * Produces enrichment only — `effectiveWidth`, `effectiveHeight`, `nativeHeightEstimate` —
 * used by quality scoring (an upscaled 4K copy should not beat a true 1080p one) and shown
 * in the report UI. Not a grouping strategy.
 */
export const createVideoQualityStrategy = (
  { grab = defaultGrab, probe = probeMedia }: { grab?: GrabFn; probe?: (path: string) => Promise<ProbeData> } = {},
): Strategy => ({
  name: 'videoQuality',
  version: 1,
  supportedMimeTypes: ['video/*'],

  analyze: async (file: Pick<FileInfo, 'path' | 'mimeType'>, ctx?: MediaContext): Promise<StrategyResult> => {
    const probed = await memo(ctx, 'probe', () => probe(file.path));
    const v = mainVideoStream(probed);
    if (!v?.width || !v.height) return { fingerprint: 'no-video' };
    const duration = probeDuration(probed) ?? 0;
    const positions = duration > 4 ? FRAME_POSITIONS : [0.5];
    const frames: GrayFrame[] = [];
    for (const p of positions) {
      const f = await grab(file.path, Math.max(0, duration * p), v.width, v.height);
      if (f) frames.push(f);
    }
    if (!frames.length) throw new Error('could not decode any frame');

    const bars = detectBars(frames);
    const metadata: FileMetadata = {
      effectiveWidth: bars?.w ?? v.width,
      effectiveHeight: bars?.h ?? v.height,
    };
    if (metadata.effectiveHeight! >= MIN_ANALYZED_HEIGHT) {
      const spectrum = rowSpectrumDb(frames, bars);
      const native = spectrum ? estimateNativeHeight(spectrum, metadata.effectiveHeight!) : undefined;
      if (native) metadata.nativeHeightEstimate = native;
    }
    const fingerprint = createHash('md5').update(JSON.stringify(metadata)).digest('hex');
    return { fingerprint, metadata };
  },
});
