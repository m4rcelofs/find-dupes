import sharp from 'sharp';
import type { Strategy, StrategyResult, FileInfo } from '../types.js';
import { memo, type MediaContext } from '../media/context.js';
import { probeMedia, probeDuration, FFMPEG, type ProbeData } from '../media/tools.js';
import { runProcess } from '../util/process.js';

/**
 * Number of evenly-spaced frames extracted per video.
 * 4 frames captures opening, two midpoints, and near-end — enough to distinguish
 * different content without slowing scans significantly.
 */
const FRAME_COUNT = 4;

type ExtractFramesFn = (videoPath: string, frameCount: number, durationSec?: number) => Promise<Buffer[]>;

/** One frame at `seconds`, as a tiny PNG; empty when the seek lands past the last frame. */
const grabFrame = async (videoPath: string, seconds: number): Promise<Buffer> => {
  const { stdout } = await runProcess(FFMPEG, [
    '-hide_banner', '-nostdin', '-loglevel', 'error',
    // Input seeking: jumps to the keyframe before `seconds` and decodes only from there.
    '-ss', seconds.toFixed(3), '-i', videoPath,
    '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=9:8', '-c:v', 'png', '-f', 'image2pipe', '-',
  ], { timeoutMs: 60_000, maxStdoutBytes: 1 << 20, allowFailure: true });
  return stdout;
};

/**
 * Frames at 20%, 40%, 60% and 80% of the video (for 4 frames). Each is an input seek, so
 * the cost is a few hundred frames of decoding per point whatever the video's length.
 * (fluent-ffmpeg's `screenshots()`, used before, seeks on the output side and decodes
 * everything from the first mark to the last: 60% of every file.)
 */
const defaultExtractFrames: ExtractFramesFn = async (videoPath, frameCount, durationSec) => {
  const duration = durationSec ?? probeDuration(await probeMedia(videoPath)) ?? 0;
  const frames: Buffer[] = [];
  for (let i = 1; i <= frameCount; i++) {
    let frame = await grabFrame(videoPath, (duration * i) / (frameCount + 1));
    if (!frame.length) frame = await grabFrame(videoPath, 0);
    if (!frame.length) throw new Error('could not decode a video frame');
    frames.push(frame);
  }
  return frames;
};

/**
 * Compute dHash for a single frame buffer.
 * On sharp failure (corrupt frame, unsupported pixel format), logs a warning and
 * returns an all-zero hash so the overall fingerprint remains usable.
 */
const dHashFromBuffer = async (buf: Buffer): Promise<string> => {
  try {
    const { data } = await sharp(buf)
      .resize(9, 8, { fit: 'fill' })
      .grayscale()
      .raw()
      .toBuffer({ resolveWithObject: true });

    let hash = 0n;
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        if (data[row * 9 + col] > data[row * 9 + col + 1]) {
          hash |= 1n << BigInt(row * 8 + col);
        }
      }
    }
    return hash.toString(16).padStart(16, '0');
  } catch (err) {
    console.error('perceptualVideo: failed to dHash frame, using zero hash:', err);
    return '0000000000000000';
  }
};

/**
 * Perceptual video strategy using keyframe dHash.
 *
 * Algorithm:
 * 1. Extract `FRAME_COUNT` evenly-spaced frames via ffmpeg (one input seek each).
 * 2. dHash each frame (same algorithm as `perceptualImage`).
 * 3. Concatenate the per-frame hashes into a single fingerprint.
 *
 * Fingerprint: 64 hex chars = 256 bits (4 frames × 16 chars each).
 * Similarity uses `bits=256` as the denominator in `hammingToSimilarity`.
 *
 * Finds: same video at different resolutions/bitrates, different container formats,
 * re-encoded copies, slightly trimmed versions (if sampled frames overlap).
 * Does not reliably find: heavily edited videos, very short clips (< a few seconds).
 *
 * `extractFrames` is injectable for testing — pass a mock to avoid requiring ffmpeg in CI.
 */
export const createPerceptualVideoStrategy = (
  { extractFrames = defaultExtractFrames, probe = probeMedia }: { extractFrames?: ExtractFramesFn; probe?: (path: string) => Promise<ProbeData> } = {},
): Strategy => ({
  name: 'perceptualVideo',
  // 2: frames by input seeking (PNG) instead of fluent-ffmpeg screenshots (JPEG).
  version: 2,
  supportedMimeTypes: ['video/mp4', 'video/quicktime', 'video/x-msvideo', 'video/x-matroska', 'video/webm', 'video/mpeg', 'video/x-realmedia', 'video/x-realmedia-vbr'],

  analyze: async (file: Pick<FileInfo, 'path' | 'mimeType'>, ctx?: MediaContext): Promise<StrategyResult> => {
    const duration = extractFrames === defaultExtractFrames
      ? probeDuration(await memo(ctx, 'probe', () => probe(file.path)))
      : undefined;
    const frames = await extractFrames(file.path, FRAME_COUNT, duration);
    const hashes = await Promise.all(frames.map(dHashFromBuffer));
    return { fingerprint: hashes.join('') };
  },
});
