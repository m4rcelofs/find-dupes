import ffmpegStatic from 'ffmpeg-static';
import { path as ffprobeInstallerPath } from '@ffprobe-installer/ffprobe';
import { runProcess } from '../util/process.js';

/** Bundled binaries — no system install needed. */
export const FFMPEG = ffmpegStatic as unknown as string;
export const FFPROBE = ffprobeInstallerPath;

export type ProbeStream = {
  index: number;
  codec_type?: string;
  codec_name?: string;
  profile?: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  bits_per_raw_sample?: string;
  color_transfer?: string;
  color_primaries?: string;
  field_order?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  bit_rate?: string;
  channels?: number;
  duration?: string;
  tags?: Record<string, string>;
  disposition?: Record<string, number>;
};

export type ProbeData = {
  streams: ProbeStream[];
  format: { format_name?: string; duration?: string; bit_rate?: string; size?: string; start_time?: string };
};

/** Full ffprobe JSON for a file. */
export const probeMedia = async (path: string): Promise<ProbeData> => {
  const { stdout } = await runProcess(FFPROBE, [
    '-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', path,
  ], { timeoutMs: 2 * 60_000 });
  const data = JSON.parse(stdout.toString('utf8')) as Partial<ProbeData>;
  return { streams: data.streams ?? [], format: data.format ?? {} };
};

/** Duration in seconds from probe data, or undefined when the container does not say. */
export const probeDuration = (data: ProbeData): number | undefined => {
  const d = Number(data.format.duration ?? data.streams.find((s) => s.codec_type === 'video')?.duration);
  return Number.isFinite(d) && d > 0 ? d : undefined;
};

/** Seconds the container's timestamps start at (MPEG-TS often starts at 1.4s). */
export const probeStartTime = (data: ProbeData): number => {
  const t = Number(data.format.start_time);
  return Number.isFinite(t) && t > 0 ? t : 0;
};

/** The main video stream (not cover art), if any. */
export const mainVideoStream = (data: ProbeData): ProbeStream | undefined =>
  data.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
