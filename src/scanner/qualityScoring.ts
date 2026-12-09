import type { FileMetadata } from '../types.js';

/**
 * Bits per pixel each codec needs for similar quality, relative to H.264. Newer codecs get
 * more out of each bit, so their bitrate counts for more.
 */
const CODEC_EFFICIENCY: Record<string, number> = {
  av1: 2, hevc: 1.6, vp9: 1.5, h264: 1, vp8: 0.8, mpeg4: 0.7, msmpeg4v3: 0.6, wmv3: 0.6, mpeg2video: 0.5, mpeg1video: 0.4,
};

/**
 * Pixels that carry picture: black bars excluded, and capped at what the source resolution
 * could hold when the picture looks upscaled.
 */
export const effectivePixels = (m: FileMetadata): number => {
  const w = m.effectiveWidth ?? m.width ?? 0;
  const h = m.effectiveHeight ?? m.height ?? 0;
  if (!w || !h) return 0;
  if (m.nativeHeightEstimate && m.nativeHeightEstimate < h) {
    const nh = m.nativeHeightEstimate;
    return Math.round(nh * nh * (w / h));
  }
  return w * h;
};

/**
 * Assigns a quality score to a file within a duplicate group. Higher = better copy to keep.
 * Scores are not normalised — only meaningful for comparison within a group.
 *
 * Scoring:
 * - Video with dimensions + bitrate: `pixels × bitrate × codec efficiency × HDR/depth bonus`
 *   Resolution alone is insufficient — a low-bitrate 1080p can look worse than a high-bitrate 720p.
 *   Pixels are the picture area without black bars, capped at the likely source resolution
 *   when the picture looks upscaled (so a fake 4K does not beat a real 1080p). The bitrate is
 *   the video stream's when known, weighted by codec efficiency (HEVC ×1.6, AV1 ×2, …).
 *   HDR (×1.1) and >8-bit depth (×1.05) get a small bonus.
 * - Video without both: `fileSize` fallback.
 * - Image with dimensions: `width × height` (pixel count is the most reliable quality proxy).
 * - Image without dimensions: `fileSize` fallback.
 *
 * Path depth is applied as a 0.1%-per-level multiplier so that a more deeply nested file
 * (e.g. in an organised album subfolder) wins ties without overriding real quality differences.
 */
export const computeQualityScore = (
  metadata: FileMetadata,
  mimeType: string,
  fileSize: number,
  filePath = '',
): number => {
  const depth = filePath.split('/').filter(Boolean).length;
  const depthMultiplier = 1 + depth * 0.001;

  if (mimeType.startsWith('video/')) {
    const pixels = effectivePixels(metadata);
    const bitrate = (metadata.videoBitrate ?? metadata.bitrate ?? 0) * (CODEC_EFFICIENCY[metadata.videoCodec ?? ''] ?? 1);
    if (pixels > 0 && bitrate > 0) {
      const bonus = (metadata.hdr ? 1.1 : 1) * ((metadata.bitDepth ?? 8) > 8 ? 1.05 : 1);
      return pixels * bitrate * bonus * depthMultiplier;
    }
    return fileSize * depthMultiplier;
  }

  // Image
  const resolution = (metadata.width ?? 0) * (metadata.height ?? 0);
  return (resolution > 0 ? resolution : fileSize) * depthMultiplier;
};
