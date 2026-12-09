import { it, expect, describe, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createAudioSequenceStrategy, flagUninformative, sequenceFromChromaprint } from './audioSequence.js';
import { parseFpcalcRaw, CHROMAPRINT_STEP_SECONDS } from '../media/chromaprint.js';
import { renderFilm, makeVariant } from '../testing/media.js';
import { SAMPLE_SKIP } from '../types.js';
import type { ProbeData } from '../media/tools.js';
import { popcount32 } from '../media/frameHash.js';

const hasFpcalc = (() => {
  try {
    execFileSync('fpcalc', ['-version']);
    return true;
  } catch {
    return false;
  }
})();

const withAudio = async (): Promise<ProbeData> => ({ streams: [{ index: 0, codec_type: 'audio' }], format: { duration: '10' } });

describe('chromaprint parsing and flags', () => {
  it('parses signed and unsigned raw values', () => {
    expect([...parseFpcalcRaw('DURATION=1\nFINGERPRINT=1,-1,4294967295\n')]).toEqual([1, 0xffffffff, 0xffffffff]);
    expect(parseFpcalcRaw('FINGERPRINT=\n')).toHaveLength(0);
    expect(() => parseFpcalcRaw('nope')).toThrow(/unexpected output/);
  });

  it('flags zeros and runs of repeated values', () => {
    expect([...flagUninformative(Uint32Array.from([0, 5, 7, 7, 9]))]).toEqual([SAMPLE_SKIP, 0, SAMPLE_SKIP, SAMPLE_SKIP, 0]);
  });

  it('times samples at the Chromaprint step', () => {
    const seq = sequenceFromChromaprint(Uint32Array.from([1, 2, 3]), 0);
    expect(seq.times[2]).toBe(Math.round(2 * CHROMAPRINT_STEP_SECONDS * 1000));
    expect(seq.wordsPerSample).toBe(1);
    expect(seq.durationMs).toBe(Math.round(3 * CHROMAPRINT_STEP_SECONDS * 1000));
  });
});

describe('audioSequence strategy', () => {
  it('returns no-audio for files without an audio stream', async () => {
    const s = createAudioSequenceStrategy({ probe: async () => ({ streams: [], format: {} }), fpcalc: async () => { throw new Error('unreachable'); } });
    expect(await s.analyze({ path: '/v.mp4', mimeType: 'video/mp4' })).toEqual({ fingerprint: 'no-audio' });
  });

  it('returns no-audio when the audio is too short to fingerprint', async () => {
    const s = createAudioSequenceStrategy({
      probe: withAudio,
      fpcalc: async () => { throw new Error('fpcalc exited with code 2: ERROR: Empty fingerprint'); },
    });
    expect(await s.analyze({ path: '/v.mp4', mimeType: 'video/mp4' })).toEqual({ fingerprint: 'no-audio' });
  });

  it('still fails on other fpcalc errors', async () => {
    const s = createAudioSequenceStrategy({ probe: withAudio, fpcalc: async () => { throw new Error('fpcalc: not found'); } });
    await expect(s.analyze({ path: '/v.mp4', mimeType: 'video/mp4' })).rejects.toThrow('not found');
  });

  it('stores the full fingerprint as a sequence', async () => {
    const s = createAudioSequenceStrategy({ probe: withAudio, fpcalc: async () => Uint32Array.from({ length: 1000 }, (_, i) => i + 1) });
    const r = await s.analyze({ path: '/v.mp4', mimeType: 'video/mp4' });
    expect(r.sequence!.hashes).toHaveLength(1000);
    expect(r.sequence!.durationMs).toBe(10_000);
    expect(r.fingerprint).toMatch(/^1000:[0-9a-f]{16}$/);
  });
});

describe.skipIf(!hasFpcalc)('audioSequence on real audio', () => {
  let dir: string;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'fd-aseq-'));
    await renderFilm(join(dir, 'film.mp4'), dir, { scenes: [10, 10, 10], seed: 9, width: 160, height: 90 });
    await makeVariant(join(dir, 'film.mp4'), join(dir, 'clip.mp4'), { ss: 12, t: 12 });
  }, 60_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('fingerprints a clip so that it lines up with the original at the cut point', async () => {
    const s = createAudioSequenceStrategy();
    const film = (await s.analyze({ path: join(dir, 'film.mp4'), mimeType: 'video/mp4' })).sequence!;
    const clip = (await s.analyze({ path: join(dir, 'clip.mp4'), mimeType: 'video/mp4' })).sequence!;
    expect(film.hashes.length).toBeGreaterThan(200);
    // Find the offset with the lowest bit error rate; it should be ~12 s.
    let best = { offset: -1, ber: 1 };
    for (let off = 0; off + 40 < film.hashes.length; off++) {
      let bits = 0;
      const n = Math.min(40, clip.hashes.length - 10);
      for (let i = 0; i < n; i++) bits += popcount32((film.hashes[off + i + 10] ^ clip.hashes[i + 10]) >>> 0);
      const ber = bits / (n * 32);
      if (ber < best.ber) best = { offset: off, ber };
    }
    expect(best.ber).toBeLessThan(0.2);
    expect(best.offset * CHROMAPRINT_STEP_SECONDS).toBeGreaterThan(11);
    expect(best.offset * CHROMAPRINT_STEP_SECONDS).toBeLessThan(13);
  });
});
