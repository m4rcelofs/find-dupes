import sharp from 'sharp';
import exifr from 'exifr';
import { createHash } from 'node:crypto';
import type { Strategy, StrategyResult, FileMetadata, FileInfo } from '../types.js';
import { probeMedia, probeDuration, type ProbeData } from '../media/tools.js';
import { memo, type MediaContext } from '../media/context.js';


// RAW camera MIME types (as remapped by fileWalker) — decoded via exifr, not sharp.
const RAW_MIME_TYPES = new Set([
  'image/x-nikon-nef', 'image/x-nikon-nrw',
  'image/x-canon-cr2', 'image/x-canon-cr3',
  'image/x-sony-arw',  'image/x-adobe-dng',
  'image/x-olympus-orf', 'image/x-panasonic-rw2',
  'image/x-fuji-raf',  'image/x-pentax-pef',
  'image/x-samsung-srw', 'image/x-sigma-x3f',
  'image/x-minolta-mrw', 'image/x-leica-rwl',
  'image/x-hasselblad-3fr', 'image/x-mamiya-mef',
  'image/x-epson-erf', 'image/x-kodak-kdc', 'image/x-kodak-dcr',
]);

const extractImageMetadata = async (path: string): Promise<FileMetadata> => {
  const meta = await sharp(path).metadata();
  return {
    width: meta.width,
    height: meta.height,
  };
};

/**
 * Extracts dimensions from RAW camera files via exifr EXIF tags.
 * Sharp cannot decode RAW formats without LibRaw, so we read the embedded
 * EXIF metadata instead. Dimensions reflect the full sensor resolution.
 */
const extractRawMetadata = async (path: string): Promise<FileMetadata> => {
  const tags = await exifr.parse(path, {
    pick: ['ImageWidth', 'ImageHeight', 'ExifImageWidth', 'ExifImageHeight',
           'PixelXDimension', 'PixelYDimension'],
  }) as Record<string, number> | undefined;

  const width = tags?.ImageWidth ?? tags?.ExifImageWidth ?? tags?.PixelXDimension;
  const height = tags?.ImageHeight ?? tags?.ExifImageHeight ?? tags?.PixelYDimension;
  return { width, height };
};

const num = (v: string | number | undefined): number | undefined => {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) && n > 0 ? n : undefined;
};

/** "30000/1001" → 29.97. ffprobe reports "0/0" when unknown. */
const parseRate = (rate: string | undefined): number | undefined => {
  if (!rate) return undefined;
  const [n, d] = rate.split('/').map(Number);
  if (!d || !n) return undefined;
  return Math.round((n / d) * 1000) / 1000;
};

/** Bit depth from pix_fmt ("yuv420p10le" → 10), falling back to bits_per_raw_sample. */
const bitDepthOf = (pixFmt: string | undefined, rawBits: string | undefined): number | undefined => {
  const m = pixFmt?.match(/p(9|10|12|14|16)(le|be)?$/);
  if (m) return Number(m[1]);
  if (pixFmt) return num(rawBits) ?? 8;
  return num(rawBits);
};

const HDR_TRANSFERS: Record<string, 'PQ' | 'HLG'> = { smpte2084: 'PQ', 'arib-std-b67': 'HLG' };

const lang = (tags: Record<string, string> | undefined): string | undefined => {
  const l = tags?.language ?? tags?.LANGUAGE;
  return l && l !== 'und' ? l : undefined;
};

/**
 * Turns ffprobe JSON into FileMetadata. Picks the default video stream (cover-art streams
 * flagged `attached_pic` are not the video), and lists every audio and subtitle track.
 */
export const metadataFromProbe = (data: ProbeData): FileMetadata => {
  const video = data.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
    ?? data.streams.find((s) => s.codec_type === 'video');
  const audio = data.streams.filter((s) => s.codec_type === 'audio');
  const subs = data.streams.filter((s) => s.codec_type === 'subtitle');
  const fieldOrder = video?.field_order;

  const meta: FileMetadata = {
    width: video?.width ?? undefined,
    height: video?.height ?? undefined,
    bitrate: num(data.format.bit_rate) !== undefined ? Math.round(num(data.format.bit_rate)!) : undefined,
    duration: probeDuration(data),
    container: data.format.format_name,
    videoCodec: video?.codec_name,
    videoProfile: video?.profile,
    videoBitrate: num(video?.bit_rate) !== undefined ? Math.round(num(video?.bit_rate)!) : undefined,
    fps: parseRate(video?.avg_frame_rate) ?? parseRate(video?.r_frame_rate),
    pixFmt: video?.pix_fmt,
    bitDepth: video ? bitDepthOf(video.pix_fmt, video.bits_per_raw_sample) : undefined,
    hdr: video?.color_transfer ? HDR_TRANSFERS[video.color_transfer] : undefined,
    colorPrimaries: video?.color_primaries && video.color_primaries !== 'unknown' ? video.color_primaries : undefined,
    interlaced: fieldOrder && fieldOrder !== 'unknown' ? fieldOrder !== 'progressive' : undefined,
    audioTracks: audio.length ? audio.map((a) => ({ codec: a.codec_name, channels: a.channels, lang: lang(a.tags) })) : undefined,
    subtitleLangs: subs.length ? subs.map((s) => lang(s.tags) ?? 'und') : undefined,
  };
  // Drop undefined keys so the stored JSON stays compact.
  return Object.fromEntries(Object.entries(meta).filter(([, v]) => v !== undefined)) as FileMetadata;
};

type ProbeFn = (path: string) => Promise<ProbeData>;

const fingerprintFromMetadata = (meta: FileMetadata): string =>
  createHash('md5').update(JSON.stringify(meta)).digest('hex');

/**
 * Metadata extraction strategy — enrichment only, not used for grouping.
 *
 * Extracts: width, height (images via sharp; RAW files via exifr EXIF tags;
 * videos via ffprobe), and for videos: bitrate, duration, container, codec and profile,
 * frame rate, pixel format and bit depth, HDR transfer (PQ/HLG), colour primaries,
 * interlacing, audio tracks (codec, channels, language) and subtitle languages.
 *
 * Version 2 added the video details; cached v1 results are recomputed automatically.
 *
 * Purpose:
 * - Quality scoring: width/height/bitrate/duration feed `computeQualityScore` to rank
 *   copies within a duplicate group.
 * - UI display: the web UI shows resolution, bitrate, and video length per file.
 *
 * The MD5 fingerprint of the extracted values is stored for caching but never compared
 * between files. Metadata equality is too coarse for deduplication — two photos taken
 * by the same camera at the same settings would match, but they are not duplicates.
 */
export const createMetadataStrategy = ({ probe = probeMedia }: { probe?: ProbeFn } = {}): Strategy => ({
  name: 'metadata',
  version: 2,
  supportedMimeTypes: ['image/*', 'video/*'],

  analyze: async (file: Pick<FileInfo, 'path' | 'mimeType'>, ctx?: MediaContext): Promise<StrategyResult> => {
    const metadata = file.mimeType.startsWith('video/')
      ? metadataFromProbe(await memo(ctx, 'probe', () => probe(file.path)))
      : RAW_MIME_TYPES.has(file.mimeType)
        ? await extractRawMetadata(file.path)
        : await extractImageMetadata(file.path);

    return { fingerprint: fingerprintFromMetadata(metadata), metadata };
  },
});
