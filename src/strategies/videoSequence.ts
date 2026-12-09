import { createHash } from 'node:crypto';
import type { Strategy, StrategyResult, FileInfo, Sequence } from '../types.js';
import { SAMPLE_SKIP } from '../types.js';
import { memo, type MediaContext } from '../media/context.js';
import { probeMedia, probeDuration, probeStartTime, mainVideoStream, type ProbeData } from '../media/tools.js';
import { extractFrameSamples, SAMPLE_W, SAMPLE_H, type FrameSamples } from '../media/keyframes.js';
import { hashFrame, hamming64, isLowInformation, type FrameHash } from '../media/frameHash.js';

export const VIDEO_MIME_TYPES = ['video/*'];

/** Words per sample in the stored sequence: [hash hi, hash lo, mirrored hi, mirrored lo]. */
export const VIDEO_WORDS = 4;

/** Hash distance between consecutive samples above which we call it a scene cut. */
const CUT_DISTANCE = 24;
/** Mean brightness under which a low-information frame counts as black. */
const BLACK_MEAN = 24;

type SampleFn = (path: string, probe: ProbeData) => Promise<FrameSamples>;

/** The keyframe pass for a file, as stored in the media context under 'frameSamples'. */
export const sampleFrames: SampleFn = (path, probe) => {
  const v = mainVideoStream(probe);
  return extractFrameSamples(path, {
    durationSec: probeDuration(probe),
    sourceWidth: v?.width,
    sourceHeight: v?.height,
    startTime: probeStartTime(probe),
  });
};

/** Merge flagged sample indices into [startMs, endMs] intervals. */
const intervals = (times: readonly number[], flagged: (i: number) => boolean): Array<[number, number]> => {
  const out: Array<[number, number]> = [];
  for (let i = 0; i < times.length; i++) {
    if (!flagged(i)) continue;
    const last = out[out.length - 1];
    if (last && i > 0 && flagged(i - 1)) last[1] = times[i];
    else out.push([times[i], times[i]]);
  }
  return out;
};

/** Build the stored sequence from frame samples. Exported for tests. */
export const sequenceFromSamples = (samples: FrameSamples, durationMs: number): Sequence => {
  const n = samples.times.length;
  const frame = SAMPLE_W * SAMPLE_H;
  const hashes = new Uint32Array(n * VIDEO_WORDS);
  const flags = new Uint8Array(n);
  const info: FrameHash[] = [];

  for (let i = 0; i < n; i++) {
    const px = samples.pixels.subarray(i * frame, (i + 1) * frame);
    const h = hashFrame(px, SAMPLE_W, SAMPLE_H, samples.crop);
    info.push(h);
    hashes.set([h.hash[0], h.hash[1], h.mirrored[0], h.mirrored[1]], i * VIDEO_WORDS);
    if (isLowInformation(h)) flags[i] = SAMPLE_SKIP;
  }

  const cuts: number[] = [];
  for (let i = 1; i < n; i++) {
    if (flags[i] || flags[i - 1]) continue;
    const d = hamming64(hashes[i * 4], hashes[i * 4 + 1], hashes[(i - 1) * 4], hashes[(i - 1) * 4 + 1]);
    if (d > CUT_DISTANCE) cuts.push(samples.times[i]);
  }

  return {
    kind: 'video',
    times: Uint32Array.from(samples.times),
    hashes,
    wordsPerSample: VIDEO_WORDS,
    flags,
    durationMs: Math.round(durationMs || (samples.times[n - 1] ?? 0)),
    extra: {
      mode: samples.mode,
      crop: samples.crop,
      cuts,
      black: intervals(samples.times, (i) => flags[i] === SAMPLE_SKIP && info[i].mean < BLACK_MEAN),
    },
  };
};

/**
 * Video sequence strategy: a perceptual hash for every sampled frame, with timestamps.
 *
 * Unlike `perceptualVideo` (4 frames at fixed relative positions, compared as one value),
 * this keeps the whole series so matching can find where two files line up, including
 * trimmed copies, clips taken from a longer video, and partial overlaps. Frames are hashed
 * with black bars cropped away, and each sample also stores the hash of its mirror image so
 * flipped copies are found too.
 *
 * Grouping is done by the sequence matcher (`src/matching/`), not by Hamming clustering of
 * the fingerprint: the fingerprint here is only a summary for the scan cache.
 */
export const createVideoSequenceStrategy = (
  { sample = sampleFrames, probe = probeMedia }: { sample?: SampleFn; probe?: (path: string) => Promise<ProbeData> } = {},
): Strategy => ({
  name: 'videoSequence',
  readsWholeFile: true,
  version: 1,
  supportedMimeTypes: VIDEO_MIME_TYPES,

  analyze: async (file: Pick<FileInfo, 'path' | 'mimeType'>, ctx?: MediaContext): Promise<StrategyResult> => {
    const probed = await memo(ctx, 'probe', () => probe(file.path));
    if (!mainVideoStream(probed)) return { fingerprint: 'no-video' };
    const samples = await memo(ctx, 'frameSamples', () => sample(file.path, probed));
    const sequence = sequenceFromSamples(samples, (probeDuration(probed) ?? 0) * 1000);
    const digest = createHash('md5').update(Buffer.from(sequence.hashes.buffer)).digest('hex').slice(0, 16);
    return { fingerprint: `${sequence.times.length}:${digest}`, sequence };
  },
});
