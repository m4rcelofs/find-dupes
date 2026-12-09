import { createHash } from 'node:crypto';
import type { Strategy, StrategyResult, FileInfo, Sequence } from '../types.js';
import { SAMPLE_SKIP } from '../types.js';
import { memo, type MediaContext } from '../media/context.js';
import { probeMedia, probeDuration, type ProbeData } from '../media/tools.js';
import { runFpcalcFull, CHROMAPRINT_STEP_SECONDS, type FpcalcFn } from '../media/chromaprint.js';

/**
 * Flags values that identify nothing: zeros (digital silence) and runs where the value does
 * not change (steady tones, hum). Both would match any other file with the same silence.
 */
export const flagUninformative = (values: Uint32Array): Uint8Array => {
  const flags = new Uint8Array(values.length);
  for (let i = 0; i < values.length; i++) {
    if (values[i] === 0 || (i > 0 && values[i] === values[i - 1]) || (i + 1 < values.length && values[i] === values[i + 1])) {
      flags[i] = SAMPLE_SKIP;
    }
  }
  return flags;
};

export const sequenceFromChromaprint = (values: Uint32Array, durationMs: number): Sequence => ({
  kind: 'audio',
  times: Uint32Array.from(values, (_, i) => Math.round(i * CHROMAPRINT_STEP_SECONDS * 1000)),
  hashes: values,
  wordsPerSample: 1,
  flags: flagUninformative(values),
  durationMs: Math.round(durationMs || values.length * CHROMAPRINT_STEP_SECONDS * 1000),
});

/** Shared full-length fpcalc run for a file. */
export const fullChromaprint = (path: string, ctx: MediaContext | undefined, fpcalc: FpcalcFn, durationSec?: number) =>
  memo(ctx, 'chromaprint', () => fpcalc(path, durationSec));

/**
 * Audio sequence strategy: the full-length Chromaprint fingerprint, one 32-bit value every
 * ~0.124 s, kept as a time series so matching can find shared stretches of audio at any
 * offset — a clip cut from a film, the same episode with a different intro, a re-edit.
 *
 * Requires `fpcalc` on $PATH. Files without an audio stream, or with too little audio to
 * fingerprint, get a `no-audio` result rather than an error.
 */
export const createAudioSequenceStrategy = (
  { fpcalc = runFpcalcFull, probe = probeMedia }: { fpcalc?: FpcalcFn; probe?: (path: string) => Promise<ProbeData> } = {},
): Strategy => ({
  name: 'audioSequence',
  readsWholeFile: true,
  version: 1,
  supportedMimeTypes: ['video/*'],

  analyze: async (file: Pick<FileInfo, 'path' | 'mimeType'>, ctx?: MediaContext): Promise<StrategyResult> => {
    const probed = await memo(ctx, 'probe', () => probe(file.path));
    if (!probed.streams.some((s) => s.codec_type === 'audio')) return { fingerprint: 'no-audio' };
    const duration = probeDuration(probed);
    let values: Uint32Array;
    try {
      values = await fullChromaprint(file.path, ctx, fpcalc, duration);
    } catch (err) {
      // Under ~3 s of sound fpcalc has nothing to fingerprint: not an error, just no audio
      // to match (and cached as such, so it is not retried on every scan).
      if (err instanceof Error && /Empty fingerprint/i.test(err.message)) return { fingerprint: 'no-audio' };
      throw err;
    }
    const sequence = sequenceFromChromaprint(values, (duration ?? 0) * 1000);
    const digest = createHash('md5').update(Buffer.from(values.buffer, values.byteOffset, values.byteLength)).digest('hex').slice(0, 16);
    return { fingerprint: `${values.length}:${digest}`, sequence };
  },
});
