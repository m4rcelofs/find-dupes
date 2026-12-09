import { FFMPEG } from './tools.js';
import { runProcess } from '../util/process.js';

export type MeasureInput = {
  path: string;
  /** Where the compared stretch starts in this file (seconds). */
  start: number;
  /** Picture area to keep (black bars cropped, centred), in source pixels. */
  cropWidth?: number;
  cropHeight?: number;
  /** Flip horizontally before comparing (a mirrored copy). */
  mirrored?: boolean;
};

export type MeasureOptions = {
  reference: MeasureInput;
  distorted: MeasureInput;
  seconds: number;
  /** Size both pictures are compared at: the reference's picture area. */
  width: number;
  height: number;
  vmaf?: boolean;
  timeoutMs?: number;
};

export type Measurement = { ssim?: number; vmaf?: number };

const chain = (m: MeasureInput, w: number, h: number) => [
  m.cropWidth && m.cropHeight ? `crop=${m.cropWidth}:${m.cropHeight}` : '',
  m.mirrored ? 'hflip' : '',
  `scale=${w}:${h}:flags=bicubic`,
  'fps=24',
  'setpts=PTS-STARTPTS',
  'format=yuv420p',
].filter(Boolean).join(',');

/** Parse SSIM ("All:0.95") and VMAF ("VMAF score: 93.1") from ffmpeg stderr. */
export const parseMeasurement = (stderr: string): Measurement => {
  const ssim = stderr.match(/SSIM Y:[\d.]+.*?All:([\d.]+)/);
  const vmaf = stderr.match(/VMAF score[:=]\s*([\d.]+)/);
  return {
    ...(ssim ? { ssim: Number(ssim[1]) } : {}),
    ...(vmaf ? { vmaf: Number(vmaf[1]) } : {}),
  };
};

/**
 * SSIM (and VMAF when requested) of `distorted` against `reference` over one aligned stretch,
 * both cropped to their picture area and scaled to the reference's size, in one ffmpeg run.
 * ffmpeg's libvmaf takes the distorted stream first.
 */
export const measurePair = async (o: MeasureOptions): Promise<Measurement> => {
  const { reference: r, distorted: d, seconds, width, height } = o;
  const graph = o.vmaf
    ? `[0:v]${chain(d, width, height)},split[d1][d2];[1:v]${chain(r, width, height)},split[r1][r2];[d1][r1]libvmaf=n_threads=4:n_subsample=2;[d2][r2]ssim`
    : `[0:v]${chain(d, width, height)}[d];[1:v]${chain(r, width, height)}[r];[d][r]ssim`;
  const { stderr } = await runProcess(FFMPEG, [
    '-hide_banner', '-nostdin',
    '-ss', d.start.toFixed(3), '-t', String(seconds), '-i', d.path,
    '-ss', r.start.toFixed(3), '-t', String(seconds), '-i', r.path,
    '-lavfi', graph, '-f', 'null', '-',
  ], { timeoutMs: o.timeoutMs ?? 5 * 60_000 });
  return parseMeasurement(stderr);
};
