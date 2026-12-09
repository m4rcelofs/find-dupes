import { it, expect, describe } from 'vitest';
import { join } from 'node:path';
import { createMetadataStrategy, metadataFromProbe } from './metadata.js';
import { createMediaContext } from '../media/context.js';
import type { ProbeData } from '../media/tools.js';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const strategy = createMetadataStrategy();

it('extracts width and height from a JPEG', async () => {
  const result = await strategy.analyze({ path: join(FIXTURES, 'red-10x10.jpg'), mimeType: 'image/jpeg' });
  expect(result.metadata?.width).toBe(10);
  expect(result.metadata?.height).toBe(10);
});

it('extracts width and height from a PNG', async () => {
  const result = await strategy.analyze({ path: join(FIXTURES, 'blue-10x10.png'), mimeType: 'image/png' });
  expect(result.metadata?.width).toBe(10);
  expect(result.metadata?.height).toBe(10);
});

it('produces a non-empty fingerprint', async () => {
  const result = await strategy.analyze({ path: join(FIXTURES, 'red-10x10.jpg'), mimeType: 'image/jpeg' });
  expect(result.fingerprint.length).toBeGreaterThan(0);
});

it('applies to images and videos', () => {
  expect(strategy.supportedMimeTypes).toContain('image/*');
  expect(strategy.supportedMimeTypes).toContain('video/*');
});

it('extracts duration and bitrate from a video via ffprobe', async () => {
  const probe = async (): Promise<ProbeData> => ({
    streams: [{ index: 0, codec_type: 'video', width: 1920, height: 1080 }],
    format: { bit_rate: '8000000', duration: '120.5' },
  });
  const result = await createMetadataStrategy({ probe }).analyze({ path: '/fake/video.mp4', mimeType: 'video/mp4' });
  expect(result.metadata?.width).toBe(1920);
  expect(result.metadata?.height).toBe(1080);
  expect(result.metadata?.bitrate).toBe(8000000);
  expect(result.metadata?.duration).toBeCloseTo(120.5);
});

it('reuses the probe from the shared media context', async () => {
  let calls = 0;
  const probe = async (): Promise<ProbeData> => {
    calls++;
    return { streams: [], format: {} };
  };
  const ctx = createMediaContext();
  const s = createMetadataStrategy({ probe });
  await s.analyze({ path: '/v.mp4', mimeType: 'video/mp4' }, ctx);
  await ctx.memo('probe', probe);
  expect(calls).toBe(1);
});

describe('metadataFromProbe', () => {
  const hdrFilm: ProbeData = {
    format: { format_name: 'matroska,webm', bit_rate: '20000000', duration: '7200' },
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'mjpeg', width: 600, height: 900, disposition: { attached_pic: 1 } },
      {
        index: 1, codec_type: 'video', codec_name: 'hevc', profile: 'Main 10', width: 3840, height: 2160,
        pix_fmt: 'yuv420p10le', color_transfer: 'smpte2084', color_primaries: 'bt2020',
        field_order: 'progressive', avg_frame_rate: '24000/1001', bit_rate: '18000000',
      },
      { index: 2, codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'eng' } },
      { index: 3, codec_type: 'audio', codec_name: 'aac', channels: 2, tags: { language: 'und' } },
      { index: 4, codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'por' } },
    ],
  };

  it('describes the main video stream, skipping cover art', () => {
    const m = metadataFromProbe(hdrFilm);
    expect(m).toMatchObject({
      width: 3840, height: 2160, videoCodec: 'hevc', videoProfile: 'Main 10', container: 'matroska,webm',
      videoBitrate: 18000000, fps: 23.976, pixFmt: 'yuv420p10le', bitDepth: 10, hdr: 'PQ',
      colorPrimaries: 'bt2020', interlaced: false, duration: 7200,
    });
  });

  it('lists audio tracks and subtitle languages', () => {
    const m = metadataFromProbe(hdrFilm);
    expect(m.audioTracks).toEqual([
      { codec: 'eac3', channels: 6, lang: 'eng' },
      { codec: 'aac', channels: 2, lang: undefined },
    ]);
    expect(m.subtitleLangs).toEqual(['por']);
  });

  it('flags HLG and interlaced SD video, with 8-bit depth', () => {
    const m = metadataFromProbe({
      format: {},
      streams: [{ index: 0, codec_type: 'video', pix_fmt: 'yuv420p', color_transfer: 'arib-std-b67', field_order: 'tt', avg_frame_rate: '0/0', r_frame_rate: '25/1' }],
    });
    expect(m).toMatchObject({ hdr: 'HLG', interlaced: true, bitDepth: 8, fps: 25 });
  });

  it('omits unknown fields', () => {
    expect(metadataFromProbe({ format: {}, streams: [] })).toEqual({});
  });
});
