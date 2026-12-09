import { it, expect, describe } from 'vitest';
import { formatDuration, videoChips, infoRows, channelLayout } from './describe.js';

describe('formatDuration', () => {
  it('formats minutes and hours', () => {
    expect(formatDuration(75)).toBe('1:15');
    expect(formatDuration(4000)).toBe('1:06:40');
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(undefined)).toBeNull();
  });
});

describe('videoChips', () => {
  it('lists codec, HDR, depth, fps and picture analysis', () => {
    expect(videoChips({
      width: 1920, height: 1080, videoCodec: 'hevc', hdr: 'PQ', bitDepth: 10, fps: 23.976,
      effectiveWidth: 1920, effectiveHeight: 800, nativeHeightEstimate: 720,
    })).toEqual(['HEVC', 'HDR10/PQ', '10-bit', '23.98 fps', 'picture 1920×800', 'upscaled from ~720p?']);
  });

  it('omits the picture chip when nothing is cropped, and 8-bit depth', () => {
    expect(videoChips({ width: 640, height: 480, effectiveWidth: 640, effectiveHeight: 480, bitDepth: 8 })).toEqual([]);
    expect(videoChips(undefined)).toEqual([]);
  });
});

describe('infoRows', () => {
  it('describes audio tracks and subtitles', () => {
    const rows = infoRows({
      audioTracks: [{ codec: 'eac3', channels: 6, lang: 'eng' }, { codec: 'aac', channels: 2 }],
      subtitleLangs: ['por', 'eng'],
    });
    expect(rows).toEqual([
      ['Audio 1', 'eng · EAC3 · 5.1'],
      ['Audio 2', 'AAC · stereo'],
      ['Subtitles', 'por, eng'],
    ]);
  });

  it('names channel layouts', () => {
    expect(channelLayout(8)).toBe('7.1');
    expect(channelLayout(3)).toBe('3ch');
  });
});
