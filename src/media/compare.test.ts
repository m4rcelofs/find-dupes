import { it, expect } from 'vitest';
import { parseMeasurement } from './compare.js';

it('parses SSIM and VMAF from ffmpeg output', () => {
  const err = `[Parsed_ssim_12 @ 0x6] SSIM Y:0.938791 (12.13) U:0.956890 (13.65) V:0.958262 (13.79) All:0.945052 (12.600513)
[Parsed_libvmaf_11 @ 0x6] VMAF score: 38.648903`;
  expect(parseMeasurement(err)).toEqual({ ssim: 0.945052, vmaf: 38.648903 });
  expect(parseMeasurement('nothing')).toEqual({});
});
