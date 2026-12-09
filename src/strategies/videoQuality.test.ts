import { it, expect } from 'vitest';
import { createVideoQualityStrategy } from './videoQuality.js';
import type { ProbeData } from '../media/tools.js';

const probe = async (): Promise<ProbeData> => ({
  streams: [{ index: 0, codec_type: 'video', width: 640, height: 480 }],
  format: { duration: '100' },
});

it('reports the picture area without black bars', async () => {
  const grabs: number[] = [];
  const s = createVideoQualityStrategy({
    probe,
    grab: async (_p, t, w, h) => {
      grabs.push(t);
      const data = new Uint8Array(w * h);
      for (let y = 60; y < 420; y++) for (let x = 0; x < w; x++) data[y * w + x] = (x * 7 + y * 3) % 200 + 30;
      return { data, width: w, height: h };
    },
  });
  const r = await s.analyze({ path: '/v.mp4', mimeType: 'video/mp4' });
  expect(grabs).toEqual([12, 30, 50, 70, 88]);
  expect(r.metadata).toMatchObject({ effectiveWidth: 640, effectiveHeight: 360 });
});

it('reports files without video and fails when no frame decodes', async () => {
  const none = createVideoQualityStrategy({ probe: async () => ({ streams: [], format: {} }) });
  expect((await none.analyze({ path: '/a.mp4', mimeType: 'video/mp4' })).fingerprint).toBe('no-video');
  const broken = createVideoQualityStrategy({ probe, grab: async () => undefined });
  await expect(broken.analyze({ path: '/b.mp4', mimeType: 'video/mp4' })).rejects.toThrow(/could not decode/);
});
