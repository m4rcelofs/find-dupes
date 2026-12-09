import { it, expect, describe } from 'vitest';
import { parseShowinfoTimes, parseCropMode, cropToSample, extractFrameSamples, SAMPLE_W, SAMPLE_H } from './keyframes.js';
import type { RunFn } from './keyframes.js';

const SHOWINFO = `[Parsed_showinfo_4 @ 0x6000] config in time_base: 1/12800, frame_rate: 25/1
[Parsed_showinfo_4 @ 0x6000] n:   0 pts:      0 pts_time:0       duration:    512 fmt:gray
[Parsed_showinfo_4 @ 0x6000]   side data - H.26[45] User Data Unregistered SEI message
[Parsed_cropdetect_1 @ 0x6001] x1:0 x2:1279 y1:120 y2:839 w:1280 h:720 x:0 y:120 pts:0 t:0.000000 limit:0.1 crop=1280:720:0:120
[Parsed_showinfo_4 @ 0x6000] n:   1 pts:  51200 pts_time:4.04    duration:    512 fmt:gray
[Parsed_cropdetect_1 @ 0x6001] x1:0 x2:1279 y1:0 y2:959 w:1280 h:960 x:0 y:0 pts:0 t:4.04 limit:0.1 crop=1280:960:0:0
[Parsed_cropdetect_1 @ 0x6001] crop=1280:720:0:120
[Parsed_cropdetect_1 @ 0x6001] crop=-1280:-960:1280:960
[Parsed_showinfo_4 @ 0x6000] n:   2 pts: 102400 pts_time:8.5     duration:    512 fmt:gray`;

describe('ffmpeg stderr parsing', () => {
  it('reads frame times from showinfo', () => {
    expect(parseShowinfoTimes(SHOWINFO)).toEqual([0, 4.04, 8.5]);
  });

  it('takes the most common valid crop box', () => {
    expect(parseCropMode(SHOWINFO, 1280, 960)).toEqual({ x: 0, y: 120, w: 1280, h: 720 });
  });

  it('ignores crops that would keep under 20% of the frame', () => {
    expect(parseCropMode('crop=100:100:0:0\ncrop=100:100:0:0\ncrop=1280:960:0:0', 1280, 960)).toEqual({ x: 0, y: 0, w: 1280, h: 960 });
  });

  it('maps crops to sample coordinates and drops no-op crops', () => {
    expect(cropToSample({ x: 0, y: 120, w: 1280, h: 720 }, 1280, 960)).toEqual({ x: 0, y: 6.75, w: 96, h: 40.5 });
    expect(cropToSample({ x: 0, y: 0, w: 1280, h: 960 }, 1280, 960)).toBeUndefined();
  });
});

describe('extractFrameSamples', () => {
  const fakeRun = (frames: number, calls: string[][]): RunFn => async (_cmd, args) => {
    calls.push(args);
    const lines = Array.from({ length: frames }, (_, i) => `[Parsed_showinfo_4 @ 0x1] n: ${i} pts: ${i} pts_time:${i * 2 + 1.5}`);
    return { stdout: Buffer.alloc(frames * SAMPLE_W * SAMPLE_H), stderr: lines.join('\n'), code: 0 };
  };

  it('decodes keyframes only for long files and subtracts the start time', async () => {
    const calls: string[][] = [];
    const r = await extractFrameSamples('/f.mkv', { durationSec: 600, startTime: 1.5, run: fakeRun(300, calls) });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('nokey');
    expect(r.mode).toBe('keyframes');
    expect(r.times.slice(0, 3)).toEqual([0, 2000, 4000]);
    expect(r.pixels.length).toBe(300 * SAMPLE_W * SAMPLE_H);
  });

  it('fully decodes short files', async () => {
    const calls: string[][] = [];
    const r = await extractFrameSamples('/f.mp4', { durationSec: 30, run: fakeRun(60, calls) });
    expect(calls[0]).not.toContain('nokey');
    expect(r.mode).toBe('decode');
  });

  it('falls back to full decoding when keyframes are too sparse', async () => {
    const calls: string[][] = [];
    const r = await extractFrameSamples('/f.mp4', { durationSec: 3600, run: fakeRun(20, calls) });
    expect(calls).toHaveLength(2);
    expect(calls[1]).not.toContain('nokey');
    expect(r.mode).toBe('decode');
  });
});
