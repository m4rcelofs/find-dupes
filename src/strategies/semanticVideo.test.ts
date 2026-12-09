import { it, expect } from 'vitest';
import { createSemanticVideoStrategy } from './semanticVideo.js';
import { CLIP_SIZE } from '../media/clip.js';
import { SAMPLE_SKIP } from '../types.js';
import type { ProbeData } from '../media/tools.js';
import { createMediaContext } from '../media/context.js';

const probe = async (): Promise<ProbeData> => ({ streams: [{ index: 0, codec_type: 'video', width: 640, height: 360 }], format: { duration: '30' } });

it('turns frame embeddings into a semantic sequence, skipping flat frames', async () => {
  const flat = new Uint8Array(CLIP_SIZE * CLIP_SIZE * 3);
  const busy = Uint8Array.from({ length: CLIP_SIZE * CLIP_SIZE * 3 }, (_, i) => (i * 37) % 256);
  const ctx = createMediaContext();
  // Pretend the keyframe pass already found bars; the strategy should pass the crop on.
  await ctx.memo('frameSamples', async () => ({ pixels: new Uint8Array(0), times: [], mode: 'keyframes' as const, sourceCrop: { x: 0, y: 40, w: 640, h: 280 } }));
  let cropSeen: unknown;
  const s = createSemanticVideoStrategy({
    probe,
    grab: async (_p, o) => {
      cropSeen = o.crop;
      return { frames: [busy, flat, busy], times: [0, 1000, 2000] };
    },
    embed: async (frames) => frames.map((_, i) => Float32Array.from({ length: 512 }, (_, k) => Math.sin(k * (i + 1)))),
  });
  const r = await s.analyze({ path: '/v.mp4', mimeType: 'video/mp4' }, ctx);
  expect(cropSeen).toEqual({ x: 0, y: 40, w: 640, h: 280 });
  expect(r.sequence).toMatchObject({ kind: 'semantic', wordsPerSample: 2, durationMs: 30_000 });
  expect([...r.sequence!.flags]).toEqual([0, SAMPLE_SKIP, 0]);
  expect(r.sequence!.hashes).toHaveLength(6);
});

it('reports files without video or frames', async () => {
  const none = createSemanticVideoStrategy({ probe: async () => ({ streams: [], format: {} }), embed: async () => [] });
  expect((await none.analyze({ path: '/a.mp4', mimeType: 'video/mp4' })).fingerprint).toBe('no-video');
  const empty = createSemanticVideoStrategy({ probe, grab: async () => ({ frames: [], times: [] }), embed: async () => [] });
  expect((await empty.analyze({ path: '/a.mp4', mimeType: 'video/mp4' }, createMediaContext())).fingerprint).toBe('no-frames');
});
