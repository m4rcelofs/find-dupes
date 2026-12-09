import type { FileMetadata } from '../../../../types.js';

/** 75 → "1:15", 4000 → "1:06:40". */
export const formatDuration = (secs?: number): string | null => {
  if (secs === undefined || secs === null || !Number.isFinite(secs)) return null;
  const total = Math.floor(secs);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = s.toString().padStart(2, '0');
  return h > 0 ? `${h}:${m.toString().padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};

const CODEC_NAMES: Record<string, string> = {
  h264: 'H.264', hevc: 'HEVC', av1: 'AV1', vp9: 'VP9', vp8: 'VP8', mpeg4: 'MPEG-4',
  mpeg2video: 'MPEG-2', mpeg1video: 'MPEG-1', prores: 'ProRes', wmv3: 'WMV9', msmpeg4v3: 'DivX 3',
};

export const codecName = (codec?: string): string | undefined =>
  codec ? CODEC_NAMES[codec] ?? codec.toUpperCase() : undefined;

/** 6 → "5.1", 8 → "7.1", 2 → "stereo", 1 → "mono". */
export const channelLayout = (channels?: number): string | undefined => {
  if (!channels) return undefined;
  if (channels === 1) return 'mono';
  if (channels === 2) return 'stereo';
  if (channels === 6) return '5.1';
  if (channels === 8) return '7.1';
  return `${channels}ch`;
};

/**
 * Short labels for the chip row under a video: codec, HDR, bit depth, fps, interlacing,
 * letterbox-cropped size and suspected upscaling. Resolution, bitrate, size and length
 * are shown separately by the card.
 */
export const videoChips = (m: FileMetadata | undefined): string[] => {
  if (!m) return [];
  const chips: string[] = [];
  const codec = codecName(m.videoCodec);
  if (codec) chips.push(codec);
  if (m.hdr) chips.push(m.hdr === 'PQ' ? 'HDR10/PQ' : 'HLG');
  if (m.bitDepth && m.bitDepth > 8) chips.push(`${m.bitDepth}-bit`);
  if (m.fps) chips.push(`${Math.round(m.fps * 100) / 100} fps`);
  if (m.interlaced) chips.push('interlaced');
  if (m.effectiveWidth && m.effectiveHeight && (m.effectiveWidth !== m.width || m.effectiveHeight !== m.height)) {
    chips.push(`picture ${m.effectiveWidth}×${m.effectiveHeight}`);
  }
  if (m.nativeHeightEstimate) chips.push(`upscaled from ~${m.nativeHeightEstimate}p?`);
  return chips;
};

/** Label/value rows for the info popup, for every video detail that is known. */
export const infoRows = (m: FileMetadata | undefined): Array<[string, string]> => {
  if (!m) return [];
  const rows: Array<[string, string]> = [];
  const push = (label: string, value: string | number | undefined | null) => {
    if (value !== undefined && value !== null && value !== '') rows.push([label, String(value)]);
  };
  push('Container', m.container);
  push('Video codec', [codecName(m.videoCodec), m.videoProfile].filter(Boolean).join(' ') || undefined);
  push('Video bitrate', m.videoBitrate ? `${Math.round(m.videoBitrate / 1000)} kbps` : undefined);
  push('Frame rate', m.fps ? `${m.fps} fps` : undefined);
  push('Pixel format', m.pixFmt ? `${m.pixFmt}${m.bitDepth ? ` (${m.bitDepth}-bit)` : ''}` : undefined);
  push('HDR', m.hdr);
  push('Colour primaries', m.colorPrimaries);
  push('Scan', m.interlaced === undefined ? undefined : m.interlaced ? 'interlaced' : 'progressive');
  if (m.effectiveWidth && m.effectiveHeight) push('Picture (no bars)', `${m.effectiveWidth}×${m.effectiveHeight}`);
  push('Looks upscaled from', m.nativeHeightEstimate ? `~${m.nativeHeightEstimate}p` : undefined);
  m.audioTracks?.forEach((t, i) => {
    push(`Audio ${i + 1}`, [t.lang, codecName(t.codec)?.toUpperCase(), channelLayout(t.channels)].filter(Boolean).join(' · '));
  });
  if (m.subtitleLangs?.length) push('Subtitles', m.subtitleLangs.join(', '));
  return rows;
};
